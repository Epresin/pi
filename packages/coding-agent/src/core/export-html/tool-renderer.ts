/**
 * Tool HTML renderer for custom tools in HTML export.
 *
 * Renders custom tool calls and results to HTML by invoking their TUI renderers
 * and converting the ANSI output to HTML.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { keyHint, keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { ToolRenderContext, ToolRenderers } from "../extensions/types.ts";
import { ansiLinesToHtml, stripAnsiEscapes } from "./ansi-to-html.ts";

export interface ToolHtmlRendererDeps {
	/** Renderers of calls to a tool, as resolved by extensions and the registered tool */
	getToolRenderers: (name: string) => ToolRenderers | undefined;
	/** Theme for styling */
	theme: Theme;
	/** Working directory for render context */
	cwd: string;
	/** Terminal width for rendering (default: 100) */
	width?: number;
}

export interface ToolHtmlRenderer {
	/** Render a tool call to HTML. Returns undefined if tool has no custom renderer. */
	renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined;
	/** Render a tool result to collapsed/expanded HTML. Returns undefined if tool has no custom renderer. */
	renderResult(
		toolCallId: string,
		toolName: string,
		result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
		details: unknown,
		isError: boolean,
	): { collapsed?: string; expanded?: string } | undefined;
}

/**
 * Create a tool HTML renderer.
 *
 * The renderer looks up tool definitions and invokes their renderCall/renderResult
 * methods, converting the resulting TUI Component output (ANSI) to HTML.
 */
function isBlankRenderedLine(line: string): boolean {
	return stripAnsiEscapes(line).trim().length === 0;
}

function trimRenderedResultLines(lines: readonly string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && isBlankRenderedLine(lines[start])) start++;
	while (end > start && isBlankRenderedLine(lines[end - 1])) end--;
	return lines.slice(start, end);
}

export function createToolHtmlRenderer(deps: ToolHtmlRendererDeps): ToolHtmlRenderer {
	const { getToolRenderers, theme, cwd, width = 100 } = deps;

	// Two independent static views share state between call and result, never across expansion modes.
	const calls = new Map<string, { collapsed: ToolRenderContext; expanded: ToolRenderContext }>();
	const createRenderContext = (toolCallId: string, args: unknown, expanded: boolean): ToolRenderContext => {
		return {
			args,
			toolCallId,
			invalidate: () => {},
			lastComponent: undefined,
			state: {},
			cwd,
			executionStarted: false,
			argsComplete: true,
			isPartial: false,
			expanded,
			showImages: false,
			isError: false,
			durationMs: undefined,
			outputPad: 1,
			keyText: (binding) => (binding === "app.tools.expand" ? "click" : keyText(binding)),
			keyHint: (binding, description) =>
				binding === "app.tools.expand" ? `click ${description}` : keyHint(binding, description),
		};
	};

	return {
		renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined {
			try {
				const contexts = {
					collapsed: createRenderContext(toolCallId, args, false),
					expanded: createRenderContext(toolCallId, args, true),
				};
				calls.set(toolCallId, contexts);
				const toolDef = getToolRenderers(toolName);
				if (!toolDef?.renderCall) {
					return undefined;
				}

				const collapsed = ansiLinesToHtml(toolDef.renderCall(args, theme, contexts.collapsed).render(width));
				const expanded = ansiLinesToHtml(toolDef.renderCall(args, theme, contexts.expanded).render(width));
				if (!expanded || expanded === collapsed) return collapsed;
				return `<details><summary>${collapsed || "Show arguments"}</summary>${expanded}</details>`;
			} catch {
				// On error, return undefined so HTML export can fall back to structured result rendering
				return undefined;
			}
		},

		renderResult(
			toolCallId: string,
			toolName: string,
			result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
			details: unknown,
			isError: boolean,
		): { collapsed?: string; expanded?: string } | undefined {
			try {
				const contexts = calls.get(toolCallId);
				calls.delete(toolCallId);
				const toolDef = getToolRenderers(toolName);
				if (!toolDef?.renderResult) {
					return undefined;
				}

				// Build AgentToolResult from content array
				// Cast content since session storage uses generic object types
				const agentToolResult = {
					content: result as (TextContent | ImageContent)[],
					details,
					isError,
				};

				// Render collapsed
				const collapsedComponent = toolDef.renderResult(
					agentToolResult,
					{ expanded: false, isPartial: false },
					theme,
					{ ...(contexts?.collapsed ?? createRenderContext(toolCallId, undefined, false)), isError },
				);
				const collapsed = ansiLinesToHtml(trimRenderedResultLines(collapsedComponent.render(width)));

				// Render expanded
				const expandedComponent = toolDef.renderResult(
					agentToolResult,
					{ expanded: true, isPartial: false },
					theme,
					{ ...(contexts?.expanded ?? createRenderContext(toolCallId, undefined, true)), isError },
				);
				const expanded = ansiLinesToHtml(trimRenderedResultLines(expandedComponent.render(width)));

				return {
					...(collapsed !== expanded
						? { collapsed: collapsed || '<div class="ansi-line">Show output</div>' }
						: {}),
					expanded,
				};
			} catch {
				// On error, return undefined so HTML export can fall back to structured result rendering
				return undefined;
			}
		},
	};
}
