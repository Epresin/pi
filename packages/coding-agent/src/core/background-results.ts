// Background completions are data, not another tool result for the already paired call.
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { NestedToolCalls } from "@earendil-works/pi-ai";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { writeOutputFile } from "../utils/output-files.ts";
import type { CustomMessage } from "./messages.ts";
import type { SessionEntry } from "./session-manager.ts";
import { formatToolDuration } from "./tools/render-utils.ts";
import { DEFAULT_MAX_BYTES, sliceHead, truncateTail } from "./tools/truncate.ts";

export interface BackgroundTaskInfo {
	readonly id: string;
	readonly toolName: string;
	readonly label?: string;
	/** Agent executions use the same outbox but are addressed only by name. */
	readonly agentName?: string;
	readonly toolCallId: string;
	readonly status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
	readonly startedAt: number;
	readonly endedAt?: number;
}

export interface BackgroundResult {
	task: BackgroundTaskInfo;
	content: AgentToolResult["content"];
	nestedCalls?: NestedToolCalls;
}

export const BACKGROUND_RESULT = "background-result";
export const BACKGROUND_COMPLETION = "background-completion";
export const BACKGROUND_ACK = "background-ack";

/** Task labels are public in both the transcript and the task list. */
export function normalizeTaskLabel(label: string): string | undefined {
	const text = replaceControlCharacters(stripTerminalSequences(label)).replace(/\s+/g, " ").trim();
	return text.length > 80 ? `${sliceHead(text, 79)}…` : text || undefined;
}

export function taskIdentity(task: BackgroundTaskInfo): string {
	return task.agentName ? `Agent ${task.agentName}` : `Background task ${task.id} (${taskTitle(task)})`;
}

export function taskTitle(task: BackgroundTaskInfo): string {
	return task.label ? `${task.toolName}: ${task.label}` : task.toolName;
}

/** A restored interrupted call has no known end time. Never let its elapsed time grow. */
export function taskElapsedMs(task: BackgroundTaskInfo, now: number): number | undefined {
	const end = task.status === "running" ? now : task.endedAt;
	return end === undefined ? undefined : Math.max(0, end - task.startedAt);
}

// Details and custom entries may come from extensions or a session file.
function isTaskInfo(value: unknown): value is BackgroundTaskInfo {
	return (
		!!value &&
		typeof value === "object" &&
		"id" in value &&
		typeof value.id === "string" &&
		"toolName" in value &&
		typeof value.toolName === "string" &&
		"toolCallId" in value &&
		typeof value.toolCallId === "string" &&
		"startedAt" in value &&
		typeof value.startedAt === "number" &&
		(!("agentName" in value) ||
			(typeof value.agentName === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value.agentName))) &&
		(!("endedAt" in value) || typeof value.endedAt === "number") &&
		(!("label" in value) || (typeof value.label === "string" && value.label === normalizeTaskLabel(value.label))) &&
		"status" in value &&
		(value.status === "running" ||
			value.status === "completed" ||
			value.status === "failed" ||
			value.status === "cancelled" ||
			value.status === "interrupted")
	);
}

/** Identify the short-lived running receipt in a tool result, including on replay. */
export function isBackgroundReceipt(details: unknown): details is { backgroundTask: BackgroundTaskInfo } {
	return (
		!!details &&
		typeof details === "object" &&
		"backgroundTask" in details &&
		isTaskInfo(details.backgroundTask) &&
		details.backgroundTask.status === "running"
	);
}

function isResult(value: unknown): value is BackgroundResult {
	return (
		!!value &&
		typeof value === "object" &&
		"task" in value &&
		isTaskInfo(value.task) &&
		value.task.status !== "running" &&
		"content" in value &&
		Array.isArray(value.content) &&
		value.content.every(
			(block) =>
				block &&
				(block.type === "text"
					? typeof block.text === "string"
					: block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string"),
		)
	);
}

/** Both a committed wait result and an automatically delivered message acknowledge the same task IDs. */
export function deliveredTasks(details: unknown): BackgroundTaskInfo[] {
	if (
		!details ||
		typeof details !== "object" ||
		!("backgroundTasks" in details) ||
		!Array.isArray(details.backgroundTasks)
	)
		return [];
	return details.backgroundTasks.filter(isTaskInfo);
}

/** Rebuild the branch's outbox, never replaying the operation itself. */
export function restoreBackgroundResults(branch: readonly SessionEntry[]): {
	recent: BackgroundTaskInfo[];
	pending: BackgroundResult[];
} {
	const tasks = new Map<string, BackgroundTaskInfo>();
	const results = new Map<string, BackgroundResult>();
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === BACKGROUND_COMPLETION && isResult(entry.data)) {
			// An immediate job may finish before the batch appends the running receipt.
			results.set(entry.data.task.id, entry.data);
		} else if (
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			isBackgroundReceipt(entry.message.details)
		) {
			const task = entry.message.details.backgroundTask;
			tasks.set(task.id, task);
		} else {
			const details =
				entry.type === "custom" && entry.customType === BACKGROUND_ACK
					? entry.data
					: entry.type === "custom_message" && entry.customType === BACKGROUND_RESULT
						? entry.details
						: entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "wait"
							? entry.message.details
							: undefined;
			for (const task of deliveredTasks(details)) {
				if (tasks.has(task.id)) tasks.set(task.id, task);
			}
		}
	}
	const recent: BackgroundTaskInfo[] = [];
	const pending: BackgroundResult[] = [];
	for (const task of tasks.values()) {
		if (task.status !== "running") recent.push(task);
		else
			pending.push(
				results.get(task.id) ?? {
					task: { ...task, status: "interrupted" },
					content: [
						{
							type: "text",
							text: "No final result was recorded. The operation was not restarted; its effects are unknown.",
						},
					],
				},
			);
	}
	return { recent, pending };
}

/** Bound extension output as well as built-in results. Keep image blocks rather than serializing them as text. */
export async function limitBackgroundContent(content: AgentToolResult["content"]): Promise<AgentToolResult["content"]> {
	const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	if (Buffer.byteLength(text) <= DEFAULT_MAX_BYTES + 1024) return content;
	const tail = truncateTail(text);
	let notice: string;
	try {
		notice = `Full output: ${await writeOutputFile("pi-task", ".log", text)}`;
	} catch (error) {
		notice = `Could not save full output: ${String(error)}`;
	}
	return [
		{ type: "text", text: `[Output truncated. ${notice}]\n${tail.content}` },
		...content.filter((block) => block.type === "image"),
	];
}

/** Combine only results that are already ready; never hold one completion open waiting for another. */
export function backgroundMessage(
	results: BackgroundResult[],
): CustomMessage & { content: AgentToolResult["content"] } {
	const content: AgentToolResult["content"] = [];
	const calls: NestedToolCalls[] = [];
	const timestamp = Date.now();
	for (const { task, content: output, nestedCalls } of results) {
		const elapsed = taskElapsedMs(task, timestamp);
		const duration = elapsed === undefined ? "" : ` in ${formatToolDuration(elapsed)}`;
		content.push(
			{
				type: "text",
				text: `[${taskIdentity(task)} ${task.status}${duration}; tool output follows]`,
			},
			...output,
		);
		if (nestedCalls) calls.push(nestedCalls);
	}
	return {
		role: "custom",
		customType: BACKGROUND_RESULT,
		display: true,
		timestamp,
		content,
		details: {
			backgroundTasks: results.map((row) => row.task),
			...(calls.length ? { backgroundNestedCalls: calls } : {}),
		},
	};
}
