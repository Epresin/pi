// Only the assignment, public tool progress and the final answer belong to the parent transcript.
import { Markdown, Text } from "@earendil-works/pi-tui";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import { getMarkdownTheme } from "../../modes/interactive/theme/theme.ts";
import { taskLabel, taskText, withTaskRenderers } from "../tasks/renderer.ts";
import { getTextOutput, str } from "../tools/render-utils.ts";

export const subagentRenderers = withTaskRenderers({
	renderCall(raw, theme, context) {
		const args = raw as { prompt?: unknown; task_id?: unknown } | undefined;
		const prompt = str(args?.prompt) ?? "";
		const id = str(args?.task_id);
		const title = theme.fg("toolTitle", theme.bold("subagent")) + (id ? theme.fg("muted", ` ${taskLabel(id)}`) : "");
		if (context.expanded) {
			return new Text(`${title}\n${theme.fg("toolOutput", prompt.split("\n").map(taskLabel).join("\n"))}`, 0, 0);
		}
		return new VisualLinePreview({
			text: `${title}  ${taskLabel(prompt).trim() || "…"}`,
			maxVisualLines: 2,
			keep: "start",
			formatHint: () => context.keyHint("app.tools.expand", "to expand"),
		});
	},
	renderProgress(result, theme, context) {
		const { calls, current } = (result.details ?? {}) as Record<string, unknown>;
		// A hook may replace the body without touching the snapshot. Never restore redacted names from metadata.
		if (
			typeof calls === "number" &&
			Array.isArray(current) &&
			current.every((name) => typeof name === "string") &&
			result.content.length === 1
		) {
			const block = result.content[0];
			const names = current.join(", ");
			if (block.type === "text" && block.text === `Tool calls: ${calls}${names ? `; current: ${names}` : ""}`) {
				if (!calls) return new Text("", 0, 0);
				const summary = `${calls} tool ${calls === 1 ? "call" : "calls"}${names ? ` · running ${taskLabel(names)}` : ""}`;
				return new Text(theme.fg("muted", summary), 0, 0);
			}
		}
		return taskText(result, theme, context);
	},
	renderOutput(result, theme, context) {
		if (context.isError || !context.expanded) return taskText(result, theme, context);
		return new Markdown(getTextOutput(result, context.showImages), 0, 0, getMarkdownTheme());
	},
});
