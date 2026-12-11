/**
 * Built-in Codex-style single-line tool shell renderer for Pi.
 *
 * Replaces Pi's default 3-line padded colored box with a clean borderless `• <Verb> <target>`
 * line: blinking bullet while running, green on success, red + first error line on failure.
 * Expanding (`Ctrl+O` or click) delegates to the tool's native `renderCall` / `renderResult`
 * (preserving colored diffs, syntax highlighting, and full command output).
 */

import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { Box, type Component, Container, Text } from "@earendil-works/pi-tui";
import type { ToolDefinition, ToolRenderers } from "../../../core/extensions/types.ts";
import { highlightCode } from "../theme/theme.ts";

type ToolTheme = Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];
type ToolCtx = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

interface CodexShellState {
	blinkOn?: boolean;
	blinkTimer?: ReturnType<typeof setInterval>;
	__baseCall?: Component;
	__baseResult?: Component;
}

const BLINK_INTERVAL_MS = 500;
const MAX_COMMAND_CHARS = 100;
const HOME = homedir();

const BUILTIN_TOOLS = new Set(["read", "bash", "powershell", "write", "edit", "grep", "find", "ls"]);

export function stopCodexToolBlink(state: unknown): void {
	const s = state as CodexShellState | undefined;
	if (s?.blinkTimer) {
		clearInterval(s.blinkTimer);
		s.blinkTimer = undefined;
	}
}

function getPendingBullet(context: ToolCtx, theme: ToolTheme): string {
	const state = context.state as CodexShellState;
	if (!state.blinkTimer && typeof context.invalidate === "function") {
		state.blinkOn = true;
		const timer = setInterval(() => {
			state.blinkOn = !state.blinkOn;
			context.invalidate();
		}, BLINK_INTERVAL_MS);
		timer.unref?.();
		state.blinkTimer = timer;
	}
	return state.blinkOn !== false ? theme.fg("toolTitle", "•") : theme.fg("muted", "◦");
}

function getFinalBullet(isError: boolean, theme: ToolTheme): string {
	return isError ? theme.fg("error", theme.bold("•")) : theme.fg("success", theme.bold("•"));
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function formatShortPath(rawPath: string | undefined, cwd: string): string {
	const trimmed = rawPath?.trim();
	if (!trimmed) return "...";
	const abs = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
	const rel = relative(cwd, abs);
	if (rel === "") return ".";
	if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
	if (HOME && (abs === HOME || abs.startsWith(`${HOME}/`))) {
		return `~${abs.slice(HOME.length)}`;
	}
	return trimmed;
}

function formatReadRange(offset: unknown, limit: unknown): string {
	const start = asPositiveInt(offset);
	const count = asPositiveInt(limit);
	if (start !== undefined && count !== undefined) return `:${start}-${start + count - 1}`;
	if (start !== undefined) return `:${start}+`;
	if (count !== undefined) return `:1-${count}`;
	return "";
}

function formatCommandSummary(raw: string | undefined): string {
	if (!raw) return "...";
	const collapsed = raw.replace(/\s+/g, " ").trim();
	if (!collapsed) return "...";
	if (collapsed.length <= MAX_COMMAND_CHARS) return collapsed;
	return `${collapsed.slice(0, MAX_COMMAND_CHARS - 1)}…`;
}

function formatHighlightedCommand(raw: string | undefined, theme: ToolTheme): string {
	const summary = formatCommandSummary(raw);
	if (summary === "...") return theme.fg("muted", "...");
	try {
		return highlightCode(summary, "bash")[0] ?? summary;
	} catch {
		return theme.fg("text", summary);
	}
}

function formatMcpOrGenericName(toolName: string): string {
	const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
	return match ? `${match[1]}/${match[2]}` : toolName;
}

function extractResultText(content: Array<{ type: string; text?: string }> | undefined): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text!)
		.join("\n")
		.trim();
}

