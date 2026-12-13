// Model-only controls. Waiting in a nested script would keep a worker parked on another job.
import { Type } from "typebox";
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

function progressReport(tasks: BackgroundTasks) {
	const rows = tasks.readProgress();
	const text = rows
		.map(({ info, text }) => {
			const last = info.lastOutputAgoMs === null ? "none yet" : `${formatToolDuration(info.lastOutputAgoMs)} ago`;
			const output =
				text === undefined ? "[Preview withheld until tool result hooks run]" : text || "[No new output]";
			return `Task ${info.id} (${info.toolName}) running\nElapsed: ${formatToolDuration(info.elapsedMs)} | Last output: ${last}\n${output}`;
		})
		.join("\n\n");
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
			"Wait for any background task to finish. On timeout returns running status and new output. Results also arrive automatically while you work. Steering interrupts the wait, not the task.",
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
			"List recent background tasks in this session, inspect status, or cancel a running task by ID. Checking status does not consume its result.",
		parameters: controlSchema,
		background: { mode: "disabled" },
		exposure: "model-only",
		async execute(_callId, { action, id }) {
			if (action !== "list" && !id) throw new Error(`Task ID required for ${action}`);
			if (action === "cancel" && id && !tasks.cancel(id)) throw new Error(`No running background task: ${id}`);
			const rows = tasks.list().filter((task) => action === "list" || id === task.id);
			if (action !== "list" && rows.length === 0) throw new Error(`Unknown background task: ${id}`);
			const text =
				rows.map((task) => `${task.id} ${task.toolName}: ${task.status}`).join("\n") || "No background tasks.";
			return { content: [{ type: "text", text }], details: { tasks: rows } };
		},
	};
	return [wait, control];
}
