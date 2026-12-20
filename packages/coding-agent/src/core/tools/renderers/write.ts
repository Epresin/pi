/**
 * Presentation for the write tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `write.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Container, Text } from "@earendil-works/pi-tui";
import { VisualLinePreview } from "../../../modes/interactive/components/visual-truncate.ts";
import { CodeHighlighter, getLanguageFromPath, highlightCode } from "../../../modes/interactive/theme/theme.ts";
import { countTextLines } from "../../../utils/text.ts";
import type { ToolRenderers } from "../../extensions/types.ts";
import {
	getTextOutput,
	normalizeDisplayText,
	renderToolPath,
	renderToolPreview,
	replaceTabs,
	str,
} from "../render-utils.ts";
import { formatSize, sliceHead } from "../truncate.ts";

const WRITE_PREVIEW_LINES = 3;

type WriteHighlightCache = {
	rawPath: string | null;
	lang: string;
	rawContent: string;
	normalizedLines: string[];
	highlightedLines: string[];
};
class WriteCallRenderComponent extends Container {
	// Only expanded, streaming writes need line-by-line updates.
	cache?: WriteHighlightCache;
	// Folding the row must not evict the full file's highlighting, or vice versa.
	readonly previewHighlighter = new CodeHighlighter();
	readonly highlighter = new CodeHighlighter();
}
const WRITE_PARTIAL_FULL_HIGHLIGHT_LINES = 50;
function highlightSingleLine(line: string, lang: string): string {
	const highlighted = highlightCode(line, lang);
	return highlighted[0] ?? "";
}
function refreshWriteHighlightPrefix(cache: WriteHighlightCache, highlighter: CodeHighlighter): void {
	const prefixCount = Math.min(WRITE_PARTIAL_FULL_HIGHLIGHT_LINES, cache.normalizedLines.length);
	if (prefixCount === 0) return;
	const prefixSource = cache.normalizedLines.slice(0, prefixCount).join("\n");
	const prefixHighlighted = highlighter.highlight(prefixSource, cache.lang);
	for (let i = 0; i < prefixCount; i++) {
		cache.highlightedLines[i] =
			prefixHighlighted[i] ?? highlightSingleLine(cache.normalizedLines[i] ?? "", cache.lang);
	}
}
function rebuildWriteHighlightCacheFull(rawPath: string | null, fileContent: string): WriteHighlightCache | undefined {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	if (!lang) return undefined;
	const displayContent = normalizeDisplayText(fileContent);
	const normalized = replaceTabs(displayContent);
	return {
		rawPath,
		lang,
		rawContent: fileContent,
		normalizedLines: normalized.split("\n"),
		highlightedLines: highlightCode(normalized, lang),
	};
}
function updateWriteHighlightCacheIncremental(
	cache: WriteHighlightCache | undefined,
	rawPath: string | null,
	fileContent: string,
	highlighter: CodeHighlighter,
): WriteHighlightCache | undefined {
	const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
	if (!lang) return undefined;
	if (!cache) return rebuildWriteHighlightCacheFull(rawPath, fileContent);
	if (cache.lang !== lang || cache.rawPath !== rawPath || !fileContent.startsWith(cache.rawContent)) {
		return rebuildWriteHighlightCacheFull(rawPath, fileContent);
	}
	if (fileContent.length === cache.rawContent.length) return cache;

	const deltaRaw = fileContent.slice(cache.rawContent.length);
	const deltaDisplay = normalizeDisplayText(deltaRaw);
	const deltaNormalized = replaceTabs(deltaDisplay);
	cache.rawContent = fileContent;
	if (cache.normalizedLines.length === 0) {
		cache.normalizedLines.push("");
		cache.highlightedLines.push("");
	}

	const segments = deltaNormalized.split("\n");
	const lastIndex = cache.normalizedLines.length - 1;
	cache.normalizedLines[lastIndex] += segments[0];
	cache.highlightedLines[lastIndex] = highlightSingleLine(cache.normalizedLines[lastIndex], cache.lang);
	for (let i = 1; i < segments.length; i++) {
		cache.normalizedLines.push(segments[i]);
		cache.highlightedLines.push(highlightSingleLine(segments[i], cache.lang));
	}
	refreshWriteHighlightPrefix(cache, highlighter);
	return cache;
}
function trimTrailingEmptyLines(lines: readonly string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return lines.slice(0, end);
}
export const writeRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		const renderArgs = args as { path?: string; file_path?: string; content?: string } | undefined;
		const rawPath = str(renderArgs?.file_path ?? renderArgs?.path);
		const fileContent = str(renderArgs?.content);
		const component =
			(context.lastComponent as WriteCallRenderComponent | undefined) ?? new WriteCallRenderComponent();
		component.clear();
		let header = `${theme.fg("toolTitle", theme.bold("write"))} ${renderToolPath(rawPath, theme, context.cwd)}`;
		if (fileContent !== null && renderArgs?.content !== undefined) {
			const count = countTextLines(fileContent);
			header += theme.fg(
				"muted",
				` (${count === 1 ? "1 line" : `${count} total lines`}, ${formatSize(Buffer.byteLength(fileContent))})`,
			);
		}
		component.addChild(new Text(header, 0, 0));
		if (fileContent === null) {
			component.addChild(new Text(theme.fg("error", "[invalid content arg - expected string]"), 0, 0));
		} else if (fileContent) {
			// One extra line detects overflow. Bound single-line JSON before highlighting or wrapping it.
			const source = context.expanded
				? fileContent
				: sliceHead(fileContent, 16 * 1024)
						.split("\n", WRITE_PREVIEW_LINES + 1)
						.join("\n");
			component.cache =
				context.expanded && !context.argsComplete
					? updateWriteHighlightCacheIncremental(component.cache, rawPath, source, component.highlighter)
					: undefined;
			const highlighter =
				source.length === fileContent.length ? component.highlighter : component.previewHighlighter;
			const lang = rawPath ? getLanguageFromPath(rawPath) : undefined;
			const lines = lang
				? (component.cache?.highlightedLines ??
					highlighter.highlight(replaceTabs(normalizeDisplayText(source)), lang))
				: normalizeDisplayText(source).split("\n");
			const body = (source.length === fileContent.length ? trimTrailingEmptyLines(lines) : lines)
				.map((line) => (lang ? line : theme.fg("toolOutput", replaceTabs(line))))
				.join("\n");
			component.addChild(
				context.expanded
					? new Text(body, 0, 0)
					: new VisualLinePreview({
							text: body,
							maxVisualLines: WRITE_PREVIEW_LINES,
							keep: "start",
							formatHint: () => theme.fg("muted", "… ") + context.keyHint("app.tools.expand", "to expand"),
						}),
			);
		}
		return component;
	},
	renderResult(result, _options, theme, context) {
		if (!context.isError) return new Text("", 0, 0);
		return renderToolPreview(theme.fg("error", getTextOutput(result, context.showImages)), theme, context, 5);
	},
};
