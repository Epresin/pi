// Compact Codemode and background rows. The original component remains available on expansion.
import { parseStreamingJson } from "@earendil-works/pi-ai";
import { type Component, Container, Text, TruncatedText } from "@earendil-works/pi-tui";
import type { KeybindingHints, ToolLayoutItem } from "../../core/extensions/types.ts";
import { formatReadLineRange, formatToolDuration } from "../../core/tools/render-utils.ts";
import type { CodemodeNestedCall } from "../../extensions/codemode/tool.ts";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { displayPath, fields, oneLine } from "./exploration.ts";

const PREVIEW_CALLS = 8;
type Call = Pick<CodemodeNestedCall, "name" | "args" | "status" | "error" | "cost">;

/** A receipt ends the foreground wait, not the task. Its first line must survive long progress previews. */
export function receiptId(item: ToolLayoutItem): string | undefined {
	const details = fields(item.result?.details);
	return !item.isPartial && !item.result?.isError && details.status === "running" && typeof details.taskId === "string"
		? details.taskId
		: undefined;
}

export function receiptPreview(item: ToolLayoutItem, id: string, theme: Theme, hints: KeybindingHints): Component {
	const view = new Container();
	const title = callTitle(item.toolName, fields(item.args), item.cwd, theme);
	view.addChild(new Text(`${title}  ${theme.fg("warning", `background · ${oneLine(id)}`)}`, 0, 0));
	const progress = item.result?.content.map((block) => block.text).join("\n") ?? "";
	const firstBreak = progress.indexOf("\n");
	const text = progress.startsWith(`Task ${id} (`) ? (firstBreak < 0 ? "" : progress.slice(firstBreak + 1)) : progress;
	if (text.trim()) {
		view.addChild(
			new VisualLinePreview({
				text: text
					.split("\n")
					.map((line) => theme.fg("toolOutput", oneLine(line)))
					.join("\n"),
				maxVisualLines: 5,
				keep: "end",
				formatHint: (hidden) =>
					theme.fg("muted", `… ${hidden} earlier lines, `) + hints.keyHint("app.tools.expand", "to expand"),
			}),
		);
	}
	return view;
}

export function scriptPreview(item: ToolLayoutItem, theme: Theme, hints: KeybindingHints): Component {
	const details = fields(item.result?.details);
	const calls = details.calls;
	const title = theme.fg("toolTitle", theme.bold("codemode"));
	if (!item.result) return new Text(title, 0, 0);
	// A resumed session or another extension can supply a different result format.
	if (!Array.isArray(calls) || !calls.every(isCall)) return item.component;
	const view = new Container();
	view.addChild(new Text(title, 0, 0));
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
		view.addChild(new TruncatedText(branch + marker + nestedTitle(call, item.cwd, theme)));
		if (call.error) view.addChild(new TruncatedText(theme.fg("error", `    ${oneLine(call.error)}`)));
	}
	if (calls.length > shown.length) {
		view.addChild(new Text(theme.fg("dim", `  … ${calls.length - shown.length} more`), 0, 0));
	}
	if (item.result.isError) {
		const text = item.result.content.map((block) => block.text).join("\n");
		const reason = (text.split("Script error:\n").at(-1) ?? "").trim().split("\n", 1)[0];
		if (!reason) return item.component;
		if (!shown.some((call) => call.error === reason)) {
			view.addChild(new TruncatedText(theme.fg("error", `  ${oneLine(reason)}`)));
		}
	}
	const summary = [
		theme.fg("muted", calls.length ? `${calls.length} ${calls.length === 1 ? "call" : "calls"}` : "JavaScript"),
	];
	for (const [status, label, color] of [
		["error", "failed", "error"],
		["cancelled", "cancelled", "muted"],
		["running", "running", "warning"],
	] as const) {
		const count = calls.filter((call) => call.status === status).length;
		if (count) summary.push(theme.fg(color, `${count} ${label}`));
	}
	const duration = item.result.durationMs;
	if (duration !== undefined) {
		summary.push(
			theme.fg("muted", `Took ${duration < 1000 ? `${Math.round(duration)}ms` : formatToolDuration(duration)}`),
		);
	}
	const cost = calls.reduce((total, call) => total + (call.cost ?? 0), 0);
	if (cost) summary.push(theme.fg("dim", `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`));
	if (hints.keyText("app.tools.expand")) summary.push(hints.keyHint("app.tools.expand", "to expand"));
	view.addChild(new Text((calls.length ? "  " : "") + summary.join(theme.fg("dim", " · ")), 0, 0));
	if (typeof details.fullOutputPath === "string") {
		view.addChild(new Text(theme.fg("muted", `  Full output: ${oneLine(details.fullOutputPath)}`), 0, 0));
	}
	return view;
}

function isCall(value: unknown): value is Call {
	const call = fields(value);
	return (
		typeof call.name === "string" &&
		typeof call.args === "string" &&
		(call.status === "running" || call.status === "ok" || call.status === "error" || call.status === "cancelled") &&
		(call.error === undefined || typeof call.error === "string") &&
		(call.cost === undefined || typeof call.cost === "number")
	);
}

// A later batch of reads must not push failures, active calls or writes off the screen.
function visibleCalls(calls: readonly Call[]): readonly Call[] {
	if (calls.length <= PREVIEW_CALLS) return calls;
	const indices: number[] = [];
	for (const priority of [0, 1, 2]) {
		for (let i = calls.length - 1; i >= 0 && indices.length < PREVIEW_CALLS; i--) {
			const call = calls[i];
			const rank = call.status !== "ok" ? 0 : call.name === "edit" || call.name === "write" ? 1 : 2;
			if (rank === priority) indices.push(i);
		}
	}
	return indices.sort((a, b) => a - b).map((i) => calls[i]);
}

function nestedTitle(call: Call, cwd: string, theme: Theme): string {
	// The nested-call log caps argument strings. A truncated write still has a complete path.
	const args = call.args.startsWith("{") ? parseStreamingJson<unknown>(call.args) : undefined;
	return callTitle(call.name, fields(args), cwd, theme, call.args);
}

function callTitle(name: string, args: Record<string, unknown>, cwd: string, theme: Theme, fallback = ""): string {
	if (name === "bash" && typeof args.command === "string") {
		return theme.fg("toolTitle", theme.bold(`$ ${oneLine(args.command)}`));
	}
	const title = theme.fg("toolTitle", theme.bold(oneLine(name).replace(/^mcp__(.+?)__(.+)$/, "$1/$2")));
	const path = args.path ?? args.file_path;
	if ((name === "read" || name === "edit" || name === "write") && typeof path === "string") {
		const range = name === "read" ? formatReadLineRange(args.offset, args.limit) : "";
		return `${title} ${theme.fg("accent", displayPath(path, cwd))}${theme.fg("warning", range)}`;
	}
	return fallback ? `${title} ${theme.fg("muted", oneLine(fallback))}` : title;
}
