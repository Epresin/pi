/**
 * Presentation for the codemode tool.
 *
 * The script belongs to the original call. Results and notifications can render their own
 * nested actions and output without access to the script or its live timer.
 */

import { Container, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
import { withTaskRenderers } from "../../core/tasks/renderer.ts";
import {
	fields,
	getTextOutput,
	oneLine,
	renderToolPreview,
	replaceTabs,
	startToolTimer,
	str,
} from "../../core/tools/render-utils.ts";
import { CodeHighlighter, type Theme } from "../../modes/interactive/theme/theme.ts";
import { type Call, formatCost, isCall, previewCalls } from "./preview.ts";

const OUTPUT_PREVIEW_LINES = 5;
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds(?:\nOutput:\n)?$/;

/** Renderer state of a codemode row. */
interface CodemodeRenderState {
	// Progress, timer ticks and expanding redraw the call, so the row keeps the script's highlighting.
	scriptHighlighter?: CodeHighlighter;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function statusIcon(call: Call, theme: Theme): string {
	switch (call.status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

function formatCall(call: Call, theme: Theme): string {
	const duration = formatDuration(call.durationMs);
	let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", oneLine(call.name))}`;
	if (call.args) line += ` ${theme.fg("muted", oneLine(call.args))}`;
	if (duration) line += ` ${theme.fg("dim", duration)}`;
	if (call.cost) line += ` ${theme.fg("dim", formatCost(call.cost))}`;
	if (call.error) line += `\n    ${theme.fg("error", call.error.split("\n").map(oneLine).join("\n    "))}`;
	return line;
}

export const codemodeRenderers = withTaskRenderers({
	renderCall(args, theme, context) {
		startToolTimer(context);
		// The code includes the `// @options:` line, so options show as part of the script.
		const code = str((args as { code?: unknown } | undefined)?.code);
		const title = theme.fg("toolTitle", theme.bold("codemode"));
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		if (code === null) {
			component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
			return component;
		}
		const hint =
			!context.expanded && code && context.keyText("app.tools.expand")
				? `  ${context.keyHint("app.tools.expand", "to expand")}`
				: "";
		component.addChild(new TruncatedText(title + hint));
		if (context.expanded && code) {
			const state = context.state as CodemodeRenderState;
			state.scriptHighlighter ??= new CodeHighlighter();
			const highlighted = state.scriptHighlighter
				.highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript")
				.join("\n");
			component.addChild(new Text(highlighted, 0, 0));
		}
		return component;
	},
	renderOutput(result, theme, context) {
		const { expanded, isPartial, durationMs } = context;
		const timerText =
			durationMs !== undefined && durationMs < 1000 ? `Took ${formatDuration(durationMs)}` : context.timerText;
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const details = fields(result.details);
		const calls = Array.isArray(details.calls) && details.calls.every(isCall) ? details.calls : [];
		const actions = !expanded && calls.length > 0;
		if (actions) {
			previewCalls(component, calls, theme, { ...context, timerText });
		} else if (calls.length) {
			const lines = calls.map((call) => formatCall(call, theme));
			const priced = calls.filter((call) => call.cost);
			if (priced.length > 1) {
				const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
				lines.push(theme.fg("muted", `Model calls: ${formatCost(total)}`));
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(lines.join("\n"), 0, 0));
		}

		// Drop the "Script completed\nWall time ...\nOutput:\n" header. Rejected input (invalid options)
		// has no header.
		const [first, ...rest] = result.content;
		const hasHeader = first?.type === "text" && SCRIPT_HEADER.test(first.text);
		const output = isPartial
			? ""
			: getTextOutput({ ...result, content: hasHeader ? rest : result.content }, context.showImages).trim();
		if (output && !expanded && context.isError) {
			// A long print before the exception must not push its cause out of the preview.
			const reason = output.split("Script error:\n").at(-1)?.trim() || output;
			component.addChild(renderToolPreview(theme.fg("error", reason), theme, context, 3));
		} else if (output && (!actions || result.content.some((block) => block.type === "image"))) {
			if (expanded) component.addChild(new Spacer(1));
			const styled = theme.fg(context.isError ? "error" : "toolOutput", replaceTabs(output));
			component.addChild(renderToolPreview(styled, theme, context, OUTPUT_PREVIEW_LINES));
		} else if (output && !details.fullOutputPath && !output.includes("\n")) {
			component.addChild(new TruncatedText(theme.fg("toolOutput", output)));
		}
		if (!expanded && typeof details.fullOutputPath === "string") {
			component.addChild(new Text(theme.fg("muted", `Full output: ${oneLine(details.fullOutputPath)}`), 0, 0));
		}
		if (timerText && !actions) {
			if (expanded) component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", timerText), 0, 0));
		}
		return component;
	},
});
