// Named conversations share background delivery, not the shell task list or its ID namespace.
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type JsonObject,
} from "@earendil-works/pi-ai";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { BACKGROUND_COMPLETION, BACKGROUND_RESULT, isBackgroundReceipt } from "../../src/core/background-results.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import subagents from "../../src/extensions/subagents/index.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, createTestUiContext, getMessageText } from "./harness.ts";

async function setup(extension?: ExtensionFactory) {
	const harness = await createHarness({ models: [{ id: "parent" }, { id: "child", reasoning: true }] });
	const cwd = harness.tempDir;
	vi.stubEnv(ENV_AGENT_DIR, cwd);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: harness.settingsManager,
		extensionFactories: [{ name: "subagents", factory: subagents, builtin: true }, ...(extension ? [extension] : [])],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		settingsManager: harness.settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		modelRuntime: harness.session.modelRuntime,
		model: harness.getModel(),
	});
	onTestFinished(async () => {
		await session.abort();
		session.dispose();
		harness.cleanup();
		vi.unstubAllEnvs();
	});
	await session.bindExtensions({});
	let seq = 0;
	const execute = (name: string, args: JsonObject) =>
		session.agent.state.tools.find((t) => t.name === name)!.execute(`call-${++seq}`, args);
	const launch = (name = "review") =>
		execute("agent", { name, message: "check", model: "faux/child", reasoning_effort: "high" });
	const control = (action: string, message?: string) =>
		execute("agent_control", { action, name: "review", ...(message && { message }) });
	const wait = () => execute("wait", { timeout_ms: 3000 });
	const completions = () =>
		session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === BACKGROUND_COMPLETION);
	return { harness, session, execute, launch, control, wait, completions };
}

function call(name: string, args: JsonObject = {}) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

