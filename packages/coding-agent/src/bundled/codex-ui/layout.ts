// One margin per run, one marker per action. Native components keep their own content and expansion state.
import {
	type Component,
	Container,
	Spacer,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { SummaryRenderer, ToolLayout, ToolLayoutItem } from "../../core/extensions/types.ts";
import { describeExploration, type Exploration, explorationSummary } from "./exploration.ts";

type PendingDot = (redraw: () => void) => string;
type Marker = string | ((height: number) => string);

/** Return a single stable layout function for this extension instance. */
export function createCodexLayout(pendingDot: PendingDot): ToolLayout {
	// A streaming command after a long exploration must not repeatedly parse and wrap the earlier files.
	const cache = new WeakMap<ToolLayoutItem, { action?: Exploration; row?: ToolRow }>();
	return (items, theme, context) => {
		const block = new Container();
		block.addChild(new Spacer(1));
		// Changing a line already in regular terminal scrollback would clear and redraw the transcript.
		const inScrollback = (height: number) => context.mode === "regular" && height >= context.rows;
		const pending = (height: number) => (inScrollback(height) ? "•" : pendingDot(context.requestRender));
		const completed = theme.fg("success", theme.bold("•"));
		const success = (height: number) => (inScrollback(height) ? "•" : completed);
		const actions: Exploration[] = [];

		function flush(end: number) {
			if (!actions.length) return;
			const group = items.slice(end - actions.length, end);
			const first = cache.get(group[0])!;
			if (!first.row?.matches(group)) {
				const running = group.some((item) => item.isPartial);
				// A direct read stays in the same layout from the first argument delta, even if no second call arrives.
				const body =
					group.length === 1 && group[0].toolName !== "read"
						? group[0].component
						: new Text(explorationSummary(actions, running, theme), 0, 0);
				first.row = new ToolRow(group, body, running ? pending : success);
			}
			block.addChild(first.row);
			actions.length = 0;
		}

		for (const [index, item] of items.entries()) {
			let entry = cache.get(item);
			if (!entry) {
				entry = { action: describeExploration(item) };
				cache.set(item, entry);
			}
			if (entry.action) {
				actions.push(entry.action);
				continue;
			}
			flush(index);
			if (entry.row) {
				block.addChild(entry.row);
				continue;
			}
			let marker: Marker = item.isPartial ? pending : success;
			if (item.task === "receipt") marker = theme.fg("warning", "↗");
			else if (item.task === "input") marker = theme.fg("warning", "?");
			else if (item.task === "cancelled") marker = theme.fg("muted", "⊘");
			else if (item.result?.isError) marker = theme.fg("error", theme.bold("•"));
			entry.row = new ToolRow([item], item.component, marker);
			block.addChild(entry.row);
		}
		flush(items.length);
		return block;
	};
}

/** Summaries are transcript boundaries, not tool calls. Only the marker and indentation are shared. */
export const renderSummary: SummaryRenderer = (message, { body, outputPad, keyText }, theme) => {
	const compaction = message.role === "compactionSummary";
	const title = theme.fg("text", compaction ? "Context compacted" : "Branch summary");
	const details = compaction ? title + theme.fg("muted", ` · ${message.tokensBefore.toLocaleString()} tokens`) : title;
	const key = body ? "" : keyText("app.tools.expand");
	const heading = key ? details + theme.fg("dim", ` (${key} to expand)`) : details;
	const content = new Container();
	content.addChild(fittingLabel(title, heading, details));
	if (body) content.addChild(body);
	return new MarkedRow(outputPad, content, theme.fg("muted", "•"));
};

renderSummary.historyNotice = ({ outputPad }, theme) => {
	const title = theme.fg("muted", "Earlier messages compacted");
	const hint = theme.fg("dim", " · /tree");
	const label = fittingLabel(title, title + hint + theme.fg("dim", " for full history"), title + hint);
	return new MarkedRow(outputPad, label, theme.fg("muted", "•"));
};

// Drop whole hints before truncating the title on narrow terminals.
function fittingLabel(title: string, ...variants: string[]): Component {
	const labels = [...variants, title].map((text) => ({ width: visibleWidth(text), lines: [text] }));
	return {
		render: (width) => labels.find((label) => label.width <= width)?.lines ?? [truncateToWidth(title, width, "…")],
		invalidate() {},
	};
}

class MarkedRow implements Component {
	private readonly outputPad: number;
	private readonly body: Component;
	private readonly marker: Marker;
	private cached?: { content: readonly string[]; prefix: string; lines: string[] };

	constructor(outputPad: number, body: Component, marker: Marker) {
		this.outputPad = outputPad;
		this.body = body;
		this.marker = marker;
	}

	invalidate(): void {
		this.cached = undefined;
		this.body.invalidate();
	}

	private indent(width: number): number {
		// Leave at least two cells for a wide glyph before reserving space for the marker.
		return width < 4 ? 0 : 2 + Math.min(this.outputPad, width - 4);
	}

	render(width: number): readonly string[] {
		const indent = this.indent(width);
		const content = this.body.render(width - indent);
		if (width < 2) return content.map((line) => truncateToWidth(line, width, ""));
		if (!indent || !content.length) return content;
		const marker = typeof this.marker === "string" ? this.marker : this.marker(content.length);
		const prefix = `${" ".repeat(indent - 2)}${marker} `;
		if (this.cached?.content === content && this.cached.prefix === prefix) return this.cached.lines;
		const padding = " ".repeat(indent);
		const lines = content.map((line, i) => (i === 0 ? prefix : padding) + line);
		this.cached = { content, prefix, lines };
		return lines;
	}

	handleMouse(event: TuiMouseEvent) {
		const indent = this.indent(event.width);
		if (event.x < indent) return undefined;
		return this.body.handleMouse?.({ ...event, x: event.x - indent, width: event.width - indent });
	}
}

class ToolRow extends MarkedRow {
	private readonly items: readonly ToolLayoutItem[];

	constructor(items: readonly ToolLayoutItem[], body: Component, marker: Marker) {
		super(items[0].outputPad, body, marker);
		this.items = items;
	}

	matches(items: readonly ToolLayoutItem[]): boolean {
		return items.length === this.items.length && this.items.every((item, index) => item === items[index]);
	}

	override handleMouse(event: TuiMouseEvent) {
		const handled = super.handleMouse(event);
		if (handled) return handled;
		if (event.button !== "left" || event.type !== "click") return undefined;
		for (const item of this.items) item.setExpanded(!item.expanded);
		return { handled: true };
	}
}
