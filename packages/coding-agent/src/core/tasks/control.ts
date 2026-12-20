// The shared, model-only task controls. Individual tools define all business interactions.
import { Type } from "typebox";
import { defineTool } from "../extensions/types.ts";
import { cancelRenderers, waitRenderers } from "./control-renderers.ts";
import { TASK_CANCEL_TIMEOUT_MS, TASK_WAIT_MS } from "./runtime.ts";

const metadata = {
	exposure: "model-only",
	constrainedSampling: { type: "json_schema", strict: "prefer" },
} as const;
const taskId = Type.String({ minLength: 1, description: "Task ID." });
const waitMs = Type.Integer({
	minimum: 0,
	description: `Wait up to this many ms. Default ${TASK_WAIT_MS.default}; clamped to ${TASK_WAIT_MS.min}–${TASK_WAIT_MS.max} per call. Returns early on completion or an input request.`,
});

/** Each model-only control has its own schema and can be enabled independently. */
export function createTaskTools() {
	return [
		defineTool({
			...metadata,
			name: "wait",
			label: "Wait for task events",
			description:
				"Wait for any background task to finish or request input. Notifications arrive separately. On timeout, returns task IDs, status and new output without stopping the work. Call alone; returns immediately alongside other calls or with nothing to wait for. Omit wait_ms for the default (null if required).",
			promptSnippet: "Wait for the next background task event",
			promptGuidelines: [
				"You can continue independent work while tasks run in the background. To wait for a task event, call wait on its own.",
			],
			parameters: Type.Object({ wait_ms: Type.Optional(waitMs) }, { additionalProperties: false }),
			...waitRenderers,
			execute: ({ wait_ms }, { tasks }) => tasks.wait(wait_ms ?? TASK_WAIT_MS.default),
		}),
		defineTool({
			...metadata,
			name: "cancel",
			label: "Cancel task",
			description: `Cancel a running task and its children. Waits up to ${TASK_CANCEL_TIMEOUT_MS / 1000} seconds for cleanup and reports an error if it cannot be confirmed. Cancellation discards undelivered output.`,
			promptSnippet: "Cancel a running task",
			parameters: Type.Object({ task_id: taskId }, { additionalProperties: false }),
			...cancelRenderers,
			execute: ({ task_id }, { tasks }) => tasks.cancel(task_id),
		}),
	];
}
