/**
 * Presentation for the edit tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `edit.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Box, type Component, Container, Spacer, Text, TruncatedText } from "@earendil-works/pi-tui";
import { renderDiff } from "../../../modes/interactive/components/diff.ts";
import type { Theme } from "../../../modes/interactive/theme/theme.ts";
import type { ToolRenderContext, ToolRenderers } from "../../extensions/types.ts";
import type { EditToolDetails } from "../edit.ts";
import { computeEditsDiff, type Edit, type EditPreview } from "../edit-diff.ts";
import { renderToolPath, renderToolPreview, str } from "../render-utils.ts";

const DIFF_PREVIEW_LINES = 8;

export type EditRenderState = {
	callComponent?: EditCallRenderComponent;
};
type RenderableEditArgs = {
	path?: string;
	file_path?: string;
	edits?: Edit[];
	oldText?: string;
	newText?: string;
};
type EditToolResultLike = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: EditToolDetails;
};
type EditCallRenderComponent = Box & {
	preview?: EditPreview;
	input?: PreviewInput;
	previewPending?: boolean;
	settledError?: boolean;
};
function createEditCallRenderComponent(unframed: boolean): EditCallRenderComponent {
	return Object.assign(unframed ? new Box(0, 0) : new Box(1, 1), {
		preview: undefined as EditPreview | undefined,
		previewPending: false,
		settledError: false,
	});
}
function getEditCallRenderComponent(
	state: EditRenderState,
	lastComponent: unknown,
	unframed = false,
): EditCallRenderComponent {
	if (lastComponent instanceof Box) {
		const component = lastComponent as EditCallRenderComponent;
		state.callComponent = component;
		return component;
	}
	if (state.callComponent) {
		return state.callComponent;
	}
	const component = createEditCallRenderComponent(unframed);
	state.callComponent = component;
	return component;
}
type PreviewInput = { path: string; edits: Edit[] };

function sameInput(a: PreviewInput | undefined, b: PreviewInput | undefined): boolean {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.path === b.path &&
			a.edits.length === b.edits.length &&
			a.edits.every((edit, i) => edit.oldText === b.edits[i].oldText && edit.newText === b.edits[i].newText))
	);
}

function getRenderablePreviewInput(args: RenderableEditArgs | undefined): PreviewInput | undefined {
	if (!args) {
		return;
	}

	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (!path) {
		return;
	}

	if (
		Array.isArray(args.edits) &&
		args.edits.length > 0 &&
		args.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit?.newText === "string")
	) {
		return { path, edits: args.edits };
	}

	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
	}
}
function formatEditCall(args: RenderableEditArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("edit"))} ${pathDisplay}`;
}
function formatEditResult(
	args: RenderableEditArgs | undefined,
	preview: EditPreview | undefined,
	result: EditToolResultLike,
	theme: Theme,
	isError: boolean,
): string | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	const previewDiff = preview?.kind === "diff" ? preview.diff : undefined;
	const previewError = preview?.kind === "error" ? preview.error : undefined;
	if (isError) {
		const errorText = result.content
			.filter((c) => c.type === "text")
			.map((c) => c.text || "")
			.join("\n");
		if (!errorText || errorText === previewError) {
			return undefined;
		}
		return theme.fg("error", errorText);
	}

	const resultDiff = result.details?.diff;
	if (resultDiff && resultDiff !== previewDiff) {
		return renderDiff(resultDiff, { filePath: rawPath ?? undefined });
	}

	return undefined;
}
function getEditHeaderBg(
	preview: EditPreview | undefined,
	settledError: boolean | undefined,
	theme: Theme,
): (text: string) => string {
	if (preview) {
		if (preview.kind === "error") {
			return (text: string) => theme.bg("toolErrorBg", text);
		}
		return (text: string) => theme.bg("toolSuccessBg", text);
	}
	if (settledError) {
		return (text: string) => theme.bg("toolErrorBg", text);
	}
	return (text: string) => theme.bg("toolPendingBg", text);
}
/** Keep small diffs intact. When they don't fit, show changes at both ends rather than just context. */
function diffPreview(diff: string, title: Text, header: string, theme: Theme, context: ToolRenderContext): Component {
	const lines = diff.split("\n");
	const changes: string[] = [];
	let added = 0;
	for (const line of lines) {
		if (line.startsWith("+")) added++;
		else if (!line.startsWith("-")) continue;
		changes.push(line);
	}
	if (!changes.length) return renderToolPreview(renderDiff(diff), theme, context, DIFF_PREVIEW_LINES);
	const counts = `${theme.fg("toolDiffAdded", `+${added}`)} ${theme.fg("toolDiffRemoved", `-${changes.length - added}`)}`;
	title.setText(`${header} (${counts})`);
	if (context.expanded) return new Text(renderDiff(diff), 0, 0);
	const full = lines.length <= DIFF_PREVIEW_LINES ? new Text(renderDiff(diff), 0, 0) : undefined;
	const compact = new Container();
	const half = DIFF_PREVIEW_LINES / 2;
	const split = changes.length > DIFF_PREVIEW_LINES;
	const head = split ? changes.slice(0, half) : changes;
	for (const row of renderDiff(head.join("\n")).split("\n")) compact.addChild(new TruncatedText(row));
	const omitted = lines.length - Math.min(changes.length, DIFF_PREVIEW_LINES);
	const hint = context.keyText("app.tools.expand") ? context.keyHint("app.tools.expand", "to expand") : "";
	compact.addChild(
		new TruncatedText(
			theme.fg("muted", omitted ? `… ${omitted} ${omitted === 1 ? "line" : "lines"} hidden · ` : "… ") + hint,
		),
	);
	if (split) {
		for (const row of renderDiff(changes.slice(-half).join("\n")).split("\n"))
			compact.addChild(new TruncatedText(row));
	}
	if (!full) return compact;
	return {
		render(width) {
			const rows = full.render(width);
			return rows.length <= DIFF_PREVIEW_LINES ? rows : compact.render(width);
		},
		invalidate() {
			full.invalidate();
			compact.invalidate();
		},
	};
}

