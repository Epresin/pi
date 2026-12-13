/**
 * Codex-style consecutive read-only exploration grouping (`• Exploring` / `• Explored`).
 *
 * Merges consecutive read-only exploration tool calls (`read`, `grep`, `find`, `ls`, and safe
 * read-only shell commands like `rg`, `ls`, `head`, `tail`, `cat`, `sed -n`, `find`) into a
 * single compact block while keeping edits, writes, and side-effecting commands separate.
 *
 * - Single call in group: delegates transparently to the underlying `ToolExecutionComponent`
 *   so 1 read stays 1 compact line (`• Read foo.ts`).
 * - 2+ calls in group (collapsed): renders `• Exploring` / `• Explored` followed by indented
 *   action lines, merging consecutive successful reads into one deduplicated comma-separated row.
 * - Expanded (`Ctrl+O` or click): renders every underlying `ToolExecutionComponent` expanded.
 */

import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { type Component, Text, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import type { ExploringChange, ToolExecutionComponent } from "./tool-execution.ts";

export type ExploringAction =
	| { kind: "read"; target: string }
	| { kind: "search"; query?: string; path?: string; raw?: string }
	| { kind: "list"; target: string };

const BLINK_INTERVAL_MS = 500;
const HOME = homedir();

function formatShortPath(rawPath: string | undefined, cwd: string): string {
	const trimmed = rawPath?.trim();
	if (!trimmed) return ".";
	const abs = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
	const rel = relative(cwd, abs);
	if (rel === "") return ".";
	if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
	if (HOME && (abs === HOME || abs.startsWith(`${HOME}/`))) {
		return `~${abs.slice(HOME.length)}`;
	}
	return trimmed;
}

function tokenizeSimpleShell(cmd: string): string[] | undefined {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < cmd.length; i++) {
		const ch = cmd[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") escaped = true;
			else if (ch === '"') quote = null;
			else current += ch;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		// Reject redirections, command chaining, subshells, or backgrounding.
		if (ch === ";" || ch === "&" || ch === ">" || ch === "<" || ch === "`") {
			return undefined;
		}
		if (ch === "$" && cmd[i + 1] === "(") {
			return undefined;
		}
		if (ch === "|") {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			tokens.push("|");
			continue;
		}
		current += ch;
	}
	if (quote !== null) return undefined;
	if (current.length > 0) tokens.push(current);
	return tokens;
}

const SAFE_PIPE_TAIL_COMMANDS = new Set(["head", "tail", "wc", "sort", "uniq", "cut", "tr", "nl", "cat"]);

function classifyReadOnlyShellCommand(rawCommand: string, cwd: string): ExploringAction | undefined {
	const trimmed = rawCommand.trim();
	if (!trimmed || trimmed.includes("\n")) return undefined;

	const tokens = tokenizeSimpleShell(trimmed);
	if (!tokens || tokens.length === 0) return undefined;

	// Split pipeline segments; only allow safe read-only filter tails after the primary command.
	const segments: string[][] = [];
	let current: string[] = [];
	for (const tok of tokens) {
		if (tok === "|") {
			if (current.length === 0) return undefined;
			segments.push(current);
			current = [];
		} else {
			current.push(tok);
		}
	}
	if (current.length === 0) return undefined;
	segments.push(current);

	for (let i = 1; i < segments.length; i++) {
		const pipeCmd = segments[i]![0];
		if (!pipeCmd || !SAFE_PIPE_TAIL_COMMANDS.has(pipeCmd)) {
			return undefined;
		}
	}

	const primary = segments[0]!;
	const bin = primary[0]!;
	const rest = primary.slice(1);

	// 1. rg / grep
	if (bin === "rg" || bin === "grep" || bin === "egrep" || bin === "fgrep") {
		const valueFlags = new Set([
			"-g",
			"--glob",
			"-t",
			"--type",
			"-T",
			"--type-not",
			"-A",
			"-B",
			"-C",
			"-m",
			"--max-count",
			"-f",
			"--file",
		]);
		let pattern: string | undefined;
		const paths: string[] = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (arg === "-e" || arg === "--regexp") {
				if (!pattern && rest[i + 1]) pattern = rest[++i];
				else i++;
				continue;
			}
			if (valueFlags.has(arg)) {
				i++;
				continue;
			}
			if (arg.startsWith("-")) continue;
			if (!pattern) pattern = arg;
			else paths.push(formatShortPath(arg, cwd));
		}
		if (!pattern && paths.length === 0) return undefined;
		return {
			kind: "search",
			query: pattern,
			path: paths.length > 0 ? paths.join(", ") : undefined,
			raw: trimmed,
		};
	}

	// 2. fd / find (reject mutating flags like -exec / -delete)
	if (bin === "fd" || bin === "find") {
		if (
			rest.some(
				(a) => a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok" || a === "-x" || a === "-X",
			)
		) {
			return undefined;
		}
		let query: string | undefined;
		let path: string | undefined;
		if (bin === "find") {
			const first = rest[0];
			if (first && !first.startsWith("-")) path = formatShortPath(first, cwd);
			const nameIdx = rest.findIndex((a) => a === "-name" || a === "-iname" || a === "-path");
			if (nameIdx !== -1 && rest[nameIdx + 1]) query = rest[nameIdx + 1];
		} else {
			const positionals = rest.filter((a) => !a.startsWith("-"));
			query = positionals[0];
			if (positionals[1]) path = formatShortPath(positionals[1], cwd);
		}
		return { kind: "search", query, path, raw: trimmed };
	}

	// 3. ls / tree
	if (bin === "ls" || bin === "tree") {
		const paths = rest.filter((a) => !a.startsWith("-")).map((p) => formatShortPath(p, cwd));
		return { kind: "list", target: paths.length > 0 ? paths.join(", ") : "." };
	}

	// 4. cat / head / tail / nl / bat / sed -n
	if (bin === "cat" || bin === "head" || bin === "tail" || bin === "nl" || bin === "bat") {
		const valueFlags = new Set(["-n", "-c", "-s", "-b"]);
		const files: string[] = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (valueFlags.has(arg)) {
				i++;
				continue;
			}
			if (arg.startsWith("-")) continue;
			files.push(formatShortPath(arg, cwd));
		}
		if (files.length === 0) return undefined;
		return { kind: "read", target: files.join(", ") };
	}

	if (bin === "sed") {
		// Only treat read-only `sed -n '<range>p' <file>` (never `-i` in-place edits).
		if (rest.some((a) => a === "-i" || a.startsWith("-i"))) return undefined;
		if (!rest.includes("-n")) return undefined;
		const positionals = rest.filter((a) => !a.startsWith("-"));
		const file = positionals.at(-1);
		if (!file || positionals.length < 2) return undefined;
		return { kind: "read", target: formatShortPath(file, cwd) };
	}

	return undefined;
}

