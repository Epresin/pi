// Check the actual post-compaction requests, not just the session's retained transcript.
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionManager } from "../../src/core/session-manager.ts";
import taskCounter from "../../src/extensions/task-counter.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";
import { text } from "./task-fixtures.ts";

let h: Harness;

async function setup(sessionManager?: SessionManager) {
	h = await createHarness({
		sessionManager,
		models: [{ id: "faux-1", contextWindow: 20_000 }],
		settings: { compaction: { enabled: true, reserveTokens: 12_000, keepRecentTokens: 1 } },
		extensionFactories: [
			taskCounter,
			(pi) => {
				pi.registerTool({
					name: "parent",
					label: "Parent",
					description: "Run a nested counter",
					parameters: Type.Object({ secret: Type.String() }),
					execute({ secret }, { tasks }) {
						return tasks.run({ yieldMs: 0 }, (work) => ({
							done: work.executeTool("counter__run", { count: 3, interval_ms: 0, pause_at: 1 }),
							progress: () => text(`output: ${secret}`),
							finish: () => text("finished"),
						}));
					},
				});
				// A summary with no task information forces the host, not the model, to supply it.
				pi.on("session_before_compact", ({ preparation }) => ({
					compaction: {
						summary: "checkpoint",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				}));
			},
		],
	});
	await h.session.bindExtensions({});
}

afterEach(async () => {
	vi.useRealTimers();
	await h.session.beginShutdown();
	h.cleanup();
});

async function launch() {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("parent", { secret: "omit-this" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("input"),
	]);
	await h.session.prompt("start");
	await h.session.waitForIdle();
	const root = getMessageText(getToolResult(h, "parent")).match(/^Task (task_\w+)/)?.[1];
	const input = h.session.messages.find((message) => message.role === "custom" && message.customType === "task-input");
	const child = getMessageText(input).match(/^Task (task_\w+)/)?.[1];
	if (!root || !child) throw new Error("Missing task IDs");
	return { root, child };
}

async function requestSummary() {
	let summary = "";
	h.setResponses([
		({ messages }: TranscriptContext) => {
			summary = getMessageText(messages.find((message) => getMessageText(message).includes("<summary>")));
			return fauxAssistantMessage("ok");
		},
	]);
	await h.session.prompt("continue");
	return summary;
}

describe("active tasks at compaction", () => {
	it.each(["manual", "threshold", "overflow"])(
		"projects the same stable, minimal snapshot after %s compaction",
		async (reason) => {
			await setup();
			const { root, child } = await launch();
			if (reason === "manual") await h.session.compact();
			else {
				h.setResponses(
					reason === "overflow"
						? [
								fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
								fauxAssistantMessage("recovered"),
							]
						: [fauxAssistantMessage("z".repeat(36_000))],
				);
				await h.session.prompt("compact");
			}
			expect(h.eventsOfType("compaction_end")).toMatchObject([{ reason, result: { summary: "checkpoint" } }]);
			// The threshold test retains its oversized last turn. Keep this checkpoint for the cache assertions.
			h.session.setAutoCompactionEnabled(false);
			const first = await requestSummary();
			expect(first).toContain("Active tasks at compaction");
			expect(first).toContain(`${root} (parent) running; elapsed`);
			expect(first).toContain(`${child} (counter__run) running, needs input; parent=${root}`);
			expect(first).toContain("counter__send");
			expect(first).not.toMatch(/omit-this|running1|"yes"/);
			expect(h.sessionManager.getBranch().find((entry) => entry.type === "compaction")?.summary).toBe("checkpoint");
			vi.useFakeTimers({ toFake: ["performance"] });
			vi.advanceTimersByTime(65_000);
			expect(await requestSummary()).toBe(first);
			vi.useRealTimers();
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("counter__send", { task_id: child, input: "yes" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
				fauxAssistantMessage("received"),
			]);
			await h.session.prompt("resume");
			await h.session.waitForIdle();
			expect(h.session.messages.some((m) => m.role === "custom" && m.customType === "task-result")).toBe(true);
			expect(await requestSummary()).toBe(first);
			await h.session.compact();
			expect(await requestSummary()).not.toContain("Active tasks at compaction");
		},
	);

	it("does not transfer the runtime snapshot to a new host or a branch without the receipt", async () => {
		await setup();
		const { root } = await launch();
		// The nested counter belongs to the parent, not a second background job.
		expect(h.session.runningBackgroundTaskCount).toBe(1);
		const receipt = h.sessionManager
			.getBranch()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		if (!receipt?.parentId) throw new Error("Missing receipt");
		await h.session.compact();
		const checkpoint = h.sessionManager.getLeafId()!;
		expect(await requestSummary()).toContain(root);
		expect(h.session.runningBackgroundTaskCount).toBe(1);
		await h.session.navigateTree(receipt.parentId);
		expect(h.session.runningBackgroundTaskCount).toBe(0);
		await requestSummary();
		await h.session.compact();
		expect(await requestSummary()).not.toContain(root);
		await h.session.navigateTree(checkpoint);
		expect(h.session.runningBackgroundTaskCount).toBe(1);
		expect(await requestSummary()).toContain(root);
		const manager = h.sessionManager;
		await h.session.beginShutdown();
		h.cleanup();
		await setup(manager);
		expect(h.session.runningBackgroundTaskCount).toBe(0);
		const restarted = await requestSummary();
		expect(restarted).toContain("checkpoint");
		expect(restarted).not.toContain(root);
	});
});