function buildEditCallComponent(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	theme: Theme,
	context: ToolRenderContext,
): EditCallRenderComponent {
	if (!context.unframed) {
		component.setBgFn(getEditHeaderBg(component.preview, component.settledError, theme));
		component.setPaddingX(context.outputPad);
	}
	component.clear();
	const header = formatEditCall(args, theme, context.cwd);
	const title = new Text(header, 0, 0);
	component.addChild(title);

	if (!component.preview) {
		return component;
	}

	if (context.expanded) component.addChild(new Spacer(1));
	component.addChild(
		component.preview.kind === "error"
			? renderToolPreview(theme.fg("error", component.preview.error), theme, context, 5)
			: diffPreview(component.preview.diff, title, header, theme, context),
	);
	return component;
}
function setEditPreview(component: EditCallRenderComponent, preview: EditPreview): boolean {
	const current = component.preview;
	const changed =
		preview.kind === "error"
			? current?.kind !== "error" || current.error !== preview.error
			: current?.kind !== "diff" ||
				current.diff !== preview.diff ||
				current.firstChangedLine !== preview.firstChangedLine;
	component.preview = preview;
	component.previewPending = false;
	return changed;
}

export const editRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		const component = getEditCallRenderComponent(context.state, context.lastComponent, context.unframed);
		const renderArgs = args as RenderableEditArgs | undefined;
		const previewInput = getRenderablePreviewInput(renderArgs);
		if (!sameInput(component.input, previewInput)) {
			component.preview = undefined;
			component.input = previewInput;
			component.previewPending = false;
			component.settledError = false;
		}

		if (
			context.isPartial &&
			context.argsComplete &&
			previewInput &&
			!component.preview &&
			!component.previewPending
		) {
			component.previewPending = true;
			const request = component.input;
			void computeEditsDiff(previewInput.path, previewInput.edits, context.cwd).then((preview) => {
				if (component.previewPending && component.input === request) {
					setEditPreview(component, preview);
					context.invalidate();
				}
			});
		}

		return buildEditCallComponent(component, renderArgs, theme, context);
	},
	renderResult(result, _options, theme, context) {
		const callComponent = (context.state as EditRenderState).callComponent;
		const renderArgs = context.args as RenderableEditArgs | undefined;
		const typedResult = result as EditToolResultLike;
		const resultDiff = !context.isError ? typedResult.details?.diff : undefined;
		let changed = false;
		if (callComponent) {
			if (!context.isPartial) callComponent.previewPending = false;
			if (typeof resultDiff === "string") {
				changed = setEditPreview(callComponent, {
					kind: "diff",
					diff: resultDiff,
					firstChangedLine: typedResult.details?.firstChangedLine,
				});
			} else if (!context.isPartial && callComponent.preview?.kind === "diff") {
				// A failed write or replaced result must not look like an applied edit.
				callComponent.preview = undefined;
				changed = true;
			}
			if (callComponent.settledError !== context.isError) {
				callComponent.settledError = context.isError;
				changed = true;
			}
			if (changed) {
				buildEditCallComponent(callComponent, renderArgs, theme, context);
			}
		}

		const output = formatEditResult(renderArgs, callComponent?.preview, typedResult, theme, context.isError);
		const component = (context.lastComponent as Box | undefined) ?? new Box(0, 0);
		component.clear();
		if (!output) {
			return component;
		}
		component.setPaddingX(context.unframed ? 0 : context.outputPad);
		component.addChild(new Spacer(1));
		component.addChild(renderToolPreview(output, theme, context, DIFF_PREVIEW_LINES));
		return component;
	},
};
