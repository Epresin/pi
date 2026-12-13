import { setImmediate } from "node:timers/promises";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
	type JsonObject,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { BackgroundPolicy } from "../../src/core/background-policy.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createBashToolDefinition } from "../../src/core/tools/bash.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getToolResult,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

async function setup(options: HarnessOptions) {
	const harness = await createHarness(options);
	onTestFinished(harness.cleanup);
	await harness.session.bindExtensions({});
	return harness;
}

function gatedJob(background: BackgroundPolicy = { mode: "always" }) {
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const release = Promise.withResolvers<void>();
	const calls: string[] = [];
	const register = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "job",
			label: "Job",
			description: "Run a job.",
			parameters: Type.Object({}),
			background,
			async execute(id, _args, signal) {
				calls.push(id);
				started.resolve(signal);
				// Deliberately return a late success even if cancelled.
				await release.promise;
				return { content: [{ type: "text", text: "job output" }], details: {} };
			},
		});
	};
	return { register, calls, started: started.promise, release: release.resolve };
}

function call(name: string, args: JsonObject = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function backgroundResults(harness: Harness) {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "background-result",
	);
}

async function waitForWait(harness: Harness) {
	await vi.waitFor(() => {
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toContain("wait");
	});
}

describe("AgentSession background tasks", () => {
	it("continues the model loop on a receipt, then wakes an idle session once with the real output", async () => {
		const job = gatedJob({ mode: "auto", yieldMs: 1, allowOverride: false });
		const harness = await setup({ initialActiveToolNames: [], extensionFactories: [job.register] });
		const { session } = harness;
		const requests: TranscriptContext[] = [];
		const record = (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
			requests.push(context);
			return response;
		};
		const transitions: string[] = [];
		const unsubscribe = session.subscribeBackgroundTasks(() => {
			transitions.push(session.getBackgroundTasks()[0].status);
		});
		harness.setResponses([
			record(call("job")),
			record(fauxAssistantMessage("working")),
			record(fauxAssistantMessage("finished")),
		]);

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const prompt = session.prompt("start");
		await job.started;
		await vi.advanceTimersByTimeAsync((process.platform === "win32" ? 10_000 : 3_000) - 1);
		expect(session.getBackgroundTasks()).toEqual([]);
		expect(harness.faux.state.callCount).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		await prompt;
		expect(getAssistantTexts(harness)).toEqual(["", "working"]);
		expect(session.getBackgroundTasks()).toMatchObject([{ toolName: "job", status: "running" }]);
		const [task] = session.getBackgroundTasks();
		const receipt = getToolResult(harness, "job");
		expect(receipt).toMatchObject({ isError: false, toolCallId: task.toolCallId, details: { backgroundTask: task } });
		expect(getMessageText(requests[1].messages.find((message) => message.role === "toolResult"))).toContain(task.id);
		expect(getCurrentTools(requests[0].messages).map((tool) => tool.name)).toEqual(["job"]);
		expect(getCurrentTools(requests[1].messages).map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["wait", "task_control"]),
		);

		job.release();
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("finished"));
		await session.waitForIdle();
		unsubscribe();
		expect(transitions).toEqual(["running", "completed"]);
		expect(backgroundResults(harness)).toMatchObject([{ display: true }]);
		expect(requests[2].messages.filter((message) => getMessageText(message).includes("job output"))).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("lets wait consume a yielded bash result without also posting it as a custom message", async () => {
		const release = Promise.withResolvers<void>();
		const bash = createBashToolDefinition(process.cwd(), {
			operations: {
				async exec(command, _cwd, { onData }) {
					await release.promise;
					onData(Buffer.from(`output of ${command}`));
					return { exitCode: 0 };
				},
			},
		});
		const harness = await setup({ extensionFactories: [(pi) => pi.registerTool(bash)] });
		harness.setResponses([
			call("bash", { command: "build", yield_time_ms: 0 }),
			call("wait"),
			fauxAssistantMessage("done"),
		]);
		const done = harness.session.prompt("start");
		await waitForWait(harness);
		expect(harness.session.getBackgroundTasks()).toMatchObject([{ toolName: "bash", status: "running" }]);
		release.resolve();
		await done;
		expect(getMessageText(getToolResult(harness, "wait"))).toContain("output of build");
		expect(backgroundResults(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("yields the original execution early on steering without starting a second job", async () => {
		const job = gatedJob({ mode: "auto", yieldMs: 60_000, allowOverride: true });
		const harness = await setup({ extensionFactories: [job.register] });
		const { session } = harness;
		harness.setResponses([call("job"), fauxAssistantMessage("changed direction"), fauxAssistantMessage("finished")]);
		const done = session.prompt("start");
		const signal = await job.started;
		expect(session.getBackgroundTasks()).toEqual([]);
		await session.steer("change direction");
		await done;
		expect(getAssistantTexts(harness)).toEqual(["", "changed direction"]);
		expect(signal?.aborted).toBe(false);
		const { toolCallId } = getToolResult(harness, "job");
		expect(session.getBackgroundTasks()).toMatchObject([{ toolCallId, status: "running" }]);
		job.release();
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("finished"));
		await session.waitForIdle();
		expect(job.calls).toEqual([toolCallId]);
		expect(getMessageText(backgroundResults(harness)[0])).toContain("job output");
	});

	it("still waits for a disabled tool before delivering steering", async () => {
		const job = gatedJob({ mode: "disabled" });
		const harness = await setup({ extensionFactories: [job.register] });
		const { session } = harness;
		let nextRequest: string[] = [];
		harness.setResponses([
			call("job"),
			(context) => {
				nextRequest = context.messages.map(getMessageText);
				return fauxAssistantMessage("done");
			},
		]);
		const done = session.prompt("start");
		await job.started;
		await session.steer("change direction");
		await setImmediate();
		expect(harness.faux.state.callCount).toBe(1);
		job.release();
		await done;
		expect(nextRequest.slice(-2)).toEqual(["job output", "change direction"]);
		expect(session.getBackgroundTasks()).toEqual([]);
		expect(session.getActiveToolNames()).not.toContain("wait");
	});

	it("applies tool_result to the final output once before persisting or delivering it", async () => {
		const job = gatedJob();
		const intercepted: string[] = [];
		const harness = await setup({
			extensionFactories: [
				job.register,
				(pi) => {
					pi.on("tool_result", (event) => {
						if (event.toolName !== "job") return;
						intercepted.push(getMessageText(event));
						return { content: [{ type: "text", text: "redacted" }] };
					});
				},
			],
		});
		let delivered: string[] = [];
		harness.setResponses([
			call("job"),
			fauxAssistantMessage("working"),
			(context) => {
				delivered = context.messages.map(getMessageText);
				return fauxAssistantMessage("finished");
			},
		]);
		await harness.session.prompt("start");
		expect(intercepted).toEqual([]);
		job.release();
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("finished"));
		await harness.session.waitForIdle();
		expect(intercepted).toEqual(["job output"]);
		expect(delivered).toContainEqual(expect.stringContaining("redacted"));
		expect(delivered).not.toContainEqual(expect.stringContaining("job output"));
		const persisted = harness.sessionManager.getBranch().map((entry) => {
			if (entry.type === "message") return getMessageText(entry.message);
			return getMessageText(entry.type === "custom" ? entry.data : entry);
		});
		expect(persisted).not.toContainEqual(expect.stringContaining("job output"));
	});

	it("interrupts wait on steering without cancelling the job until task_control requests it", async () => {
		const job = gatedJob();
		const harness = await setup({ extensionFactories: [job.register] });
		const { session } = harness;
		let stateOnSteer: string | undefined;
		harness.setResponses([
			call("job"),
			call("wait"),
			(context) => {
				const [task] = session.getBackgroundTasks();
				if (context.messages.some((message) => getMessageText(message) === "cancel it")) stateOnSteer = task.status;
				return call("task_control", { action: "cancel", id: task.id });
			},
			fauxAssistantMessage("cancelled"),
		]);
		const done = session.prompt("start");
		await waitForWait(harness);
		await session.steer("cancel it");
		await done;
		expect(stateOnSteer).toBe("running");
		expect(getToolResult(harness, "task_control").isError).toBe(false);
		expect((await job.started)?.aborted).toBe(true);
		job.release();
		await setImmediate();
		expect(session.getBackgroundTasks()).toMatchObject([{ status: "cancelled" }]);
		expect(session.messages.some((message) => getMessageText(message).includes("job output"))).toBe(false);
	});

	it("does not wake an aborted run; the next user prompt receives the late result once", async () => {
		const job = gatedJob();
		const harness = await setup({ extensionFactories: [job.register] });
		const { session } = harness;
		let outputs: string[] = [];
		harness.setResponses([
			call("job"),
			call("wait"),
			(context) => {
				outputs = context.messages.map(getMessageText).filter((text) => text.includes("job output"));
				return fauxAssistantMessage("resumed");
			},
		]);
		const done = session.prompt("start");
		await waitForWait(harness);
		await session.abort();
		await done;
		expect((await job.started)?.aborted).toBe(false);
		expect(harness.faux.state.callCount).toBe(2);
		job.release();
		await vi.waitFor(() => expect(session.getBackgroundTasks()[0].status).toBe("completed"));
		expect(harness.faux.state.callCount).toBe(2);
		await session.prompt("resume");
		expect(outputs).toHaveLength(1);
		expect(backgroundResults(harness)).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it.each([{ allowedToolNames: ["job"] }, { excludedToolNames: ["wait", "task_control"] }])(
		"does not bypass tool restrictions to expose controls: %o",
		async (options) => {
			const job = gatedJob();
			const harness = await setup({ ...options, initialActiveToolNames: [], extensionFactories: [job.register] });
			let tools: string[] = [];
			harness.setResponses([
				call("job"),
				(context) => {
					tools = getCurrentTools(context.messages).map((tool) => tool.name);
					return fauxAssistantMessage("working");
				},
			]);
			await harness.session.prompt("start");
			expect(tools).toEqual(["job"]);
			const [task] = harness.session.getBackgroundTasks();
			expect(harness.session.cancelBackgroundTask(task.id)).toBe(true);
			expect((await job.started)?.aborted).toBe(true);
			job.release();
		},
	);

	it("keeps tools synchronous by default and gives ctx.executeTool the actual nested result", async () => {
		const job = gatedJob();
		const harness = await setup({
			extensionFactories: [
				job.register,
				(pi) =>
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Call the job.",
						parameters: Type.Object({}),
						async execute(_id, _args, _signal, _onUpdate, ctx) {
							return (await ctx.executeTool("job", {})).result;
						},
					}),
			],
		});
		harness.setResponses([call("outer"), fauxAssistantMessage("done")]);
		const done = harness.session.prompt("start");
		await job.started;
		job.release();
		await done;
		expect(getMessageText(getToolResult(harness, "outer"))).toBe("job output");
		expect(harness.session.getBackgroundTasks()).toEqual([]);
	});

	it("explains where to set yield_time_ms without starting a misconfigured nested shell", async () => {
		const exec = vi.fn(async () => ({ exitCode: 0 }));
		const bash = createBashToolDefinition(process.cwd(), { operations: { exec } });
		const harness = await setup({ extensionFactories: [createCodemodeExtension(), (pi) => pi.registerTool(bash)] });
		harness.setResponses([
			call("codemode", { code: 'return await tools.bash({ command: "build", yield_time_ms: 0 });' }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("build");
		const result = getToolResult(harness, "codemode");
		expect(result.isError).toBe(true);
		const error = getMessageText(result);
		expect(error).toContain("yield_time_ms");
		expect(error).toContain("outer codemode call");
		expect(error).toContain("// @options:");
		expect(exec).not.toHaveBeenCalled();
		expect(harness.session.getBackgroundTasks()).toEqual([]);
	});

	it("yields only the outer codemode script, not its tool calls", async () => {
		const job = gatedJob();
		const harness = await setup({ extensionFactories: [createCodemodeExtension(), job.register] });
		harness.setResponses([
			call("codemode", { code: '// @options: {"yield_time_ms": 0}\nreturn await tools.job({});' }),
			call("wait"),
			fauxAssistantMessage("done"),
		]);
		const done = harness.session.prompt("start");
		await waitForWait(harness);
		await job.started;
		expect(harness.session.getBackgroundTasks()).toMatchObject([{ toolName: "codemode", status: "running" }]);
		job.release();
		await done;
		expect(getMessageText(getToolResult(harness, "wait"))).toContain("job output");
		expect(backgroundResults(harness)).toEqual([]);
	});
});
