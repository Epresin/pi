// Structural boundaries between task envelopes and tool output in the transcript.
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { CustomMessage } from "../messages.ts";
import { formatToolDuration } from "../tools/render-utils.ts";

export interface TaskReceipt {
	kind: "task-receipt";
	taskId: string;
	tool: string;
	status: "running";
	elapsedMs: number;
	progress?: unknown;
}

/** Index the original blocks, not a second copy of potentially sensitive output. */
export interface WaitSection {
	index: number;
	heading: string;
	tool: string;
	taskId: string;
	status: string;
	elapsedMs: number;
	needsInput: boolean;
	progress?: unknown;
}

interface NoticeBody {
	toolCallId: string;
	tool: string;
	taskId: string;
	output: AgentToolResult<unknown>;
}

export type TaskNotice = NoticeBody &
	(
		| { kind: "input"; rootTaskId: string; isError: false }
		| { kind: "result"; elapsedMs: number; isError: boolean }
		| { kind: "cancelled"; elapsedMs: number; isError: false; cancelledByUser: boolean }
	);

export const NOTIFICATION_AVAILABLE = "Notification available.";

/** A message hook can reject one stream in a wait or withdraw a whole receipt before commit. */
export function isTaskSnapshot(details: unknown): boolean {
	const kind = (details as { kind?: unknown } | undefined)?.kind;
	return kind === "task-receipt" || kind === "task-progress";
}

export function receiptHeading({ taskId, tool, elapsedMs }: TaskReceipt): string {
	return `Task ${taskId} (${tool}) running. Result will arrive automatically. Elapsed ${formatToolDuration(elapsedMs)}.`;
}

export function waitHeading(waitMs: number, running: number, finishing: number): string {
	return `Wait timed out after ${waitMs} ms. ${running} running, ${finishing} finishing.`;
}

export function cancelConfirmation(taskId: string, status: string, already: boolean, cancelledByUser = false): string {
	return `Task ${taskId} ${already ? "already " : ""}${status}${cancelledByUser ? " by user" : ""}.`;
}

export function resultHeading(
	taskId: string,
	tool: string,
	status: string,
	isError?: boolean,
	cancelledByUser = false,
): string {
	if (cancelledByUser) return `Task ${taskId} (${tool}) cancelled by user.`;
	return `Task ${taskId} (${tool}) ${status}; ${isError ? "tool error" : "tool output"} follows`;
}

export function inputPrefix(taskId: string, tool: string, rootTaskId: string): string {
	return `Task ${taskId} (${tool}) needs input${rootTaskId !== taskId ? ` (root ${rootTaskId})` : ""}: `;
}

/** Message hooks and session files can replace content independently of details. Never discard an edited block. */
export function taskReceipt(details: unknown, first?: { type: string; text?: string }): TaskReceipt | undefined {
	const receipt = details as Partial<TaskReceipt> | undefined;
	if (
		receipt?.kind !== "task-receipt" ||
		receipt.status !== "running" ||
		typeof receipt.taskId !== "string" ||
		typeof receipt.tool !== "string" ||
		typeof receipt.elapsedMs !== "number"
	)
		return;
	const { kind, status, taskId, tool, elapsedMs, progress } = receipt;
	const value = { kind, status, taskId, tool, elapsedMs, progress } as const;
	if (first?.type === "text" && first.text === receiptHeading(value)) return value;
}

/** Decode only session-owned notices. A user pasting a notification, or XML in an answer, is just text. */
export function taskNotice(message: CustomMessage): TaskNotice | undefined {
	if (message.customType !== "task-result" && message.customType !== "task-input") return;
	const { toolCallId, taskId, tool, rootTaskId, status, elapsedMs, isError, result, cancelledByUser } =
		(message.details ?? {}) as Record<string, unknown>;
	if (typeof toolCallId !== "string" || typeof taskId !== "string" || typeof tool !== "string") return;
	const { content } = message;
	if (message.customType === "task-input") {
		if (typeof rootTaskId !== "string" || typeof content !== "string") return;
		const prefix = inputPrefix(taskId, tool, rootTaskId);
		if (!content.startsWith(prefix)) return;
		return {
			kind: "input",
			toolCallId,
			taskId,
			tool,
			rootTaskId,
			isError: false,
			output: { content: [{ type: "text", text: content.slice(prefix.length) }], details: undefined },
		};
	}
	const byUser = status === "cancelled" && cancelledByUser === true;
	if (
		(status !== "completed" && status !== "failed" && status !== "cancelled") ||
		typeof elapsedMs !== "number" ||
		typeof content === "string" ||
		content[0]?.type !== "text" ||
		content[0].text !== resultHeading(taskId, tool, status, isError === true, byUser)
	)
		return;
	const output = { content: content.slice(1), details: result };
	if (status === "cancelled")
		return {
			kind: "cancelled",
			toolCallId,
			taskId,
			tool,
			elapsedMs,
			output,
			isError: false,
			cancelledByUser: byUser,
		};
	return {
		kind: "result",
		toolCallId,
		taskId,
		tool,
		elapsedMs,
		output,
		isError: status === "failed" || isError === true,
	};
}
