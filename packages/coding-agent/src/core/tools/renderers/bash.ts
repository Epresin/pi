/**
 * Presentation for the shell tools.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `bash.ts` spreads these into the shell
 * tool definition, so the tool's public shape is unchanged.
 */

import { type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { VisualLinePreview } from "../../../modes/interactive/components/visual-truncate.ts";
import type { Theme } from "../../../modes/interactive/theme/theme.ts";
import type { ToolRenderContext, ToolRenderers, ToolRenderResultOptions } from "../../extensions/types.ts";
import type { BashToolDetails } from "../bash.ts";
import {
	getTextOutput,
	invalidArgText,
	renderToolPreview,
	startToolTimer,
	str,
	type ToolRenderResultLike,
	toolTimerText,
} from "../render-utils.ts";
import { DEFAULT_MAX_BYTES, formatSize } from "../truncate.ts";

const COMMAND_PREVIEW_LINES = 3;
const BASH_PREVIEW_LINES = 5;
export const BASH_UPDATE_THROTTLE_MS = 100;
function formatShellCall(raw: unknown, prompt: string, theme: Theme): string {
	const args = raw as { command?: unknown; timeout?: number } | undefined;
	const command = str(args?.command);
	const timeout = args?.timeout;
	const timeoutSuffix = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`${prompt} ${commandDisplay}`)) + timeoutSuffix;
}

/** A late Bash result uses the same truncation warnings and preview as a foreground command. */
export function renderShellOutput(
	result: ToolRenderResultLike<unknown>,
	theme: Theme,
	options: ToolRenderResultOptions &
		Pick<ToolRenderContext, "keyText" | "keyHint" | "showImages" | "isError"> & {
			lastComponent?: Component;
			timerText?: string;
		},
): Container {
	const component = (options.lastComponent as Container | undefined) ?? new Container();
	component.clear();

	let output = getTextOutput(result, options.showImages).trim();
	const details = result.details as BashToolDetails | undefined;
	const truncation = details?.truncation;
	const fullOutputPath = details?.fullOutputPath;
	const fullOutputError = details?.fullOutputError;
	// The model's footer names the file or why it could not be saved; the warning below says the same.
	const footerMarker = fullOutputPath ?? fullOutputError;
	if (!options.isPartial && truncation?.truncated && footerMarker && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(footerMarker)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg(options.isError ? "error" : "toolOutput", line))
			.join("\n");
		if (options.expanded) component.addChild(new Spacer(1));
		component.addChild(renderToolPreview(styledOutput, theme, options, BASH_PREVIEW_LINES, "end"));
	}

	if (truncation?.truncated || fullOutputPath || fullOutputError) {
		const warnings: string[] = [];
		if (fullOutputPath) {
			warnings.push(`Full output: ${fullOutputPath}`);
		} else if (fullOutputError) {
			warnings.push(`Could not save the full output: ${fullOutputError}`);
		}
		if (truncation?.truncated) {
			if (truncation.truncatedBy === "lines") {
				warnings.push(`Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
			} else {
				warnings.push(
					`Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`,
				);
			}
		}
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
	}

	if (options.timerText) component.addChild(new Text(theme.fg("muted", options.timerText), 0, 0));
	component.invalidate();
	return component;
}

export function shellCall(prompt: string): NonNullable<ToolRenderers["renderCall"]> {
	return (args, theme, context) => {
		startToolTimer(context);
		const text = formatShellCall(args, prompt, theme);
		if (context.expanded) return new Text(text, 0, 0);
		// A long command and its output can both be folded. Leave the key hint to the output.
		return new VisualLinePreview({
			text,
			maxVisualLines: COMMAND_PREVIEW_LINES,
			keep: "start",
			formatHint: (hidden) => theme.fg("muted", `… ${hidden} more command ${hidden === 1 ? "line" : "lines"}`),
		});
	};
}

/** Shell renderers are shared by bash and powershell, which differ only in the prompt they display. */
export function createShellRenderers(prompt: string): Pick<ToolRenderers, "renderCall" | "renderResult"> {
	return {
		renderCall: shellCall(prompt),
		renderResult(result, options, theme, context) {
			return renderShellOutput(result, theme, {
				...context,
				...options,
				timerText: toolTimerText(context, options.isPartial),
			});
		},
	};
}
