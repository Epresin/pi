import { fauxAssistantMessage, fauxText, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { type BashOperations, createBashToolDefinition } from "../../src/core/tools/bash.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

async function setup(register: (pi: ExtensionAPI, gate: Promise<void>) => void) {
	const gate = Promise.withResolvers<void>();
	const harness = await createHarness({ extensionFactories: [(pi) => register(pi, gate.promise)] });
	onTestFinished(() => {
		harness.cleanup();
		gate.resolve();
	});
	await harness.session.bindExtensions({});
	return { harness, release: gate.resolve };
}

function call(name: string, args: JsonObject = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function waitResults(harness: Harness) {
	return harness.session.messages.filter((message) => message.role === "toolResult" && message.toolName === "wait");
}

function deliveries(harness: Harness) {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "background-result",
	);
}

describe("AgentSession background wait", () => {
	it.each([0, 200])("reports explicit script text within its %i-token budget, not nested output", async (budget) => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const harness = await createHarness({
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({
						name: "block",
						label: "Block",
						description: "Block",
						parameters: Type.Object({}),
						async execute(_id, _args, _signal, onUpdate) {
							onUpdate?.({ content: [fauxText("private nested output")], details: {} });
							started.resolve();
							await gate.promise;
							return { content: [fauxText("done")], details: {} };
						},
					});
				},
			],
		});
		onTestFinished(() => {
			gate.resolve();
			harness.cleanup();
		});
		await harness.session.bindExtensions({});
		const code = [
			`// @options: {"yield_time_ms":0,"max_output_tokens":${budget}}`,
			'text("phase one"); console.log("progress note"); await tools.block({});',
		].join("\n");
		harness.setResponses([
			call("codemode", { code }),
			async () => {
				await started.promise;
				return call("wait", { timeout_ms: 0 });
			},
			fauxAssistantMessage("waiting"),
		]);
		await harness.session.prompt("run");
		const report = getMessageText(waitResults(harness)[0]);
		expect(report).toContain("running");
		expect(report).not.toContain("private nested output");
		expect(report.includes("phase one")).toBe(budget > 0);
		expect(report.includes("progress note")).toBe(budget > 0);
	});

	it("withholds raw progress when a final tool result hook could redact it", async () => {
		const { harness, release } = await setup((pi, gate) => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "job") return { content: [fauxText("filtered")] };
			});
			pi.registerTool({
				name: "job",
				label: "Job",
				description: "Job",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute(_id, _args, _signal, onUpdate) {
					onUpdate?.({ content: [fauxText("private data")], details: {} });
					await gate;
					return { content: [fauxText("private data")], details: {} };
				},
			});
		});
		harness.setResponses([
			call("job"),
			call("wait", { timeout_ms: 0 }),
			fauxAssistantMessage("working"),
			fauxAssistantMessage("finished"),
		]);
		await harness.session.prompt("run");
		expect(getMessageText(waitResults(harness)[0])).toContain("withheld");
		release();
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("finished"));
		expect(harness.session.messages.map(getMessageText).join("\n")).not.toContain("private data");
		expect(getMessageText(deliveries(harness)[0])).toContain("filtered");
	});

	it("shows a stalled build's unread output on timeout, polls without replay, then delivers completion once", async () => {
		const shell = Promise.withResolvers<Parameters<BashOperations["exec"]>[2]>();
		const { harness, release } = await setup((pi, gate) => {
			pi.registerTool(
				createBashToolDefinition(process.cwd(), {
					operations: {
						async exec(_command, _cwd, options) {
							shell.resolve(options);
							await gate;
							options.onData(Buffer.from("Gradle shutdown complete\n"));
							return { exitCode: 0 };
						},
					},
				}),
			);
		});
		const { session } = harness;
		const waiting = Promise.withResolvers<void>();
		session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") waiting.resolve();
		});
		let progress = "";
		harness.setResponses([
			call("bash", { command: "mock-gradle build", yield_time_ms: 0 }),
			call("wait", { timeout_ms: 100 }),
			({ messages }) => {
				progress = getMessageText(messages.findLast((message) => message.role === "toolResult"));
				return call("wait", { timeout_ms: 0 });
			},
			fauxAssistantMessage("still running"),
			fauxAssistantMessage("finished"),
		]);

		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const prompt = session.prompt("build");
		await waiting.promise;
		const { onData, signal } = await shell.promise;
		await vi.advanceTimersByTimeAsync(25);
		onData(Buffer.from("BUILD SUCCESSFUL\n"));
		await vi.advanceTimersByTimeAsync(74);
		expect(waitResults(harness)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await prompt;

		const [{ id }] = session.getBackgroundTasks();
		const task = { id, toolName: "bash", status: "running", elapsedMs: 100, lastOutputAgoMs: 75 };
		const snapshot = { isError: false, details: { timedOut: true, tasks: [task] } };
		const waits = waitResults(harness);
		expect(waits).toMatchObject([snapshot, snapshot]);
		for (const part of [id, "bash", "running", "Elapsed", "Last output", "BUILD SUCCESSFUL"]) {
			expect(progress).toContain(part);
		}
		expect(getMessageText(waits[1])).not.toContain("BUILD SUCCESSFUL");
		expect(signal?.aborted).toBe(false);
		expect(deliveries(harness)).toEqual([]);

		release();
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("finished"));
		await session.waitForIdle();
		expect(deliveries(harness)).toMatchObject([{ details: { backgroundTasks: [{ id, status: "completed" }] } }]);
		const completion = getMessageText(deliveries(harness)[0]);
		expect(completion).toContain("Gradle shutdown complete");
		expect(completion).not.toContain("BUILD SUCCESSFUL");
		expect(harness.faux.state.callCount).toBe(5);
	});

	it("reports only the new suffix of cumulative updates and lets a later wait consume the final result", async () => {
		const started = Promise.withResolvers<(text: string) => void>();
		const { harness, release } = await setup((pi, gate) => {
			pi.registerTool({
				name: "job",
				label: "Job",
				description: "Run a job.",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute(_id, _args, _signal, onUpdate) {
					const report = (text: string) => onUpdate?.({ content: [fauxText(text)], details: {} });
					report("compiling\n");
					started.resolve(report);
					await gate;
					return { content: [fauxText("job output")], details: {} };
				},
			});
		});
		harness.setResponses([
			call("job"),
			call("wait", { timeout_ms: 0 }),
			async () => {
				const report = await started.promise;
				report("compiling\nlinking\n");
				return call("wait", { timeout_ms: 0 });
			},
			call("wait"),
			fauxAssistantMessage("done"),
		]);
		const prompt = harness.session.prompt("start");
		await vi.waitFor(() => {
			const calls = harness.eventsOfType("tool_execution_start").filter((event) => event.toolName === "wait");
			expect(calls).toHaveLength(3);
		});
		release();
		await prompt;
		const [first, second, final] = waitResults(harness).map(getMessageText);
		expect(first).toContain("compiling");
		expect(second).toContain("linking");
		expect(second).not.toContain("compiling");
		expect(final).toContain("job output");
		expect(deliveries(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(5);
	});
});