function formatBuiltinBody(
	toolName: string,
	args: Record<string, unknown> | undefined,
	phase: "pending" | "done" | "error",
	cwd: string,
	theme: ToolTheme,
): string {
	const verbStyle = (label: string) =>
		phase === "error" ? theme.fg("error", theme.bold(label)) : theme.fg("toolTitle", theme.bold(label));
	const pathStyle = (text: string) => theme.fg("text", text);
	const accentStyle = (text: string) => theme.fg("accent", text);

	switch (toolName) {
		case "read": {
			const path = formatShortPath(asString(args?.file_path) ?? asString(args?.path), cwd);
			const range = formatReadRange(args?.offset, args?.limit);
			const verb = phase === "pending" ? "Reading" : "Read";
			return `${verbStyle(verb)} ${pathStyle(path)}${range ? theme.fg("muted", range) : ""}`;
		}
		case "bash":
		case "powershell": {
			const cmd = formatHighlightedCommand(asString(args?.command), theme);
			const verb = phase === "pending" ? "Running" : phase === "error" ? "Exited" : "Ran";
			return `${verbStyle(verb)} ${cmd}`;
		}
		case "write": {
			const path = formatShortPath(asString(args?.file_path) ?? asString(args?.path), cwd);
			const verb = phase === "pending" ? "Writing" : phase === "error" ? "Write" : "Wrote";
			return `${verbStyle(verb)} ${pathStyle(path)}`;
		}
		case "edit": {
			const path = formatShortPath(asString(args?.file_path) ?? asString(args?.path), cwd);
			const verb = phase === "pending" ? "Editing" : phase === "error" ? "Edit" : "Edited";
			return `${verbStyle(verb)} ${pathStyle(path)}`;
		}
		case "grep": {
			const pattern = asString(args?.pattern) ?? "...";
			const path = formatShortPath(asString(args?.path) ?? ".", cwd);
			const verb = phase === "pending" ? "Searching" : phase === "error" ? "Search" : "Searched";
			return `${verbStyle(verb)} ${accentStyle(`/${pattern}/`)} ${theme.fg("muted", `in ${path}`)}`;
		}
		case "find": {
			const pattern = asString(args?.pattern) ?? "*";
			const rawPath = asString(args?.path);
			const pathSuffix = rawPath ? ` ${theme.fg("muted", `in ${formatShortPath(rawPath, cwd)}`)}` : "";
			const verb = phase === "pending" ? "Finding" : phase === "error" ? "Find" : "Found";
			return `${verbStyle(verb)} ${accentStyle(pattern)}${pathSuffix}`;
		}
		case "ls": {
			const path = formatShortPath(asString(args?.path) ?? ".", cwd);
			const verb = phase === "pending" ? "Listing" : phase === "error" ? "List" : "Listed";
			return `${verbStyle(verb)} ${pathStyle(path)}`;
		}
		default: {
			const label = formatMcpOrGenericName(toolName);
			const verb = phase === "pending" ? "Calling" : phase === "error" ? "Failed" : "Called";
			return `${verbStyle(verb)} ${accentStyle(label)}`;
		}
	}
}

function renderBaseCallLine(
	baseRenderCall: NonNullable<ToolDefinition["renderCall"]>,
	args: unknown,
	theme: ToolTheme,
	context: ToolCtx,
	state: CodexShellState,
): string | undefined {
	try {
		const component = baseRenderCall(args, theme, {
			...context,
			lastComponent: state.__baseCall,
		});
		state.__baseCall = component;
		const lines = component.render(1000);
		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed) return trimmed;
		}
	} catch {
		// Fall back to generic label if a custom renderCall throws.
	}
	return undefined;
}

function formatLineBody(
	toolName: string,
	baseRenderCall: ToolDefinition["renderCall"] | undefined,
	args: unknown,
	phase: "pending" | "done" | "error",
	theme: ToolTheme,
	context: ToolCtx,
	state: CodexShellState,
): string {
	if (BUILTIN_TOOLS.has(toolName)) {
		return formatBuiltinBody(toolName, asRecord(args), phase, context.cwd, theme);
	}
	if (baseRenderCall) {
		const line = renderBaseCallLine(baseRenderCall, args, theme, context, state);
		if (line) return line;
	}
	return formatBuiltinBody(toolName, asRecord(args), phase, context.cwd, theme);
}