export function classifyExploringTool(
	toolName: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
): ExploringAction | undefined {
	const asStr = (v: unknown) => (typeof v === "string" ? v : undefined);
	switch (toolName) {
		case "read": {
			const p = asStr(args?.file_path) ?? asStr(args?.path);
			if (!p?.trim()) return undefined;
			return { kind: "read", target: formatShortPath(p, cwd) };
		}
		case "grep": {
			const pattern = asStr(args?.pattern);
			const path = asStr(args?.path);
			return {
				kind: "search",
				query: pattern,
				path: path ? formatShortPath(path, cwd) : ".",
			};
		}
		case "find": {
			const pattern = asStr(args?.pattern);
			const path = asStr(args?.path);
			return {
				kind: "search",
				query: pattern,
				path: path ? formatShortPath(path, cwd) : undefined,
			};
		}
		case "ls": {
			const path = asStr(args?.path);
			return { kind: "list", target: formatShortPath(path ?? ".", cwd) };
		}
		case "bash":
		case "powershell": {
			const cmd = asStr(args?.command);
			return cmd ? classifyReadOnlyShellCommand(cmd, cwd) : undefined;
		}
		default:
			return undefined;
	}
}

export class ExploringGroupComponent implements Component {
	private readonly items: ToolExecutionComponent[] = [];
	private readonly ui: TUI;
	private expanded = false;
	private outputPad: number;
	private leadingSpacer: boolean;
	private blinkOn = true;
	private blinkTimer?: ReturnType<typeof setInterval>;
	private lastRenderedHeight = 0;
	private pendingItems = 0;
	private cachedCollapsed?: { width: number; lines: readonly string[] };

