// One margin per run, one marker per action. Native components keep their own content and expansion state.
import { type Component, Container, Spacer, Text, type TuiMouseEvent, truncateToWidth } from "@earendil-works/pi-tui";
import type { ToolLayout, ToolLayoutItem } from "../../core/extensions/types.ts";
import { describeExploration, type Exploration, explorationSummary } from "./exploration.ts";
import { scriptPreview } from "./preview.ts";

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
			let body = item.component;
			if (
				item.toolName === "codemode" &&
				!item.task &&
				!item.expanded &&
				!item.result?.content.some((block) => block.type === "image")
			) {
				body = scriptPreview(item, theme, context);
			}
			let marker: Marker = item.isPartial ? pending : success;
			if (item.task === "receipt") marker = theme.fg("warning", "↗");
			else if (item.task === "input") marker = theme.fg("warning", "?");
			else if (item.task === "cancelled") marker = theme.fg("muted", "⊘");
			else if (item.result?.isError) marker = theme.fg("error", theme.bold("•"));
			entry.row = new ToolRow([item], body, marker);
			block.addChild(entry.row);
		}
		flush(items.length);
		return block;
	};
}

class ToolRow implements Component {
	private readonly items: readonly ToolLayoutItem[];
	private readonly body: Component;
	private readonly marker: Marker;
	private cached?: { content: readonly string[]; prefix: string; lines: string[] };

	constructor(items: readonly ToolLayoutItem[], body: Component, marker: Marker) {
		this.items = items;
		this.body = body;
		this.marker = marker;
	}

	matches(items: readonly ToolLayoutItem[]): boolean {
		return items.length === this.items.length && this.items.every((item, index) => item === items[index]);
	}

	invalidate(): void {
		this.cached = undefined;
		this.body.invalidate();
	}

	private indent(width: number): number {
		// Leave at least two cells for a wide glyph before reserving space for the marker.
		return width < 4 ? 0 : 2 + Math.min(this.items[0].outputPad, width - 4);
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
		if (event.x >= indent) {
			const handled = this.body.handleMouse?.({ ...event, x: event.x - indent, width: event.width - indent });
			if (handled) return handled;
		}
		if (event.button !== "left" || event.type !== "click") return undefined;
		for (const item of this.items) item.setExpanded(!item.expanded);
		return { handled: true };
	}
}
