/** Show Codemode's actions in the transcript and defer script highlighting and output layout to expansion. */
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { TSchema } from "typebox";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { getTextOutput, replaceTabs, startToolTimer, str, toolTimerText } from "../../core/tools/render-utils.ts";
import { CodeHighlighter, type Theme } from "../../modes/interactive/theme/theme.ts";
import { CodemodePreview, statusIcon } from "./preview.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "./tool.ts";

const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

interface CodemodeRenderState {
	scriptHighlighter?: CodeHighlighter;
	scriptInCall?: boolean;
}

export const codemodeRenderers: Pick<
	ToolDefinition<TSchema, CodemodeToolDetails | undefined>,
	"renderCall" | "renderResult"
> = {
	renderCall(args, theme, context) {
		startToolTimer(context);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const code = str((args as { code?: unknown } | undefined)?.code);
		const title = theme.fg("toolTitle", theme.bold("codemode"));
		const state = context.state as CodemodeRenderState;
		state.scriptInCall = context.expanded;
		if (code === null) {
			component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
			return component;
		}
		component.addChild(new Text(title, 0, 0));
		if (context.expanded && code) component.addChild(renderScript(code, state));
		return component;
	},
	renderResult(result, options, theme, context) {
		const timer = toolTimerText(context, options.isPartial);
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const calls = result.details?.calls ?? [];
		// Rejected input and interrupted calls do not have a script header.
		const first = result.content[0];
		const content =
			first?.type === "text" && SCRIPT_HEADER.test(first.text) ? result.content.slice(1) : result.content;
		if (!options.expanded) {
			// Most local batches take less than a tenth of a second; avoid a screen of 'Took 0.0s'.
			const duration = context.durationMs;
			const elapsed = duration !== undefined && duration < 1000 ? `Took ${Math.round(duration)}ms` : timer;
			const summary = actionSummary(calls, elapsed, theme);
			const expand = context.keyText("app.tools.expand");
			if (expand) summary.push(theme.fg("dim", `${expand} to expand`));
			const error = context.isError ? getTextOutput({ content }, context.showImages) : undefined;
			component.addChild(new CodemodePreview(calls, summary, theme, context.cwd, error));
			const images = content.filter((item) => item.type === "image");
			if (images.length) {
				const fallback = getTextOutput({ content: images }, context.showImages);
				if (fallback) component.addChild(new Text(theme.fg("toolOutput", fallback), 0, 0));
			}
			const path = result.details?.fullOutputPath;
			if (path) component.addChild(new Text(theme.fg("muted", `  Full output: ${path}`), 0, 0));
			return component;
		}

		// HTML exports render the call only once, collapsed, and expand just the result slot.
		const state = context.state as CodemodeRenderState;
		const code = str((context.args as { code?: unknown } | undefined)?.code);
		if (!state.scriptInCall && code) component.addChild(renderScript(code, state));
		if (calls.length) {
			const lines = calls.map((call) => formatCall(call, theme));
			const priced = calls.filter((call) => call.cost);
			if (priced.length > 1) {
				const total = priced.reduce((sum, call) => sum + (call.cost ?? 0), 0);
				lines.push(theme.fg("muted", `Model calls: ${formatCost(total)}`));
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(lines.join("\n"), 0, 0));
		}

		const output = options.isPartial ? "" : getTextOutput({ content }, context.showImages).trim();
		if (output) {
			const color = context.isError ? "error" : "toolOutput";
			const styled = replaceTabs(output)
				.split("\n")
				.map((line) => theme.fg(color, line))
				.join("\n");
			component.addChild(new Spacer(1));
			component.addChild(new Text(styled, 0, 0));
		}
		if (timer) {
			component.addChild(new Spacer(1));
			component.addChild(new Text(theme.fg("muted", timer), 0, 0));
		}
		return component;
	},
};

function renderScript(code: string, state: CodemodeRenderState): Text {
	state.scriptHighlighter ??= new CodeHighlighter();
	const highlighted = state.scriptHighlighter.highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript");
	return new Text(highlighted.join("\n"), 0, 0);
}

function actionSummary(calls: readonly CodemodeNestedCall[], timer: string | undefined, theme: Theme): string[] {
	let running = 0;
	let failed = 0;
	let cancelled = 0;
	let cost = 0;
	for (const call of calls) {
		if (call.status === "running") running++;
		else if (call.status === "error") failed++;
		else if (call.status === "cancelled") cancelled++;
		cost += call.cost ?? 0;
	}
	const count = calls.length;
	const parts = [theme.fg("muted", count ? `${count} ${count === 1 ? "call" : "calls"}` : "JavaScript")];
	if (failed) parts.push(theme.fg("error", `${failed} failed`));
	if (cancelled) parts.push(theme.fg("muted", `${cancelled} cancelled`));
	if (running) parts.push(theme.fg("warning", `${running} running`));
	if (timer) parts.push(theme.fg("muted", timer));
	if (cost) parts.push(theme.fg("dim", formatCost(cost)));
	return parts;
}

/** Cents for larger amounts, two significant digits for the fractions of a cent classifier calls cost. */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

function formatCall(call: CodemodeNestedCall, theme: Theme): string {
	let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", call.name)}`;
	if (call.args) line += ` ${theme.fg("muted", call.args)}`;
	const ms = call.durationMs;
	if (ms !== undefined) {
		const duration = ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
		line += ` ${theme.fg("dim", duration)}`;
	}
	if (call.cost) line += ` ${theme.fg("dim", formatCost(call.cost))}`;
	if (call.error) line += `\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
	return line;
}
