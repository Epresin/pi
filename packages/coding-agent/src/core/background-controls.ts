// Model-only controls. Waiting in a nested script would keep a worker parked on another job.
import { Type } from "typebox";
import { type BackgroundTaskInfo, taskElapsedMs, taskTitle } from "./background-results.ts";
import type { BackgroundTasks } from "./background-tasks.ts";
import type { BuiltinToolDefinition } from "./extensions/types.ts";
import { formatToolDuration } from "./tools/render-utils.ts";

const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 2_147_483_647;
const waitSchema = Type.Object({
	timeout_ms: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: MAX_WAIT_MS,
			description: "Maximum wait in milliseconds (default 30000). Use 0 to check immediately. Does not stop tasks.",
		}),
	),
});

// Reject fractions before integer coercion, including values rewritten by tool hooks.
function waitTimeout(value: unknown): number {
	if (value == null) return DEFAULT_WAIT_MS;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_WAIT_MS) {
		throw new Error(`timeout_ms must be a non-negative integer up to ${MAX_WAIT_MS}`);
	}
	return value;
}

/** Model and terminal use the same stable order: active first, then most recently finished. */
export function orderedTasks(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
	return tasks.toSorted((a, b) => {
		if (a.status === "running") return b.status === "running" ? 0 : -1;
		if (b.status === "running") return 1;
		return (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt);
	});
}

/** A compact list row, without any tool output. */
export function formatTaskRow(task: BackgroundTaskInfo, now: number): string {
	const ms = taskElapsedMs(task, now);
	const duration = ms === undefined ? "—" : formatToolDuration(ms);
	return [task.id, task.toolName, task.status, duration, task.label].filter(Boolean).join("  ");
}

function formatProgress(
	info: BackgroundTaskInfo & { elapsedMs?: number; lastOutputAgoMs?: number | null },
	text: string | undefined,
	empty: string,
): string {
	const target = info.agentName ? `Agent ${info.agentName}` : `Task ${info.id} (${taskTitle(info)})`;
	const lines = [`${target} ${info.status}`];
	if (info.elapsedMs !== undefined) {
		let timing = `Elapsed: ${formatToolDuration(info.elapsedMs)}`;
		if (info.lastOutputAgoMs !== undefined) {
			const last = info.lastOutputAgoMs === null ? "none yet" : `${formatToolDuration(info.lastOutputAgoMs)} ago`;
			timing += ` | Last output: ${last}`;
		}
		lines.push(timing);
	}
	if (text !== undefined) lines.push(text || empty);
	else if (info.status === "running") lines.push("[Preview withheld until result hooks run]");
	return lines.join("\n");
}

function progressReport(tasks: BackgroundTasks) {
	const rows = tasks.readProgress();
	const text = rows.map(({ info, text }) => formatProgress(info, text, "[No new output]")).join("\n\n");
	return {
		content: [{ type: "text" as const, text }],
		details: { timedOut: true, tasks: rows.map((row) => row.info) },
	};
}

const controlSchema = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("status"), Type.Literal("cancel")]),
	id: Type.Optional(Type.String({ description: "Task ID, required for status and cancel." })),
});

export function createBackgroundControls(tasks: BackgroundTasks) {
	const wait: BuiltinToolDefinition<typeof waitSchema> = {
		name: "wait",
		label: "Wait",
		description:
			"Wait for any background task or agent to finish. On timeout returns running status and new output. Results also arrive automatically while you work. Steering interrupts the wait, not the task.",
		parameters: waitSchema,
		background: { mode: "disabled" },
		exposure: "model-only",
		executionMode: "sequential",
		prepareArguments(args) {
			if (args && typeof args === "object" && "timeout_ms" in args)
				return { timeout_ms: waitTimeout(args.timeout_ms) };
			return {};
		},
		async execute(toolCallId, args, signal) {
			const reason = await tasks.wait(signal, waitTimeout(args.timeout_ms));
			signal?.throwIfAborted();
			const message = tasks.message(toolCallId);
			if (message) return { content: message.content, details: message.details };
			if (reason === "timeout" && tasks.hasRunning) return progressReport(tasks);
			const text = tasks.hasRunning ? "Wait interrupted by a message." : "No background tasks to wait for.";
			return { content: [{ type: "text", text }], details: {} };
		},
	};
	const control: BuiltinToolDefinition<typeof controlSchema> = {
		name: "task_control",
		label: "Task control",
		description:
			"List running and recent tasks in this session, check status and recent output by ID without consuming them, or cancel a running task.",
		parameters: controlSchema,
		background: { mode: "disabled" },
		exposure: "model-only",
		async execute(_callId, { action, id }) {
			if (action === "list") {
				const rows = orderedTasks(tasks.list());
				const now = Date.now();
				const text = rows.map((task) => formatTaskRow(task, now)).join("\n") || "No background tasks.";
				return { content: [{ type: "text", text }], details: { tasks: rows } };
			}
			if (!id) throw new Error(`Task ID required for ${action}`);
			if (action === "cancel" && !tasks.cancel(id)) throw new Error(`No running background task: ${id}`);
			const snapshot = tasks.inspect(id);
			if (!snapshot) throw new Error(`Unknown background task: ${id}`);
			const { info, text } = snapshot;
			const report = formatProgress(info, action === "cancel" ? undefined : text, "[No output yet]");
			return { content: [{ type: "text", text: report }], details: { tasks: [info] } };
		},
	};
	return [wait, control];
}
