/**
 * Opt-in RPC bridge for EPI background tasks and live inspectable child sessions.
 *
 * Subscription is connection-scoped and off by default so upstream RPC clients never receive
 * unexpected events. When enabled via `subscribe_background_tasks`, the response is emitted first
 * and newly observed inspectable receipts then emit a synchronous `subsession_snapshot` followed
 * by live `subsession_event`s.
 */

import type { AgentSession } from "../../core/agent-session.ts";
import type { BackgroundTaskInfo } from "../../core/tasks/session-tasks.ts";
import { toJsonEvent } from "../json-event.ts";
import type { RpcTaskCommand, RpcTaskEvent, RpcTaskResponse } from "./rpc-task-types.ts";
import type { RpcResponse } from "./rpc-types.ts";

interface ObservedChild {
	unsubscribe?: () => void;
}

export interface RpcTaskBridge {
	bind(session: AgentSession): void;
	dispose(): void;
	handleCommand(
		command: RpcTaskCommand,
		respond: {
			success: <T extends RpcTaskCommand["type"]>(id: string | undefined, command: T, data: object) => RpcResponse;
			error: (id: string | undefined, command: string, message: string) => RpcResponse;
			send?: (response: RpcResponse) => void;
		},
	): RpcResponse | undefined;
}

export function isRpcTaskCommand(command: { type: string }): command is RpcTaskCommand {
	return (
		command.type === "subscribe_background_tasks" ||
		command.type === "get_background_tasks" ||
		command.type === "get_task_transcript" ||
		command.type === "cancel_background_task"
	);
}

