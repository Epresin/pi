// Keep the transcript flat for the session and project adjacent tool calls only for display.
import { type Component, Container, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import type { ToolLayoutContext, ToolLayoutItem } from "../../../core/extensions/types.ts";
import { theme } from "../theme/theme.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { ToolExecutionComponent } from "./tool-execution.ts";

interface ToolRun {
	items: readonly ToolLayoutItem[];
	view: Component;
}

export class ChatContainer extends Container {
	private readonly context: ToolLayoutContext;
	private readonly runs = new WeakMap<ToolExecutionComponent, ToolRun>();
	private display?: Container;

	constructor(ui: Pick<TUI, "requestRender" | "mode" | "terminal">) {
		super();
		this.context = {
			keyHint,
			keyText,
			requestRender: () => ui.requestRender(),
			get mode() {
				return ui.mode;
			},
			get rows() {
				return ui.terminal.rows;
			},
		};
	}

	override addChild(child: Component): void {
		super.addChild(child);
		if (child instanceof ToolExecutionComponent && child.layout) this.display ??= new Container();
	}

	override clear(): void {
		super.clear();
		this.display = undefined;
	}

	override render(width: number): readonly string[] {
		if (!this.display) return super.render(width);
		const visible = this.display.children;
		visible.length = 0;
		for (let i = 0; i < this.children.length; ) {
			const first = this.children[i];
			if (!(first instanceof ToolExecutionComponent) || !first.layout) {
				visible.push(first);
				i++;
				continue;
			}

			// Thinking visibility and streaming assistant text can split or join a run after insertion.
			const previous = this.runs.get(first);
			let changed: ToolLayoutItem[] | undefined;
			let count = 0;
			while (i < this.children.length) {
				const child = this.children[i];
				if (child instanceof AssistantMessageComponent && !child.hasVisibleContent) {
					i++;
					continue;
				}
				if (!(child instanceof ToolExecutionComponent) || child.layout !== first.layout) break;
				const item = child.getLayoutItem();
				if (!changed && item !== previous?.items[count]) changed = previous?.items.slice(0, count) ?? [];
				changed?.push(item);
				count++;
				i++;
			}
			if (previous && !changed && previous.items.length === count) {
				visible.push(previous.view);
				continue;
			}
			const items = changed ?? previous!.items.slice(0, count);
			let view: Component;
			try {
				view = first.layout(items, theme, this.context);
			} catch {
				// A failed extension must not hide the original calls or their results.
				const fallback = new Container();
				for (const item of items) fallback.addChild(item.component);
				view = fallback;
			}
			this.runs.set(first, { items, view });
			visible.push(view);
		}
		return this.display.render(width);
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		// Hit-test the exact component tree that produced the visible rows.
		return this.display ? this.display.handleMouse(event) : super.handleMouse(event);
	}
}
