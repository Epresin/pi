// Compact Codemode actions shared by ordinary results and late task deliveries.
import { parseStreamingJson } from "@earendil-works/pi-ai";
import { type Container, TruncatedText } from "@earendil-works/pi-tui";
import { webActionSummary } from "../../bundled/codex-web/renderer.ts";
import type { TaskBodyContext } from "../../core/tasks/renderer.ts";
import { displayPath, fields, formatReadLineRange, oneLine } from "../../core/tools/render-utils.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { CodemodeNestedCall } from "./tool.ts";

const PREVIEW_CALLS = 3;
export type Call = Omit<CodemodeNestedCall, "id">;

export function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

export function previewCalls(view: Container, calls: readonly Call[], theme: Theme, context: TaskBodyContext): void {
	const shown = visibleCalls(calls);
	for (const [index, call] of shown.entries()) {
		const branch = index === 0 ? theme.fg("dim", "└ ") : "  ";
		const marker =
			call.status === "error"
				? theme.fg("error", "✗ ")
				: call.status === "running"
					? theme.fg("warning", "… ")
					: call.status === "cancelled"
						? theme.fg("muted", "⊘ ")
						: "";
		view.addChild(new TruncatedText(branch + marker + nestedTitle(call, context.cwd, theme)));
		if (call.error) view.addChild(new TruncatedText(theme.fg("error", `    ${oneLine(call.error)}`)));
	}
	const summary = [theme.fg("muted", `${calls.length} ${calls.length === 1 ? "call" : "calls"}`)];
	for (const [status, label, color] of [
		["error", "failed", "error"],
		["cancelled", "cancelled", "muted"],
		["running", "running", "warning"],
	] as const) {
		const count = calls.filter((call) => call.status === status).length;
		if (count) summary.push(theme.fg(color, `${count} ${label}`));
	}
	if (context.timerText) summary.push(theme.fg("muted", context.timerText));
	const cost = calls.reduce((total, call) => total + (call.cost ?? 0), 0);
	if (cost) summary.push(theme.fg("dim", formatCost(cost)));
	if (calls.length > shown.length) summary.push(theme.fg("dim", `${calls.length - shown.length} hidden`));
	view.addChild(new TruncatedText(`  ${summary.join(theme.fg("dim", " · "))}`));
}

// Replayed calls can be incomplete or come from a different implementation of this tool.
export function isCall(value: unknown): value is Call {
	const call = fields(value);
	return (
		typeof call.name === "string" &&
		typeof call.args === "string" &&
		(call.status === "running" || call.status === "ok" || call.status === "error" || call.status === "cancelled") &&
		(call.error === undefined || typeof call.error === "string") &&
		(call.durationMs === undefined || typeof call.durationMs === "number") &&
		(call.cost === undefined || typeof call.cost === "number")
	);
}

// A later batch of reads must not push failures, active calls or writes off the screen.
function visibleCalls(calls: readonly Call[]): readonly Call[] {
	if (calls.length <= PREVIEW_CALLS) return calls;
	const indices: number[] = [];
	for (const priority of [0, 1, 2, 3]) {
		for (let i = calls.length - 1; i >= 0 && indices.length < PREVIEW_CALLS; i--) {
			const call = calls[i];
			const rank =
				call.status === "error"
					? 0
					: call.status !== "ok"
						? 1
						: call.name === "edit" || call.name === "write"
							? 2
							: 3;
			if (rank === priority) indices.push(i);
		}
	}
	return indices.sort((a, b) => a - b).map((i) => calls[i]);
}

function nestedTitle(call: Call, cwd: string | undefined, theme: Theme): string {
	// The nested-call log caps argument strings. A truncated write still has a complete path.
	const args = call.args.startsWith("{") ? parseStreamingJson<unknown>(call.args) : undefined;
	return callTitle(call.name, fields(args), cwd, theme, call.args);
}

function callTitle(
	name: string,
	args: Record<string, unknown>,
	cwd: string | undefined,
	theme: Theme,
	fallback = "",
): string {
	if (name === "bash" && typeof args.command === "string") {
		return theme.fg("toolTitle", theme.bold(`$ ${oneLine(args.command)}`));
	}
	const title = theme.fg("toolTitle", theme.bold(oneLine(name).replace(/^mcp__(.+?)__(.+)$/, "$1/$2")));
	if (name === "web_run") {
		const action = webActionSummary(args);
		if (action) return `${title} ${theme.fg("accent", action)}`;
	}
	const path = args.path ?? args.file_path;
	if ((name === "read" || name === "edit" || name === "write") && typeof path === "string") {
		const range = name === "read" ? formatReadLineRange(args.offset, args.limit) : "";
		return `${title} ${theme.fg("accent", displayPath(path, cwd))}${theme.fg("warning", range)}`;
	}
	return fallback ? `${title} ${theme.fg("muted", oneLine(fallback))}` : title;
}
