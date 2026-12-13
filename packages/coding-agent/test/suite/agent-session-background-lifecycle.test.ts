import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

function persistentSession() {
	const dir = mkdtempSync(join(tmpdir(), "pi-background-resume-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return SessionManager.create(dir, dir);
}

async function setup({ mode, ...options }: HarnessOptions & { mode?: "print" | "json" } = {}) {
	const release = Promise.withResolvers<void>();
	const signals: (AbortSignal | undefined)[] = [];
	function register(pi: ExtensionAPI) {
		pi.registerTool({
			name: "job",
			label: "Job",
			description: "Run a job.",
			parameters: Type.Object({}),
			background: { mode: "always" },
			backgroundLabel: () => "sample job",
			async execute(_id, _args, signal) {
				signals.push(signal);
				// Simulate a tool that still reports success after its owner has gone away.
				await release.promise;
				return { content: [{ type: "text", text: "job output" }], details: {} };
			},
		});
	}
	async function open(sessionManager?: SessionManager) {
		const harness = await createHarness({
			...options,
			sessionManager,
			extensionFactories: [register, ...(options.extensionFactories ?? [])],
		});
		harness.session.refreshContext();
		await harness.session.bindExtensions({ mode });
		return harness;
	}
	let current = await open(options.sessionManager);
	onTestFinished(() => {
		current.cleanup();
		release.resolve();
	});
	return {
		harness: current,
		signals,
		release: release.resolve,
		async reopen() {
			const path = current.sessionManager.getSessionFile()!;
			current.cleanup();
			current = await open(SessionManager.open(path));
			return current;
		},
	};
}

function call(name: string) {
	return fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" });
}

function deliveries(harness: Harness) {
	return harness.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === "background-result");
}

function outputs(messages: readonly unknown[]) {
	return messages.map(getMessageText).filter((text) => text.includes("job output"));
}

describe("AgentSession background task lifecycle", () => {
	it("resumes a completion saved after abort only on user input and remembers delivery across another restart", async () => {
		const { harness, release, reopen, signals } = await setup({ sessionManager: persistentSession() });
		harness.setResponses([call("job"), call("wait")]);
		const prompt = harness.session.prompt("start");
		await vi.waitFor(() => {
			expect(harness.eventsOfType("tool_execution_start").some((event) => event.toolName === "wait")).toBe(true);
		});
		await harness.session.abort();
		await prompt;
		release();
		await vi.waitFor(() => expect(harness.session.getBackgroundTasks()[0].status).toBe("completed"));
		const [task] = harness.session.getBackgroundTasks();
		expect(deliveries(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(2);

		const resumed = await reopen();
		await setImmediate();
		expect(resumed.session.getBackgroundTasks()).toEqual([task]);
		expect(task.label).toBe("sample job");
		expect(task.endedAt).toBeGreaterThanOrEqual(task.startedAt);
		expect(resumed.faux.state.callCount).toBe(0);
		expect(deliveries(resumed)).toEqual([]);
		let received: string[] = [];
		resumed.setResponses([
			(context) => {
				received = outputs(context.messages);
				return fauxAssistantMessage("read the result");
			},
		]);
		await resumed.session.prompt("continue");
		expect(received).toHaveLength(1);
		expect(deliveries(resumed)).toMatchObject([{ display: true, details: { backgroundTasks: [task] } }]);
		expect(resumed.faux.state.callCount).toBe(1);

		const again = await reopen();
		again.setResponses([fauxAssistantMessage("done")]);
		await again.session.prompt("next");
		expect(again.session.getBackgroundTasks()).toEqual([task]);
		expect(deliveries(again)).toHaveLength(1);
		expect(outputs(again.session.messages)).toHaveLength(1);
		expect(signals).toHaveLength(1);
	});

	it("marks a receipt without a completion interrupted on resume and never re-executes it", async () => {
		const { harness, release, reopen, signals } = await setup({ sessionManager: persistentSession() });
		harness.setResponses([call("job")]);
		// Stop at the receipt, before the next request can record the expanded tool loadout.
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "toolResult") void harness.session.abort();
		});
		await harness.session.prompt("start");
		unsubscribe();
		expect(harness.faux.state.callCount).toBe(1);
		const [task] = harness.session.getBackgroundTasks();
		expect(task.status).toBe("running");
		const resumed = await reopen();
		expect(signals[0]?.aborted).toBe(true);
		release();
		await setImmediate();
		const interrupted = { ...task, status: "interrupted" };
		expect(resumed.session.getBackgroundTasks()).toEqual([interrupted]);
		expect(resumed.session.getActiveToolNames()).toEqual(expect.arrayContaining(["wait", "task_control"]));
		expect(resumed.faux.state.callCount).toBe(0);
		resumed.setResponses([fauxAssistantMessage("not restarted")]);
		await resumed.session.prompt("what happened?");
		expect(deliveries(resumed)).toMatchObject([{ display: true, details: { backgroundTasks: [interrupted] } }]);
		expect(outputs(resumed.session.messages)).toEqual([]);
		expect(signals).toHaveLength(1);
	});

	it("invalidates outstanding work on reload and discards its late success", async () => {
		const { harness, release, signals } = await setup();
		const { session } = harness;
		harness.setResponses([call("job"), fauxAssistantMessage("running")]);
		await session.prompt("start");
		const [task] = session.getBackgroundTasks();
		await session.reload();
		const reloadedLeaf = harness.sessionManager.getLeafId();
		expect(signals[0]?.aborted).toBe(true);
		release();
		await setImmediate();
		expect(session.getBackgroundTasks()).toEqual([{ ...task, status: "interrupted" }]);
		expect(deliveries(harness)).toEqual([]);
		expect(harness.sessionManager.getLeafId()).toBe(reloadedLeaf);
		expect(signals).toHaveLength(1);
	});

	it("keeps late work off a sibling branch and restores the interrupted receipt only on its own branch", async () => {
		const { harness, release, signals } = await setup();
		const { session, sessionManager } = harness;
		harness.setResponses([
			fauxAssistantMessage("base"),
			call("job"),
			fauxAssistantMessage("running"),
			fauxAssistantMessage("sibling"),
		]);
		await session.prompt("first");
		const base = sessionManager.getLeafId()!;
		await session.prompt("start");
		const original = sessionManager.getLeafId()!;
		const [task] = session.getBackgroundTasks();
		await session.navigateTree(base);
		expect(signals[0]?.aborted).toBe(true);
		expect(session.getBackgroundTasks()).toEqual([]);
		release();
		await setImmediate();
		expect(sessionManager.getLeafId()).toBe(base);
		await session.prompt("new branch");
		expect(getAssistantTexts(harness)).toEqual(["base", "sibling"]);
		expect(deliveries(harness)).toEqual([]);
		expect(session.getBackgroundTasks()).toEqual([]);
		await session.navigateTree(original);
		expect(session.getBackgroundTasks()).toEqual([{ ...task, status: "interrupted" }]);
		expect(signals).toHaveLength(1);
	});

	it("declares the controls again when the first job on a sibling branch yields", async () => {
		const { harness } = await setup();
		const { session, sessionManager } = harness;
		let tools: string[] = [];
		harness.setResponses([
			fauxAssistantMessage("base"),
			call("job"),
			fauxAssistantMessage("running"),
			call("job"),
			(context) => {
				tools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage("running another job");
			},
		]);
		await session.prompt("first");
		const base = sessionManager.getLeafId()!;
		await session.prompt("start");
		await session.navigateTree(base);
		await session.prompt("start here too");
		expect(session.getBackgroundTasks()).toMatchObject([{ status: "running" }]);
		expect(tools).toEqual(expect.arrayContaining(["wait", "task_control"]));
	});

	it("preserves extension tool removals when a wildcard allowlist permits the background controls", async () => {
		let original: string[] = [];
		const { harness } = await setup({
			allowedToolNames: ["*"],
			extensionFactories: [
				(pi) => {
					pi.on("session_start", () => {
						original = pi.getActiveTools();
						pi.setActiveTools(original.filter((name) => name !== "edit" && name !== "write"));
					});
				},
			],
		});
		expect(original).toEqual(expect.arrayContaining(["edit", "write"]));
		const before = harness.session.getActiveToolNames();
		expect(before).not.toContain("edit");
		expect(before).not.toContain("write");
		let tools: string[] = [];
		harness.setResponses([
			call("job"),
			(context) => {
				tools = getCurrentTools(context.messages).map((tool) => tool.name);
				return fauxAssistantMessage("running");
			},
		]);
		await harness.session.prompt("start");
		expect(new Set(tools)).toEqual(new Set([...before, "wait", "task_control"]));
	});

	it("defers a completion during manual compaction and delivers it once after its receipt is summarized", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { harness, release } = await setup({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }) => {
						started.resolve();
						await finish.promise;
						return {
							compaction: {
								summary: "job started",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		const { session } = harness;
		harness.setResponses([call("job"), fauxAssistantMessage("running"), fauxAssistantMessage("finished")]);
		await session.prompt("start");
		const compact = session.compact();
		await started.promise;
		try {
			release();
			await vi.waitFor(() => expect(session.getBackgroundTasks()[0].status).toBe("completed"));
			expect(deliveries(harness)).toEqual([]);
			expect(harness.faux.state.callCount).toBe(2);
		} finally {
			finish.resolve();
			await compact;
		}
		await vi.waitFor(() => expect(getAssistantTexts(harness)).toContain("finished"));
		await session.waitForIdle();
		expect(session.messages.some((message) => message.role === "toolResult")).toBe(false);
		expect(outputs(session.messages)).toHaveLength(1);
		expect(deliveries(harness)).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it.each(["print", "json"] as const)("waits for the final answer in %s mode", async (mode) => {
		const { harness, release } = await setup({ mode });
		const { session } = harness;
		harness.setResponses([call("job"), fauxAssistantMessage("running"), fauxAssistantMessage("finished")]);
		let settled = false;
		const prompt = session.prompt("start").then(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(harness.eventsOfType("agent_end")).toHaveLength(1));
		await setImmediate();
		try {
			expect(settled).toBe(false);
			expect(session.isIdle).toBe(false);
			expect(harness.faux.state.callCount).toBe(2);
		} finally {
			release();
			await prompt;
		}
		expect(session.isIdle).toBe(true);
		expect(getAssistantTexts(harness)).toEqual(["", "running", "finished"]);
		expect(deliveries(harness)).toHaveLength(1);
		expect(outputs(session.messages)).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(3);
	});
});
