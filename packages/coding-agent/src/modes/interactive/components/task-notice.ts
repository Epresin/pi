// The notice owns a new display row, not a second tool call or a reference to a live task.
import { Text, type TUI } from "@earendil-works/pi-tui";
import type { ToolRenderers } from "../../../core/extensions/types.ts";
import { renderDelivery, taskLabel, taskText } from "../../../core/tasks/renderer.ts";
import type { TaskNotice } from "../../../core/tasks/transcript.ts";
import { formatToolDuration } from "../../../core/tools/render-utils.ts";
import { ToolExecutionComponent, type ToolExecutionOptions } from "./tool-execution.ts";

/** Share Pi's ordinary box, image handling, expansion, and optional layout without replaying renderCall. */
export function createTaskNoticeComponent(
	notice: TaskNotice,
	tool: ToolRenderers | undefined,
	options: ToolExecutionOptions,
	ui: Pick<TUI, "requestRender">,
	cwd: string,
): ToolExecutionComponent {
	const { kind, toolCallId, taskId, isError, output } = notice;
	const elapsedMs = kind === "input" ? undefined : notice.elapsedMs;
	const row = new ToolExecutionComponent(
		notice.tool,
		toolCallId,
		undefined,
		{ ...options, taskNotice: kind },
		{
			layout: tool?.layout,
			renderCall(_args, theme) {
				const title = theme.fg("toolTitle", theme.bold(taskLabel(notice.tool)));
				const status =
					kind === "input"
						? theme.fg("warning", "needs input")
						: kind === "cancelled"
							? theme.fg("muted", notice.cancelledByUser ? "cancelled by user" : "cancelled")
							: isError
								? theme.fg("error", "failed")
								: theme.fg("success", "completed");
				const info = [taskLabel(taskId)];
				if (kind === "input" && notice.rootTaskId !== taskId) info.push(`root ${taskLabel(notice.rootTaskId)}`);
				if (elapsedMs !== undefined) info.push(elapsedMs < 1000 ? `${elapsedMs}ms` : formatToolDuration(elapsedMs));
				return new Text(`${title} ${status} ${theme.fg("muted", `· ${info.join(" · ")}`)}`, 0, 0);
			},
			renderResult(result, _options, theme, context) {
				if (kind !== "result") return taskText(result, theme, context);
				return renderDelivery(tool?.renderTaskNotice, "result", result, theme, context);
			},
		},
		ui,
		cwd,
	);
	row.updateResult({ ...output, isError, durationMs: elapsedMs });
	return row;
}
