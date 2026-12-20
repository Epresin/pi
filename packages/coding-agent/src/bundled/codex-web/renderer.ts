// Present the requested operation, never infer success or a result count from untrusted page text.
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import type { ToolRenderers } from "../../core/extensions/types.ts";
import {
	fields,
	formatToolCallWithArgs,
	getTextOutput,
	oneLine,
	renderToolPreview,
	str,
} from "../../core/tools/render-utils.ts";

/** Also used for Codemode's bounded, sometimes incomplete argument records. */
export function webActionSummary(args: unknown): string | undefined {
	let action: string | undefined;
	let count = 0;
	for (const [kind, items] of Object.entries(fields(args))) {
		if (!Array.isArray(items) || !items.length) continue;
		count += items.length;
		if (action) continue;
		const item = fields(items[0]);
		const ref = str(item.ref_id) || "…";
		switch (kind) {
			case "search_query":
			case "image_query":
				action = `${kind === "search_query" ? "search" : "images"} "${str(item.q) || "…"}"`;
				break;
			case "open":
				action = `open ${ref}${typeof item.lineno === "number" ? `:${item.lineno}` : ""}`;
				break;
			case "find":
				action = `find "${str(item.pattern) || "…"}" in ${ref}`;
				break;
			case "click":
				action = `click ${typeof item.id === "number" ? item.id : "…"} in ${ref}`;
				break;
			case "screenshot":
				action = `screenshot ${ref}${typeof item.pageno === "number" ? ` · page ${item.pageno + 1}` : ""}`;
				break;
		}
	}
	return action ? oneLine(action) + (count > 1 ? ` (+${count - 1})` : "") : undefined;
}

export const webRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		if (context.expanded) return new Text(formatToolCallWithArgs("web_run", args, theme, true), 0, 0);
		return new TruncatedText(
			`${theme.fg("toolTitle", theme.bold("web_run"))} ${theme.fg("accent", webActionSummary(args) ?? "…")}`,
		);
	},
	renderResult(result, _options, theme, context) {
		if (!context.expanded && !context.isError && !result.content.some((block) => block.type === "image")) {
			return new Text("", 0, 0);
		}
		const output = getTextOutput(result, context.showImages);
		return renderToolPreview(theme.fg(context.isError ? "error" : "toolOutput", output), theme, context, 3);
	},
};
