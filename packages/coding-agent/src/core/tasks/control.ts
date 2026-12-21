// The shared, model-only task controls. Individual tools define all business interactions.
import { Type } from "typebox";
import { defineTool } from "../extensions/types.ts";
import { cancelRenderers, waitRenderers } from "./control-renderers.ts";
import { TASK_CANCEL_TIMEOUT_MS, TASK_WAIT_TIMEOUT_MS } from "./runtime.ts";

const metadata = {
	exposure: "model-only",
	constrainedSampling: { type: "json_schema", strict: "prefer" },
} as const;
const taskId = Type.String({ minLength: 1, description: "Task ID." });

/** Each model-only control has its own schema and can be enabled independently. */
export function createTaskTools() {
	return [
		defineTool({
			...metadata,
			name: "wait",
			label: "Wait for task events",
			description: `Wait for any background task to finish or request input. Returns task progress after ${TASK_WAIT_TIMEOUT_MS / 60_000} minutes if no event occurs. Call alone.`,
			promptSnippet: "Wait for the next background task event",
			promptGuidelines: [
				"You can continue independent work while tasks run in the background. To wait for a task event, call wait on its own.",
			],
			parameters: Type.Object({}, { additionalProperties: false }),
			...waitRenderers,
			execute: (_args, { tasks }) => tasks.wait(),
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
