/** Built-in call titles shared by standalone rows and nested calls, without previews or results. */

import type { Theme } from "../../../modes/interactive/theme/theme.ts";
import { formatReadLineRange, invalidArgText, renderToolPath, shortenPath, str } from "../render-utils.ts";

type CallArgs = Record<string, unknown> | undefined;

// Arguments at the renderer boundary may be incomplete until the tool call finishes streaming.
function callArgs(value: unknown): CallArgs {
	return value !== null && typeof value === "object" ? (value as CallArgs) : undefined;
}

/** Format a nested call without starting a timer, highlighting content or reading a file for a diff. */
export function formatBuiltinCallLabel(
	name: string,
	args: Record<string, unknown>,
	theme: Theme,
	cwd: string,
): string | undefined {
	switch (name) {
		case "read":
		case "edit":
		case "write":
			return formatFileCall(name, args, theme, cwd);
		case "bash":
		case "powershell":
			return formatShellCall(args, name === "bash" ? "$" : "PS>", theme);
		case "grep":
		case "find":
			return formatSearchCall(name, args, theme);
		case "ls":
			return formatLsCall(args, theme, cwd);
		default:
			return undefined;
	}
}

export function formatFileCall(name: "read" | "edit" | "write", args: CallArgs, theme: Theme, cwd: string): string {
	const path = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	const range = name === "read" ? styledReadLineRange(args, theme) : "";
	return `${theme.fg("toolTitle", theme.bold(name))} ${path}${range}`;
}

export function styledReadLineRange(args: CallArgs, theme: Theme): string {
	const range = formatReadLineRange(args?.offset, args?.limit);
	return range ? theme.fg("warning", range) : "";
}

export function formatShellCall(raw: unknown, prompt: string, theme: Theme): string {
	const args = callArgs(raw);
	const command = str(args?.command);
	const timeout = args?.timeout;
	const timeoutSuffix = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`${prompt} ${commandDisplay}`)) + timeoutSuffix;
}

export function formatSearchCall(name: "grep" | "find", raw: unknown, theme: Theme): string {
	const args = callArgs(raw);
	const pattern = str(args?.pattern);
	const rawPath = str(args?.path);
	const limit = args?.limit;
	const invalidArg = invalidArgText(theme);
	const path = rawPath === null ? invalidArg : shortenPath(rawPath || ".");
	const patternDisplay =
		pattern === null ? invalidArg : theme.fg("accent", name === "grep" ? `/${pattern}/` : pattern);
	let text = `${theme.fg("toolTitle", theme.bold(name))} ${patternDisplay}${theme.fg("toolOutput", ` in ${path}`)}`;
	if (name === "grep") {
		const glob = str(args?.glob);
		if (glob) text += theme.fg("toolOutput", ` (${glob})`);
		if (limit !== undefined) text += theme.fg("toolOutput", ` limit ${limit}`);
	} else if (limit !== undefined) {
		text += theme.fg("toolOutput", ` (limit ${limit})`);
	}
	return text;
}

export function formatLsCall(raw: unknown, theme: Theme, cwd: string): string {
	const args = callArgs(raw);
	const limit = args?.limit;
	const pathDisplay = renderToolPath(str(args?.path), theme, cwd, { emptyFallback: "." });
	let text = `${theme.fg("toolTitle", theme.bold("ls"))} ${pathDisplay}`;
	if (limit !== undefined) {
		text += theme.fg("toolOutput", ` (limit ${limit})`);
	}
	return text;
}
