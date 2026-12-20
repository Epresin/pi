// Compose the same tool output with a live call, a frozen progress sample or a late notification.
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type Component,
	Container,
	replaceControlCharacters,
	stripTerminalSequences,
	Text,
} from "@earendil-works/pi-tui";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { ToolRenderers } from "../extensions/types.ts";
import { getTextOutput, toolTimerText } from "../tools/render-utils.ts";
import { taskReceipt } from "./transcript.ts";

type NoticeRenderer = NonNullable<ToolRenderers["renderTaskNotice"]>;
type DeliveryContext = Parameters<NoticeRenderer>[3];
type BodyRenderer = (
	output: AgentToolResult<unknown>,
	theme: Theme,
	context: DeliveryContext & { isPartial: boolean; lastComponent?: Component; timerText?: string },
) => Component;

/** Keep live state and timers on the original row. A receipt settles that row, not the work. */
export function withTaskRenderers({
	renderCall,
	renderOutput,
	renderProgress,
}: {
	renderCall: NonNullable<ToolRenderers["renderCall"]>;
	renderOutput: BodyRenderer;
	renderProgress?: BodyRenderer;
}): Pick<ToolRenderers, "renderCall" | "renderResult" | "renderTaskNotice"> {
	const renderTaskNotice: NoticeRenderer = (kind, output, theme, context) => {
		const render = kind === "progress" ? renderProgress : renderOutput;
		if (!render) return taskText(output, theme, context, "end");
		return render(output, theme, { ...context, isPartial: false });
	};
	return {
		renderCall,
		renderTaskNotice,
		renderResult(result, options, theme, context) {
			// A streaming Bash or Codemode row must retire its interval even if we omit the final "Took" line.
			const timerText = toolTimerText(context, options.isPartial);
			const receipt = !options.isPartial && !context.isError && taskReceipt(result.details, result.content[0]);
			if (!receipt) {
				return renderOutput(result, theme, {
					...deliveryContext(context),
					...options,
					lastComponent: context.lastComponent,
					timerText,
				});
			}
			const view = new Container();
			view.addChild(new Text(theme.fg("warning", `background · ${taskLabel(receipt.taskId)}`), 0, 0));
			const progress = { content: result.content.slice(1), details: receipt.progress };
			if (progress.content.length)
				view.addChild(renderDelivery(renderTaskNotice, "progress", progress, theme, context));
			return view;
		},
	};
}

/** Don't forward the wait row's arguments, last component or renderer state to individual task bodies. */
function deliveryContext(context: DeliveryContext): DeliveryContext {
	const { expanded, showImages, isError, unframed, keyHint, keyText } = context;
	return { expanded, showImages, isError, unframed, keyHint, keyText };
}

/** Keep a saved session readable if a tool was disabled, replaced or cannot draw an older snapshot. */
export function renderDelivery(
	render: NoticeRenderer | undefined,
	kind: "progress" | "result",
	output: AgentToolResult<unknown>,
	theme: Theme,
	context: DeliveryContext,
): Component {
	if (render) {
		try {
			return render(kind, output, theme, deliveryContext(context));
		} catch {
			// Fall through without dropping the other sections in a multi-task wait.
		}
	}
	return taskText(output, theme, context, kind === "progress" ? "end" : "start");
}

export function taskLabel(value: string): string {
	return replaceControlCharacters(stripTerminalSequences(value));
}

/** Progress keeps the tail; answers and errors keep the beginning. Images belong to the native tool shell. */
export function taskText(
	output: AgentToolResult<unknown>,
	theme: Theme,
	context: DeliveryContext,
	keep: "start" | "end" = "start",
): Component {
	const color = context.isError ? "error" : "toolOutput";
	const body = getTextOutput(output, context.showImages).trimEnd();
	if (!body) return new Text("", 0, 0);
	const text = body
		.split("\n")
		.map((line) => theme.fg(color, line))
		.join("\n");
	if (context.expanded) return new Text(text, 0, 0);
	return new VisualLinePreview({
		text,
		maxVisualLines: keep === "start" ? 8 : 5,
		keep,
		formatHint: (n) =>
			theme.fg("muted", `… ${n} ${keep === "start" ? "more" : "earlier"} lines, `) +
			context.keyHint("app.tools.expand", "to expand"),
	});
}