function wrapHorizontalPad(component: Component, outputPad: number): Component {
	if (outputPad <= 0) return component;
	const box = new Box(outputPad, 0);
	box.addChild(component);
	return box;
}

/**
 * Wrap any non-self-shell tool definition with the built-in Codex-style single-line shell.
 * Tools that explicitly opt into `renderShell: "self"` are returned untouched.
 */
export function wrapCodexToolRenderers(toolName: string, base: ToolRenderers | undefined): ToolRenderers {
	if (base?.renderShell === "self") {
		return base;
	}

	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const state = context.state as CodexShellState;
			if (!context.isPartial) {
				stopCodexToolBlink(state);
			}

			if (context.expanded && base?.renderCall) {
				if (BUILTIN_TOOLS.has(toolName)) {
					const component = base.renderCall(args, theme, {
						...context,
						lastComponent: state.__baseCall,
					});
					state.__baseCall = component;
					return wrapHorizontalPad(component, context.outputPad);
				}
				const bullet = context.isPartial
					? getPendingBullet(context, theme)
					: getFinalBullet(context.isError, theme);
				const body = formatLineBody(
					toolName,
					base.renderCall,
					args,
					context.isPartial ? "pending" : context.isError ? "error" : "done",
					theme,
					context,
					state,
				);
				return new Text(`${bullet} ${body}`, context.outputPad, 0);
			}

			if (!context.isPartial) {
				return new Container();
			}

			const bullet = getPendingBullet(context, theme);
			const body = formatLineBody(toolName, base?.renderCall, args, "pending", theme, context, state);
			return new Text(`${bullet} ${body}`, context.outputPad, 0);
		},
		renderResult(result, options, theme, context) {
			const state = context.state as CodexShellState;
			if (!options.isPartial) {
				stopCodexToolBlink(state);
			}

			if (options.expanded) {
				if (base?.renderResult) {
					const component = base.renderResult(result, options, theme, {
						...context,
						lastComponent: state.__baseResult,
					});
					state.__baseResult = component;
					return wrapHorizontalPad(component, context.outputPad);
				}
				if (options.isPartial) {
					return new Container();
				}
				const bullet = getFinalBullet(context.isError, theme);
				const body = formatLineBody(
					toolName,
					base?.renderCall,
					context.args,
					context.isError ? "error" : "done",
					theme,
					{ ...context, isPartial: false },
					state,
				);
				const rawText = extractResultText(result.content as any);
				const lines = base?.renderCall
					? rawText
						? [theme.fg(context.isError ? "error" : "toolOutput", rawText)]
						: []
					: rawText
						? [`${bullet} ${body}`, theme.fg(context.isError ? "error" : "toolOutput", rawText)]
						: [`${bullet} ${body}`];
				return lines.length > 0 ? new Text(lines.join("\n"), context.outputPad, 0) : new Container();
			}

			// While streaming partial updates (e.g. bash `onUpdate`), `renderCall` already
			// owns the single pending line; suppress `renderResult` until the final result.
			if (options.isPartial) {
				return new Container();
			}

			const bullet = getFinalBullet(context.isError, theme);
			const body = formatLineBody(
				toolName,
				base?.renderCall,
				context.args,
				context.isError ? "error" : "done",
				theme,
				{ ...context, isPartial: false },
				state,
			);

			if (context.isError) {
				const errText = extractResultText(result.content as any);
				const firstLine = errText ? errText.split(/\r?\n/)[0] : "unknown error";
				return new Text(`${bullet} ${body} ${theme.fg("error", `— ${firstLine}`)}`, context.outputPad, 0);
			}

			return new Text(`${bullet} ${body}`, context.outputPad, 0);
		},
	};
}
