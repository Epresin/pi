import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubagentExtension } from "../../src/extensions/subagent.ts";
import { createTaskBashExtension } from "../../src/extensions/task-bash.ts";
import type { RpcTaskCommand, RpcTaskEvent } from "../../src/modes/rpc/rpc-task-types.ts";
import { createRpcTaskBridge } from "../../src/modes/rpc/rpc-tasks.ts";
import type { RpcResponse } from "../../src/modes/rpc/rpc-types.ts";
import { createHarness, type Harness } from "./harness.ts";

function makeResponder(onSend?: (response: RpcResponse) => void) {
	return {
		success: <T extends RpcTaskCommand["type"]>(id: string | undefined, command: T, data: object): RpcResponse =>
			({ id, type: "response", command, success: true, data }) as RpcResponse,
		error: (id: string | undefined, command: string, message: string): RpcResponse => ({
			id,
			type: "response",
			command,
			success: false,
			error: message,
		}),
		...(onSend ? { send: onSend } : {}),
	};
}

describe("RPC background task bridge", () => {
	let h: Harness;
	let parentCall: ToolCall[] | undefined;

	async function setup(childRespond: FauxResponseFactory) {
		h = await createHarness({
			extensionFactories: [createSubagentExtension()],
			allowedToolNames: ["wait", "cancel", "subagent"],
		});
		h.session.agent.sessionId = h.session.sessionId;
		await h.session.bindExtensions({});
		const respond: FauxResponseFactory = (context, opts, state, model) => {
			if (opts?.sessionId !== h.session.sessionId) return childRespond(context, opts, state, model);
			const calls = parentCall;
			parentCall = undefined;
			return calls ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage("parent reply");
		};
		h.setResponses(Array.from({ length: 40 }, () => respond));
	}

	async function waitForTaskResults(count: number) {
		await vi.waitFor(
			() => {
				const found = h.session.messages.filter((m) => m.role === "custom" && m.customType === "task-result");
				expect(found).toHaveLength(count);
			},
			{ interval: 10, timeout: 3000 },
		);
		await h.session.waitForIdle();
	}

	afterEach(async () => {
		parentCall = undefined;
		await h?.session.beginShutdown();
		h?.cleanup();
	});

	it("stays silent until opt-in subscribe_background_tasks is enabled and emits response before initial snapshot", async () => {
		await setup(() => fauxAssistantMessage("Child hello"));
		const wireLog: Array<RpcTaskEvent | RpcResponse> = [];
		const bridge = createRpcTaskBridge((event) => wireLog.push(event));
		bridge.bind(h.session);

		parentCall = [fauxToolCall("subagent", { prompt: "Say hi" })];
		await h.session.prompt("Delegate a task");
		await waitForTaskResults(1);
		expect(wireLog).toEqual([]);

		// Querying without subscription still works and exposes toolCallId, model, and hasPendingWork.
		const resp = bridge.handleCommand({ id: "1", type: "get_background_tasks" }, makeResponder());
		expect(resp?.success).toBe(true);
		if (!resp || !resp.success || resp.command !== "get_background_tasks") throw new Error("Unexpected response");
		expect(resp.data.hasPendingWork).toBe(false);
		expect(resp.data.tasks).toHaveLength(1);
		expect(resp.data.tasks[0]).toMatchObject({
			tool: "subagent",
			status: "completed",
			deliveryState: "delivered",
			inspectable: true,
		});
		expect(resp.data.tasks[0]?.toolCallId).toBeTruthy();
		expect(resp.data.tasks[0]?.model).toBeTruthy();

		// Subscribing after completion emits response BEFORE initial subsession_snapshot.
		const subResp = bridge.handleCommand(
			{ id: "2", type: "subscribe_background_tasks", enabled: true },
			makeResponder((r) => wireLog.push(r)),
		);
		expect(subResp).toBeUndefined();
		expect(wireLog.length).toBeGreaterThanOrEqual(2);
		expect(wireLog[0]).toMatchObject({ type: "response", command: "subscribe_background_tasks", success: true });
		expect(wireLog[1]).toMatchObject({ type: "subsession_snapshot" });
		bridge.dispose();
	});

	it("streams subsession_snapshot, live subsession_event, receiptId, and runStartIndex on resume", async () => {
		let childTurn = 0;
		let releaseChild: (() => void) | undefined;
		await setup(async () => {
			childTurn++;
			if (childTurn === 1) {
				await new Promise<void>((resolve) => {
					releaseChild = resolve;
				});
			}
			return fauxAssistantMessage(childTurn === 1 ? "First answer" : "Second answer");
		});
		const events: RpcTaskEvent[] = [];
		const bridge = createRpcTaskBridge((event) => events.push(event));
		bridge.bind(h.session);

		const sub = bridge.handleCommand(
			{ id: "sub", type: "subscribe_background_tasks", enabled: true },
			makeResponder(),
		);
		expect(sub?.success).toBe(true);

		parentCall = [fauxToolCall("subagent", { prompt: "First run" })];
		await h.session.prompt("Start first run");
		await vi.waitFor(() => expect(releaseChild).toBeDefined(), { interval: 10, timeout: 3000 });
		releaseChild?.();
		await waitForTaskResults(1);

		const firstSnapshot = events.find((e) => e.type === "subsession_snapshot");
		expect(firstSnapshot).toBeDefined();
		if (firstSnapshot?.type !== "subsession_snapshot") throw new Error("Expected snapshot");
		expect(firstSnapshot.runStartIndex).toBe(0);

		// Assert that live subsession_event frames were actually streamed for the running child.
		const liveChildEvents = events.filter(
			(e) =>
				e.type === "subsession_event" &&
				e.taskId === firstSnapshot.taskId &&
				e.receiptId === firstSnapshot.receiptId,
		);
		expect(liveChildEvents.length).toBeGreaterThan(0);

		const firstTaskId = firstSnapshot.taskId;
		const firstReceiptId = firstSnapshot.receiptId;

		// Check task-result custom message carries receiptId.
		const taskResult = h.session.messages.find((m) => m.role === "custom" && m.customType === "task-result");
		expect(taskResult?.role === "custom" ? taskResult.details : undefined).toMatchObject({
			taskId: firstTaskId,
			receiptId: firstReceiptId,
		});

		// Verify get_task_transcript rejects mismatched receiptId and succeeds with exact pair.
		const bad = bridge.handleCommand(
			{ id: "bad", type: "get_task_transcript", taskId: firstTaskId, receiptId: "wrong" },
			makeResponder(),
		);
		expect(bad?.success).toBe(false);

		const good = bridge.handleCommand(
			{ id: "good", type: "get_task_transcript", taskId: firstTaskId, receiptId: firstReceiptId },
			makeResponder(),
		);
		expect(good?.success).toBe(true);
		if (!good || !good.success || good.command !== "get_task_transcript") throw new Error("Expected transcript");
		expect(good.data.entries.length).toBeGreaterThan(0);

		// Resume the completed subagent with the same task_id: must produce a new receiptId and runStartIndex > 0.
		const prevEventCount = events.length;
		parentCall = [fauxToolCall("subagent", { task_id: firstTaskId, prompt: "Second run" })];
		await h.session.prompt("Continue child");
		await waitForTaskResults(2);

		const newEvents = events.slice(prevEventCount);
		const secondSnapshot = newEvents.find((e) => e.type === "subsession_snapshot");
		expect(secondSnapshot).toBeDefined();
		if (secondSnapshot?.type !== "subsession_snapshot") throw new Error("Expected second snapshot");
		expect(secondSnapshot.taskId).toBe(firstTaskId);
		expect(secondSnapshot.receiptId).not.toBe(firstReceiptId);
		expect(secondSnapshot.runStartIndex).toBeGreaterThan(0);

		// Verify live background_tasks_changed events include deliveryState transitions.
		const changedEvents = events.filter((e) => e.type === "background_tasks_changed");
		expect(changedEvents.some((e) => e.tasks.some((t) => t.deliveryState === "delivered"))).toBe(true);
		bridge.dispose();
	});

	it("emits background_tasks_changed with deliveryState=delivered when model cancels a running task", async () => {
		let childStarted: (() => void) | undefined;
		const startedPromise = new Promise<void>((resolve) => {
			childStarted = resolve;
		});
		await setup(async (_context, opts) => {
			childStarted?.();
			await new Promise<void>((_resolve, reject) => {
				if (opts?.signal?.aborted) {
					reject(new Error("aborted"));
					return;
				}
				opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return fauxAssistantMessage("unreachable");
		});
		const events: RpcTaskEvent[] = [];
		const bridge = createRpcTaskBridge((event) => events.push(event));
		bridge.bind(h.session);
		bridge.handleCommand({ id: "sub", type: "subscribe_background_tasks", enabled: true }, makeResponder());

		// Start subagent
		parentCall = [fauxToolCall("subagent", { prompt: "Long work" })];
		await h.session.prompt("Launch long work");
		await startedPromise;
		await h.session.waitForIdle();

		const runningTask = h.session.getBackgroundTasks()[0];
		expect(runningTask?.status).toBe("running");
		expect(h.session.hasPendingBackgroundWork).toBe(true);

		// Model cancels the task directly via the `cancel` tool (which withdraws automatic task-result).
		const beforeCancel = events.length;
		parentCall = [fauxToolCall("cancel", { task_id: runningTask!.taskId })];
		await h.session.prompt("Cancel the task");
		await h.session.waitForIdle();

		const afterEvents = events.slice(beforeCancel).filter((e) => e.type === "background_tasks_changed");
		const deliveredEvent = afterEvents.find(
			(e) =>
				!e.hasPendingWork &&
				e.tasks.some(
					(t) => t.taskId === runningTask!.taskId && t.status === "cancelled" && t.deliveryState === "delivered",
				),
		);
		expect(deliveredEvent).toBeDefined();
		expect(h.session.hasPendingBackgroundWork).toBe(false);
		bridge.dispose();
	});

	it("validates wire fields and stops emitting after unsubscribe or dispose", async () => {
		await setup(() => fauxAssistantMessage("Child reply"));
		const events: RpcTaskEvent[] = [];
		const bridge = createRpcTaskBridge((event) => events.push(event));
		bridge.bind(h.session);

		// Malformed wire commands at trust boundary must return error responses.
		const badEnabled = bridge.handleCommand(
			{ id: "v1", type: "subscribe_background_tasks", enabled: "false" as unknown as boolean },
			makeResponder(),
		);
		expect(badEnabled?.success).toBe(false);

		const badTranscript = bridge.handleCommand(
			{ id: "v2", type: "get_task_transcript", taskId: "", receiptId: "r1" },
			makeResponder(),
		);
		expect(badTranscript?.success).toBe(false);

		const badCancel = bridge.handleCommand(
			{ id: "v3", type: "cancel_background_task", taskId: "t1", receiptId: "" },
			makeResponder(),
		);
		expect(badCancel?.success).toBe(false);

		// Subscribe then unsubscribe; subsequent task runs must produce zero events.
		bridge.handleCommand({ id: "s1", type: "subscribe_background_tasks", enabled: true }, makeResponder());
		bridge.handleCommand({ id: "s2", type: "subscribe_background_tasks", enabled: false }, makeResponder());
		const countAfterDisable = events.length;

		parentCall = [fauxToolCall("subagent", { prompt: "After disable" })];
		await h.session.prompt("Run after disable");
		await waitForTaskResults(1);
		expect(events.length).toBe(countAfterDisable);
		bridge.dispose();
	});

	it("includes exitCode and timedOut in task-bash final details", async () => {
		h = await createHarness({
			extensionFactories: [createTaskBashExtension()],
			allowedToolNames: ["wait", "cancel", "bash"],
		});
		await h.session.bindExtensions({});
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo ok; exit 3" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("Run bash");
		const toolResult = h.session.messages.find((m) => m.role === "toolResult" && m.toolName === "bash");
		expect(toolResult?.role === "toolResult" ? toolResult.details : undefined).toMatchObject({
			exitCode: 3,
			timedOut: false,
		});
	});
});
