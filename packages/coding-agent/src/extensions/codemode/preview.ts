// Codemode's collapsed view shows what ran, not the script or its successful output.
import { parseStreamingJson } from "@earendil-works/pi-ai";
import {
	type Component,
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { formatToolCallWithArgs, invalidArgText } from "../../core/tools/render-utils.ts";
import { formatBuiltinCallLabel } from "../../core/tools/renderers/call-label.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { CodemodeNestedCall } from "./tool.ts";

const CALL_PREVIEW_COUNT = 8;

/** One visual line per action, with the same ANSI styles and file links as standalone tool calls. */
export class CodemodePreview implements Component {
	private readonly rows: string[];
	private cached?: { width: number; lines: string[] };

	constructor(
		calls: readonly CodemodeNestedCall[],
		summary: readonly string[],
		theme: Theme,
		cwd: string,
		error?: string,
	) {
		const shown = visibleCalls(calls);
		this.rows = [];
		for (const call of shown) {
			const branch = this.rows.length === 0 ? theme.fg("dim", "└ ") : "  ";
			const prefix = call.status === "ok" ? "" : `${statusIcon(call, theme)} `;
			this.rows.push(`${branch}${prefix}${callLabel(call, theme, cwd)}`);
			if (call.error) this.rows.push(theme.fg("error", `    ${oneLine(call.error)}`));
		}
		const hidden = calls.length - shown.length;
		if (hidden) this.rows.push(theme.fg("muted", `  … ${hidden} more ${hidden === 1 ? "call" : "calls"}`));
		if (error) {
			// A script may print a lot before throwing. Prefer the exception over its first print.
			const marker = "Script error:\n";
			const start = error.lastIndexOf(marker);
			const reason = (start < 0 ? error : error.slice(start + marker.length)).trim().split("\n", 1)[0];
			if (reason && !shown.some((call) => call.error === reason)) {
				this.rows.push(theme.fg("error", `  ${oneLine(reason)}`));
			}
		}
		this.rows.push(`${calls.length ? "  " : ""}${summary.join(theme.fg("dim", " · "))}`);
	}

	render(width: number): readonly string[] {
		if (this.cached?.width !== width) {
			this.cached = { width, lines: this.rows.map((row) => truncateToWidth(row, width, "…")) };
		}
		return this.cached.lines;
	}

	invalidate(): void {
		this.cached = undefined;
	}
}

// A late batch of reads must not push a running command, failure or file change out of view.
function visibleCalls(calls: readonly CodemodeNestedCall[]): readonly CodemodeNestedCall[] {
	if (calls.length <= CALL_PREVIEW_COUNT) return calls;
	const selected: number[] = [];
	for (const priority of [0, 1, 2]) {
		for (let i = calls.length - 1; i >= 0 && selected.length < CALL_PREVIEW_COUNT; i--) {
			const call = calls[i];
			const rank = call.status !== "ok" ? 0 : call.name === "edit" || call.name === "write" ? 1 : 2;
			if (rank === priority) selected.push(i);
		}
	}
	return selected.sort((a, b) => a - b).map((index) => calls[index]);
}

export function statusIcon(call: CodemodeNestedCall, theme: Theme): string {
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

function callLabel(call: CodemodeNestedCall, theme: Theme, cwd: string): string {
	const name = oneLine(call.name);
	// Saved args are a bounded JSON preview, often cut inside a command or a write's content.
	// Model calls instead carry a plain provider/model string. Never evaluate script text here.
	if (!call.args.trimStart().startsWith("{")) {
		const title = theme.fg("toolTitle", theme.bold(name));
		return call.args ? `${title} ${theme.fg("muted", oneLine(call.args))}` : title;
	}
	try {
		const args = parseStreamingJson(call.args);
		const fields = Object.entries(args).map(
			([key, value]) => [oneLine(key), typeof value === "string" ? oneLine(value) : value] as const,
		);
		const safeArgs = Object.fromEntries(fields);
		const label = formatBuiltinCallLabel(name, safeArgs, theme, cwd);
		if (label !== undefined) return label;
		return formatToolCallWithArgs(name.replace(/^mcp__(.+?)__(.+)$/, "$1/$2"), safeArgs, theme, false);
	} catch {
		// Invalid file URLs or malformed saved arguments must not hide the other actions.
		return `${theme.fg("toolTitle", theme.bold(name))} ${invalidArgText(theme)}`;
	}
}

function oneLine(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}