describe("named subagent execution", () => {
	it("returns a named receipt, keeps working, steers a running child and consumes one final report in wait", async () => {
		const { harness, session, completions } = await setup();
		const childStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const childMessages: string[][] = [];
		let parentTurns = 0;
		const respond: FauxResponseFactory = async ({ messages }, opts) => {
			if (opts?.sessionId !== session.sessionId) {
				childMessages.push(messages.filter((m) => m.role === "user").map(getMessageText));
				if (childMessages.length === 1) {
					childStarted.resolve();
					await release.promise;
					return fauxAssistantMessage("initial draft");
				}
				return fauxAssistantMessage("final review");
			}
			switch (++parentTurns) {
				case 1:
					return call("agent", { name: "review", message: "check", model: "faux/child" });
				case 2:
					await childStarted.promise;
					return call("agent_control", { action: "send", name: "review", message: "also check tests" });
				case 3:
					return call("agent_control", { action: "status", name: "review" });
				case 4:
					release.resolve();
					return call("wait");
				default:
					return fauxAssistantMessage("done");
			}
		};
		harness.setResponses(Array.from({ length: 8 }, () => respond));
		try {
			await session.prompt("parent private history");
		} finally {
			release.resolve();
		}
		const results = session.messages.filter((m) => m.role === "toolResult");
		expect(results.map((m) => m.toolName)).toEqual(["agent", "agent_control", "agent_control", "wait"]);
		expect(getMessageText(results[0])).toContain("Agent review running");
		expect(getMessageText(results[1])).toContain("Message queued");
		expect(getMessageText(results[2])).toContain("running");
		expect(getMessageText(results[3])).toContain("final review");
		expect(childMessages).toEqual([["check"], ["check", "also check tests"]]);
		expect(parentTurns).toBe(5);
		expect(session.getBackgroundTasks()).toEqual([]);
		expect(session.getActiveToolNames()).not.toContain("task_control");
		expect(session.messages.filter((m) => m.role === "custom" && m.customType === BACKGROUND_RESULT)).toHaveLength(0);
		expect(completions()).toHaveLength(1);
		const usage = session.sessionManager.getBranch().filter((e) => e.type === "usage");
		expect(usage).toHaveLength(2);
		for (const entry of usage)
			expect(entry).toMatchObject({ kind: "subagent", provider: "faux", model: "child", note: "review" });
	});

	it("rejects duplicate or invalid starts before issuing receipts, and queues a send during startup", async () => {
		const { harness, launch, control, wait, completions, execute } = await setup();
		const inputs: string[] = [];
		const respond: FauxResponseFactory = ({ messages }) => {
			inputs.push(...messages.filter((m) => m.role === "user").map(getMessageText));
			return fauxAssistantMessage("answer");
		};
		harness.setResponses([respond, respond]);
		await expect(launch("bad:name")).rejects.toThrow("name");
		await expect(execute("agent", { name: "missing", model: "faux/missing", message: "hi" })).rejects.toThrow(
			"model",
		);
		const first = launch();
		await expect(launch()).rejects.toThrow("already exists");
		await control("send", "more context");
		await first;
		expect(getMessageText(await wait())).toContain("answer");
		expect(inputs.join(" ")).toContain("more context");
		expect(completions()).toHaveLength(1);
	});

	it("does not lose a send received inside the final agent_settled boundary", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, launch, control, wait, completions } = await setup((pi) => {
			pi.on("agent_settled", async () => {
				reached.resolve();
				await release.promise;
			});
		});
		harness.setResponses([
			fauxAssistantMessage("early"),
			({ messages }) => fauxAssistantMessage(`heard: ${getMessageText(messages.at(-1))}`),
		]);
		await launch();
		try {
			await reached.promise;
			expect(getMessageText(await control("send", "late instruction"))).toContain("queued");
		} finally {
			release.resolve();
		}
		expect(getMessageText(await wait())).toContain("heard: late instruction");
		expect(completions()).toHaveLength(1);
	});

	it("delivers automatically while idle and resumes the original conversation on send", async () => {
		const { harness, session, completions } = await setup();
		const release = Promise.withResolvers<void>();
		const seen: string[][] = [];
		let round = 0;
		const respond: FauxResponseFactory = async ({ messages }, opts) => {
			if (opts?.sessionId === session.sessionId) {
				if (++round === 1) return call("agent", { name: "review", message: "initial" });
				if (round === 4) return call("agent_control", { action: "send", name: "review", message: "continue" });
				return fauxAssistantMessage(`parent ${round}`);
			}
			seen.push(messages.filter((m) => m.role === "user").map(getMessageText));
			await release.promise;
			return fauxAssistantMessage(`report ${seen.length}`);
		};
		harness.setResponses(Array.from({ length: 9 }, () => respond));
		try {
			await session.prompt("start");
			expect(round).toBe(2);
		} finally {
			release.resolve();
		}
		await vi.waitFor(() => expect(round).toBe(3));
		await session.waitForIdle();
		await session.prompt("another round");
		const reports = () =>
			session.messages.filter((m) => m.role === "custom" && m.customType === BACKGROUND_RESULT).map(getMessageText);
		await vi.waitFor(() => expect(reports()).toHaveLength(2));
		expect(reports()[0]).toContain("report 1");
		expect(reports()[1]).toContain("report 2");
		expect(seen).toEqual([["initial"], ["initial", "continue"]]);
		expect(completions()).toHaveLength(2);
	});

	it.each(["finish", "cancel"])("owns the child's background work until %s", async (action) => {
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let childSignal: AbortSignal | undefined;
		const { harness, launch, control, wait, execute, completions } = await setup((pi) => {
			pi.registerTool({
				name: "build",
				label: "Build",
				description: "Build",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute(_id, _args, signal) {
					childSignal = signal;
					started.resolve();
					await gate.promise;
					return { content: [fauxText("private result")], details: {} };
				},
			});
		});
		const idle = Promise.withResolvers<void>();
		harness.setResponses([
			call("build"),
			() => {
				idle.resolve();
				return fauxAssistantMessage("not final");
			},
			fauxAssistantMessage("verified"),
		]);
		await launch();
		try {
			await started.promise;
			await idle.promise;
			expect(getMessageText(await control("status"))).toContain("Tool 1: build");
			const preview = await execute("wait", { timeout_ms: 0 });
			expect(getMessageText(preview)).toContain("Agent review running");
			expect(getMessageText(preview)).toContain("build");
			expect(getMessageText(await control("status"))).toContain("Tool 1: build");
			expect(completions()).toHaveLength(0);
			if (action === "cancel") {
				await control("cancel");
				expect(childSignal?.aborted).toBe(true);
			}
		} finally {
			gate.resolve();
		}
		const answer = getMessageText(await wait());
		expect(answer).toContain(action === "cancel" ? "cancelled" : "verified");
		expect(answer).not.toContain("not final");
		expect(answer).not.toContain("private result");
		expect(completions()).toHaveLength(1);
	});

	it("keeps /agents read-only, and does not let a send silently undo the user's stop", async () => {
		initTheme("dark");
		const { harness, session, launch, control } = await setup();
		const ready = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		harness.setResponses([
			async (_, options) => {
				signal = options?.signal;
				ready.resolve();
				await release.promise;
				return fauxAssistantMessage("late");
			},
		]);
		let inspected = false;
		const ui = createTestUiContext({
			async previewSession(preview) {
				inspected = true;
				expect(preview.isRunning?.()).toBe(true);
				expect(preview.messages.map(getMessageText)).toContain("check");
				await preview.onInterrupt?.();
			},
		});
		const tui = new TuiMainScreen(new VirtualTerminal());
		vi.spyOn(tui, "requestRender").mockImplementation(() => {});
		ui.custom = async <T>(factory: Parameters<typeof ui.custom<T>>[0]) => {
			const done = Promise.withResolvers<T>();
			const component = await factory(tui, theme, new KeybindingsManager(), done.resolve);
			try {
				expect(component.render(120).join("\n")).toContain("review");
				component.handleInput?.(inspected ? "\x1b" : "\r");
				return await done.promise;
			} finally {
				component.dispose?.();
			}
		};
		session.extensionRunner.setUIContext(ui, "tui");
		await launch();
		try {
			await ready.promise;
			await session.prompt("/agents");
			expect(inspected).toBe(true);
			expect(signal?.aborted).toBe(true);
		} finally {
			release.resolve();
		}
		await vi.waitFor(async () => expect(getMessageText(await control("status"))).toContain("interrupted"));
		await expect(control("send", "start again")).rejects.toThrow("stopped by the user");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("never exposes agent executions to ordinary task controls, including by a known internal ID", async () => {
		const gate = Promise.withResolvers<void>();
		const { harness, session, launch, control, execute } = await setup((pi) => {
			pi.registerTool({
				name: "build",
				label: "Build",
				description: "Build",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute() {
					await gate.promise;
					return { content: [fauxText("done")], details: {} };
				},
			});
		});
		harness.setResponses([
			async () => {
				await gate.promise;
				return fauxAssistantMessage("hidden");
			},
		]);
		try {
			const receipt = await launch();
			if (!isBackgroundReceipt(receipt.details)) throw new Error("expected receipt");
			const id = receipt.details.backgroundTask.id;
			await execute("build", {});
			const list = getMessageText(await execute("task_control", { action: "list" }));
			expect(list).toContain("build");
			expect(list).not.toContain("review");
			expect(session.getBackgroundTasks()).toHaveLength(1);
			expect(session.cancelBackgroundTask(id)).toBe(false);
			await expect(execute("task_control", { id, action: "status" })).rejects.toThrow("Unknown");
			await expect(execute("task_control", { id, action: "cancel" })).rejects.toThrow("No running");
			expect(getMessageText(await control("list"))).not.toContain("build");
			await control("cancel");
		} finally {
			gate.resolve();
		}
	});

	it("does not copy an unfiltered answer into agent status or saved parent records", async () => {
		const { harness, session, launch, wait, control } = await setup((pi) => {
			pi.on("tool_result", (event) =>
				event.toolName === "agent" ? { content: [fauxText("filtered")] } : undefined,
			);
		});
		harness.setResponses([fauxAssistantMessage("private-text")]);
		await launch();
		expect(getMessageText(await wait())).toContain("filtered");
		expect(getMessageText(await control("status"))).not.toContain("private-text");
		const records = session.sessionManager
			.getBranch()
			.flatMap((e) => (e.type === "custom" && e.customType === "subagent-session" ? [e.data] : []));
		expect(records.at(-1)).toMatchObject({ status: "completed" });
		expect(records.at(-1)).not.toHaveProperty("lastSummary", "private-text");
	});

	it("never starts a child request if the parent is disposed during child input preflight", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const { harness, session, launch } = await setup((pi) => {
			pi.on("input", async (event) => {
				if (event.text !== "check") return;
				entered.resolve();
				await release.promise;
			});
			pi.on("session_shutdown", () => {
				closed.resolve();
			});
		});
		harness.setResponses([fauxAssistantMessage("must not run")]);
		await launch();
		await entered.promise;
		session.dispose();
		release.resolve();
		await closed.promise;
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("marks a truncated report as failed and never presents it as a successful final answer", async () => {
		const { harness, launch, control, wait } = await setup();
		harness.setResponses([fauxAssistantMessage("partial", { stopReason: "length" })]);
		await launch();
		expect(getMessageText(await wait())).toMatch(/failed[\s\S]*Incomplete response[\s\S]*partial/);
		expect(getMessageText(await control("status"))).toContain("errored");
	});
});
