// Describe simple lookups for display only. Ambiguous shell commands keep their complete native row.
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { ToolLayoutItem } from "../../core/extensions/types.ts";
import { formatReadLineRange, str } from "../../core/tools/render-utils.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { getCwdRelativePath, shortenHomePath } from "../../utils/paths.ts";

export type Exploration =
	| { kind: "read"; target: string }
	| { kind: "list"; target: string }
	| { kind: "search"; query: string; path: string };

// Tool arguments and details can come from arbitrary extensions and saved sessions.
export function fields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function oneLine(value: string): string {
	return replaceControlCharacters(stripTerminalSequences(value));
}

export function displayPath(path: string, cwd: string): string {
	return oneLine(getCwdRelativePath(path, cwd) ?? shortenHomePath(path));
}

/** Only summarize complete arguments. Errors, images, warnings and receipts must stay visible. */
export function describeExploration(item: ToolLayoutItem): Exploration | undefined {
	if (!item.argsComplete || item.expanded || item.result?.isError) return undefined;
	const details = fields(item.result?.details);
	if (
		details.taskId ||
		details.imageUnsupportedByModel ||
		details.fullOutputPath ||
		details.fullOutputError ||
		details.file ||
		details.omittedBytes ||
		details.entryLimitReached ||
		details.resultLimitReached ||
		details.matchLimitReached ||
		details.linesTruncated ||
		fields(details.truncation).truncated ||
		item.result?.content.some((block) => block.type === "image")
	) {
		return undefined;
	}
	const args = fields(item.args);
	const path = str(args.path ?? args.file_path);
	switch (item.toolName) {
		case "read":
			return path
				? { kind: "read", target: displayPath(path, item.cwd) + formatReadLineRange(args.offset, args.limit) }
				: undefined;
		case "ls":
			return { kind: "list", target: displayPath(path || ".", item.cwd) };
		case "find":
		case "grep": {
			const query = str(args.pattern);
			return query ? { kind: "search", query: oneLine(query), path: displayPath(path || ".", item.cwd) } : undefined;
		}
		case "bash":
			return describeShell(str(args.command) ?? "", item.cwd);
		default:
			return undefined;
	}
}

function describeShell(command: string, cwd: string): Exploration | undefined {
	// Accept whole quoted words, not substitutions, redirection, chaining, pipes or mixed quoting.
	if (command !== oneLine(command)) return undefined;
	const input = command.trim();
	const word = / *(?:'([^']*)'|"([^"$`\\]*)"|([^\s'"`$\\;&<>|()#]+))(?= |$)/y;
	const words: string[] = [];
	while (word.lastIndex < input.length) {
		const match = word.exec(input);
		if (!match) return undefined;
		words.push(match[1] ?? match[2] ?? match[3]);
	}
	const [program, ...args] = words;
	const target = (file: string) => displayPath(file, cwd);
	switch (program) {
		case "cat":
		case "head":
		case "tail":
		case "nl": {
			if (args[0] === "-n" && /^\d+$/.test(args[1])) args.splice(0, 2);
			if (args[0] && /^-\d+$/.test(args[0])) args.shift();
			if (args.length !== 1 || args[0].startsWith("-")) return undefined;
			return { kind: "read", target: target(args[0]) };
		}
		case "sed":
			if (
				args.length === 3 &&
				args[0] === "-n" &&
				/^\d+(?:,(?:\d+|\$))?p$/.test(args[1]) &&
				!args[2].startsWith("-")
			) {
				return { kind: "read", target: target(args[2]) };
			}
			return undefined;
		case "ls":
		case "tree": {
			const paths = args.filter((arg) => !/^-[alAFh1rtSd]+$/.test(arg));
			if (paths.some((arg) => arg.startsWith("-"))) return undefined;
			return { kind: "list", target: paths.map(target).join(", ") || "." };
		}
		case "find": {
			const path = args[0] && !args[0].startsWith("-") ? args.shift()! : ".";
			if (args.length === 0) return { kind: "list", target: target(path) };
			if (args.length !== 2 || !["-name", "-iname", "-path"].includes(args[0])) return undefined;
			return { kind: "search", query: args[1], path: target(path) };
		}
		case "rg":
		case "grep":
		case "fd": {
			const params = args.filter((arg) => !/^-[nirlwFHhIEsSv]+$/.test(arg));
			const [query, ...paths] = params;
			if (!query || paths.some((path) => path.startsWith("-"))) return undefined;
			const path = paths.map(target).join(", ") || ".";
			if (program === "rg" && query === "--files") return { kind: "list", target: path };
			if (query.startsWith("-")) return undefined;
			return { kind: "search", query, path };
		}
		default:
			return undefined;
	}
}

/** Coalesce only adjacent reads. A file name containing a comma is still one path. */
export function explorationSummary(actions: readonly Exploration[], pending: boolean, theme: Theme): string {
	const lines = [theme.fg("toolTitle", theme.bold(pending ? "Exploring" : "Explored"))];
	const reads = new Set<string>();
	const flush = () => {
		if (reads.size) lines.push(`${theme.fg("muted", "Read")} ${[...reads].join(theme.fg("dim", ", "))}`);
		reads.clear();
	};
	for (const action of actions) {
		if (action.kind === "read") {
			reads.add(action.target);
			continue;
		}
		flush();
		lines.push(
			action.kind === "list"
				? `${theme.fg("muted", "List")} ${action.target}`
				: `${theme.fg("muted", "Search")} ${theme.fg("accent", action.query)}${theme.fg("dim", " in ")}${action.path}`,
		);
	}
	flush();
	return `${lines[0]}\n${theme.fg("dim", "└ ")}${lines.slice(1).join("\n  ")}`;
}