	constructor(
		firstItem: ToolExecutionComponent,
		ui: TUI,
		options: { outputPad?: number; leadingSpacer?: boolean } = {},
	) {
		this.ui = ui;
		this.outputPad = options.outputPad ?? 1;
		this.leadingSpacer = options.leadingSpacer ?? true;
		firstItem.setLeadingSpacer(this.leadingSpacer);
		this.trackItem(firstItem);
	}

	get size(): number {
		return this.items.length;
	}

	addItem(item: ToolExecutionComponent): void {
		item.setLeadingSpacer(false);
		item.setExpanded(this.expanded);
		this.trackItem(item);
		this.syncBlinkTimer();
	}

	private trackItem(item: ToolExecutionComponent): void {
		item.setExploringChangeListener(this.onItemChange);
		this.items.push(item);
		if (item.exploringPending) this.pendingItems++;
		this.cachedCollapsed = undefined;
	}

	private readonly onItemChange = (change: ExploringChange): void => {
		this.cachedCollapsed = undefined;
		if (change === "content") return;
		this.pendingItems += change === "pending" ? 1 : -1;
		// The transcript can stop drawing this group before the result arrives.
		this.syncBlinkTimer();
	};

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.cachedCollapsed = undefined;
		this.syncBlinkTimer();
		for (const item of this.items) {
			item.setExpanded(expanded);
		}
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad !== outputPad) this.cachedCollapsed = undefined;
		this.outputPad = outputPad;
		for (const item of this.items) {
			item.setOutputPad(outputPad);
		}
	}

	setShowImages(show: boolean): void {
		for (const item of this.items) {
			item.setShowImages(show);
		}
	}

	setImageWidthCells(width: number): void {
		for (const item of this.items) {
			item.setImageWidthCells(width);
		}
	}

	invalidate(): void {
		this.cachedCollapsed = undefined;
		for (const item of this.items) {
			item.invalidate();
		}
	}

	dispose(): void {
		this.stopBlinkTimer();
		this.cachedCollapsed = undefined;
		for (const item of this.items) {
			item.setExploringChangeListener(undefined);
			item.dispose();
		}
	}

	private syncBlinkTimer(): void {
		if (this.items.length < 2 || this.expanded || this.pendingItems === 0) {
			this.stopBlinkTimer();
		} else if (!this.blinkTimer) {
			this.blinkTimer = setInterval(() => {
				this.blinkOn = !this.blinkOn;
				this.ui.requestRender();
			}, BLINK_INTERVAL_MS);
			this.blinkTimer.unref?.();
		}
	}

	private stopBlinkTimer(): void {
		if (!this.blinkTimer) return;
		clearInterval(this.blinkTimer);
		this.blinkTimer = undefined;
		this.blinkOn = true;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.items.length === 1) {
			return this.items[0]!.handleMouse(event);
		}
		if (this.expanded) {
			let offsetY = 0;
			for (const item of this.items) {
				const h = item.render(event.width).length;
				if (event.y >= offsetY && event.y < offsetY + h) {
					return item.handleMouse({ ...event, y: event.y - offsetY, height: h });
				}
				offsetY += h;
			}
			return undefined;
		}
		const offsetY = this.leadingSpacer ? 1 : 0;
		if (
			event.type === "click" &&
			event.button === "left" &&
			event.y >= offsetY &&
			event.y < this.lastRenderedHeight
		) {
			this.setExpanded(true);
			this.ui.requestRender();
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): readonly string[] {
		// Single item stays transparent: renders as 1 compact line (`• Read foo.ts`).
		if (this.items.length === 1) {
			const lines = this.items[0]!.render(width);
			this.lastRenderedHeight = lines.length;
			return lines;
		}

		// Expanded: show every underlying tool component expanded.
		if (this.expanded) {
			const lines: string[] = [];
			for (const item of this.items) {
				for (const line of item.render(width)) {
					lines.push(line);
				}
			}
			this.lastRenderedHeight = lines.length;
			return lines;
		}

		// Completed groups outlive the running tools. Reuse their laid-out rows without walking the tools.
		if (this.cachedCollapsed?.width === width) return this.cachedCollapsed.lines;

		// Collapsed group (2+ items): `• Exploring` / `• Explored` + indented action rows.
		const snapshots = this.items.map((item) => item.getExploringSnapshot());
		const anyPending = this.pendingItems > 0;
		const anyError = !anyPending && snapshots.some((s) => s.isError);

		const bullet = anyPending
			? this.blinkOn
				? theme.fg("toolTitle", "•")
				: theme.fg("muted", "◦")
			: anyError
				? theme.fg("error", theme.bold("•"))
				: theme.fg("success", theme.bold("•"));
		const title = anyPending ? "Exploring" : "Explored";
		const headerLine = `${bullet} ${theme.fg("toolTitle", theme.bold(title))}`;

		const detailRows: string[] = [];
		let idx = 0;
		while (idx < snapshots.length) {
			const snap = snapshots[idx]!;
			const action = classifyExploringTool(snap.toolName, snap.args, snap.cwd);

			// Merge consecutive non-error reads into one deduplicated line (`Read a.ts, b.ts`).
			if (action?.kind === "read" && !snap.isError && !snap.receiptText) {
				const targets: string[] = [];
				const seen = new Set<string>();
				while (idx < snapshots.length) {
					const cur = snapshots[idx]!;
					const curAction = classifyExploringTool(cur.toolName, cur.args, cur.cwd);
					if (curAction?.kind !== "read" || cur.isError || cur.receiptText) break;
					for (const part of curAction.target
						.split(",")
						.map((p) => p.trim())
						.filter(Boolean)) {
						if (!seen.has(part)) {
							seen.add(part);
							targets.push(part);
						}
					}
					idx++;
				}
				const joined = targets.map((t) => theme.fg("text", t)).join(theme.fg("dim", ", "));
				detailRows.push(`${theme.fg("muted", "Read")} ${joined}`);
				continue;
			}

			idx++;
			let rowText: string;
			if (!action) {
				rowText = `${theme.fg("muted", "Run")} ${theme.fg("text", snap.toolName)}`;
			} else if (action.kind === "read") {
				rowText = `${theme.fg("muted", "Read")} ${theme.fg("text", action.target)}`;
			} else if (action.kind === "list") {
				rowText = `${theme.fg("muted", "List")} ${theme.fg("text", action.target)}`;
			} else {
				const q = action.query ? theme.fg("accent", action.query) : theme.fg("text", action.raw ?? "...");
				const p = action.path ? `${theme.fg("dim", " in ")}${theme.fg("text", action.path)}` : "";
				rowText = `${theme.fg("muted", "Search")} ${q}${p}`;
			}

			if (snap.receiptText) {
				rowText += ` ${theme.fg("toolOutput", `— ${snap.receiptText}`)}`;
			} else if (!snap.isPartial && snap.isError) {
				const firstErr = (snap.errorText || "failed").split(/\r?\n/)[0] ?? "failed";
				rowText += ` ${theme.fg("error", `— ${firstErr}`)}`;
			}
			detailRows.push(rowText);
		}

		const blockLines: string[] = [headerLine];
		for (let i = 0; i < detailRows.length; i++) {
			const prefix = i === 0 ? theme.fg("dim", "  └ ") : "    ";
			blockLines.push(`${prefix}${detailRows[i]}`);
		}

		const textComp = new Text(blockLines.join("\n"), this.outputPad, 0);
		const rendered = textComp.render(width);
		const out: string[] = [];
		if (this.leadingSpacer) {
			out.push("");
		}
		for (const line of rendered) {
			out.push(line);
		}
		this.lastRenderedHeight = out.length;
		if (!anyPending) this.cachedCollapsed = { width, lines: out };
		return out;
	}
}