export function createRpcTaskBridge(output: (event: RpcTaskEvent) => void): RpcTaskBridge {
	let session: AgentSession | undefined;
	let subscribed = false;
	let unsubscribeRegistry: (() => void) | undefined;
	// Nested maps (taskId -> receiptId -> record) avoid per-event composite key string allocations.
	const observed = new Map<string, Map<string, ObservedChild>>();

	const clearSessionSubscriptions = (): void => {
		unsubscribeRegistry?.();
		unsubscribeRegistry = undefined;
		for (const byReceipt of observed.values()) {
			for (const child of byReceipt.values()) {
				child.unsubscribe?.();
			}
		}
		observed.clear();
	};

	const findTask = (current: AgentSession, taskId: string, receiptId: string): BackgroundTaskInfo | undefined => {
		return current.getBackgroundTasks().find((row) => row.taskId === taskId && row.receiptId === receiptId);
	};

	const observeInspectable = (current: AgentSession, tasks: readonly BackgroundTaskInfo[]): void => {
		const activeByTask = new Map<string, Set<string>>();
		const sessionId = current.sessionId;

		for (const task of tasks) {
			if (!task.inspectable) continue;
			let activeReceipts = activeByTask.get(task.taskId);
			if (!activeReceipts) {
				activeReceipts = new Set();
				activeByTask.set(task.taskId, activeReceipts);
			}
			activeReceipts.add(task.receiptId);

			let byReceipt = observed.get(task.taskId);
			const existing = byReceipt?.get(task.receiptId);
			if (existing) {
				if (task.endedAt !== undefined && existing.unsubscribe) {
					existing.unsubscribe();
					existing.unsubscribe = undefined;
				}
				continue;
			}

			const inspection = current.inspectBackgroundTask(task);
			if (!inspection) continue;

			const record: ObservedChild = {};
			if (!byReceipt) {
				byReceipt = new Map();
				observed.set(task.taskId, byReceipt);
			}
			byReceipt.set(task.receiptId, record);

			// Attach live listener synchronously before serializing snapshot so no transition between
			// snapshot and subsequent events can be dropped; queue any synchronous re-entrant events
			// until the snapshot is emitted.
			let snapshotEmitted = false;
			const buffered: RpcTaskEvent[] = [];
			if (task.endedAt === undefined && inspection.subscribe) {
				record.unsubscribe = inspection.subscribe((childEvent) => {
					if (!subscribed || session !== current) return;
					const wireEvent: RpcTaskEvent = {
						type: "subsession_event",
						sessionId,
						taskId: task.taskId,
						receiptId: task.receiptId,
						event: toJsonEvent(childEvent),
					};
					if (!snapshotEmitted) {
						buffered.push(wireEvent);
					} else {
						output(wireEvent);
					}
				});
			}

			output({
				type: "subsession_snapshot",
				sessionId,
				taskId: task.taskId,
				receiptId: task.receiptId,
				entries: inspection.entries.slice(),
				runStartIndex: inspection.runStartIndex ?? 0,
				...(inspection.streamingMessage ? { streamingMessage: inspection.streamingMessage } : {}),
			});
			snapshotEmitted = true;
			for (const queued of buffered) output(queued);
		}

		for (const [taskId, byReceipt] of observed) {
			const activeReceipts = activeByTask.get(taskId);
			for (const [receiptId, child] of byReceipt) {
				if (!activeReceipts?.has(receiptId)) {
					child.unsubscribe?.();
					byReceipt.delete(receiptId);
				}
			}
			if (byReceipt.size === 0) observed.delete(taskId);
		}
	};

	const attachRegistry = (
		current: AgentSession,
		options: { emitInitialChange: boolean; observeNow: boolean },
	): BackgroundTaskInfo[] => {
		clearSessionSubscriptions();
		const emitChange = () => {
			if (!subscribed || session !== current) return;
			const tasks = current.getBackgroundTasks();
			output({
				type: "background_tasks_changed",
				sessionId: current.sessionId,
				tasks,
				hasPendingWork: current.hasPendingBackgroundWork,
			});
			observeInspectable(current, tasks);
		};
		unsubscribeRegistry = current.subscribeBackgroundTasks(emitChange);
		const tasks = current.getBackgroundTasks();
		if (options.emitInitialChange) {
			output({
				type: "background_tasks_changed",
				sessionId: current.sessionId,
				tasks,
				hasPendingWork: current.hasPendingBackgroundWork,
			});
		}
		if (options.observeNow) {
			observeInspectable(current, tasks);
		}
		return tasks;
	};

	return {
		bind(nextSession: AgentSession): void {
			clearSessionSubscriptions();
			session = nextSession;
			if (subscribed) {
				attachRegistry(nextSession, { emitInitialChange: true, observeNow: true });
			}
		},

		dispose(): void {
			subscribed = false;
			clearSessionSubscriptions();
			session = undefined;
		},

		handleCommand(command, respond): RpcResponse | undefined {
			const id = command.id;
			const current = session;
			if (!current) {
				return respond.error(id, command.type, "Session is not initialized");
			}

			switch (command.type) {
				case "subscribe_background_tasks": {
					// Wire trust boundary: validate boolean `enabled` explicitly.
					const enabled = (command as { enabled?: unknown }).enabled;
					if (typeof enabled !== "boolean") {
						return respond.error(id, "subscribe_background_tasks", "Invalid field: enabled must be a boolean");
					}
					if (enabled) {
						subscribed = true;
						const tasks = unsubscribeRegistry
							? current.getBackgroundTasks()
							: attachRegistry(current, { emitInitialChange: false, observeNow: false });
						const response = respond.success(id, "subscribe_background_tasks", {
							enabled: true,
							sessionId: current.sessionId,
							tasks,
							hasPendingWork: current.hasPendingBackgroundWork,
						} satisfies Extract<RpcTaskResponse, { command: "subscribe_background_tasks" }>["data"]);
						// Emit the subscription response BEFORE initial subsession snapshots so wire order
						// always delivers the task registry before its child snapshots.
						if (respond.send) {
							respond.send(response);
							observeInspectable(current, tasks);
							return undefined;
						}
						observeInspectable(current, tasks);
						return response;
					}
					subscribed = false;
					clearSessionSubscriptions();
					return respond.success(id, "subscribe_background_tasks", {
						enabled: false,
						sessionId: current.sessionId,
						tasks: current.getBackgroundTasks(),
						hasPendingWork: current.hasPendingBackgroundWork,
					} satisfies Extract<RpcTaskResponse, { command: "subscribe_background_tasks" }>["data"]);
				}

				case "get_background_tasks": {
					return respond.success(id, "get_background_tasks", {
						sessionId: current.sessionId,
						tasks: current.getBackgroundTasks(),
						hasPendingWork: current.hasPendingBackgroundWork,
					} satisfies Extract<RpcTaskResponse, { command: "get_background_tasks" }>["data"]);
				}

				case "get_task_transcript": {
					// Wire trust boundary: validate taskId and receiptId strings.
					const taskId = (command as { taskId?: unknown }).taskId;
					const receiptId = (command as { receiptId?: unknown }).receiptId;
					if (typeof taskId !== "string" || !taskId || typeof receiptId !== "string" || !receiptId) {
						return respond.error(
							id,
							"get_task_transcript",
							"Invalid fields: taskId and receiptId must be non-empty strings",
						);
					}
					const row = findTask(current, taskId, receiptId);
					if (!row) {
						return respond.error(
							id,
							"get_task_transcript",
							`Background task not found: ${taskId} (${receiptId})`,
						);
					}
					const inspection = current.inspectBackgroundTask(row);
					if (!inspection) {
						return respond.error(
							id,
							"get_task_transcript",
							`Background task is not inspectable: ${taskId} (${receiptId})`,
						);
					}
					return respond.success(id, "get_task_transcript", {
						sessionId: current.sessionId,
						taskId: row.taskId,
						receiptId: row.receiptId,
						entries: inspection.entries.slice(),
						runStartIndex: inspection.runStartIndex ?? 0,
						...(inspection.streamingMessage ? { streamingMessage: inspection.streamingMessage } : {}),
					} satisfies Extract<RpcTaskResponse, { command: "get_task_transcript" }>["data"]);
				}

				case "cancel_background_task": {
					// Wire trust boundary: validate taskId and receiptId strings.
					const taskId = (command as { taskId?: unknown }).taskId;
					const receiptId = (command as { receiptId?: unknown }).receiptId;
					if (typeof taskId !== "string" || !taskId || typeof receiptId !== "string" || !receiptId) {
						return respond.error(
							id,
							"cancel_background_task",
							"Invalid fields: taskId and receiptId must be non-empty strings",
						);
					}
					const row = findTask(current, taskId, receiptId);
					if (!row) {
						return respond.success(id, "cancel_background_task", {
							cancelled: false,
						} satisfies Extract<RpcTaskResponse, { command: "cancel_background_task" }>["data"]);
					}
					return respond.success(id, "cancel_background_task", {
						cancelled: current.cancelBackgroundTask(row),
					} satisfies Extract<RpcTaskResponse, { command: "cancel_background_task" }>["data"]);
				}
			}
		},
	};
}
