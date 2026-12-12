import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { getSelectListTheme, theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

const THINKING_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
};

type ThinkingStep = {
	title: string;
	preselect: ThinkingLevel | "inherit";
	confirmLabel: string;
	onInherit?: () => void;
};

/**
 * Component that renders a thinking level selector with borders
 */
export class ThinkingSelectorComponent extends Container implements Focusable {
	private searchInput: Input;
	private selectList: SelectList;
	private selectListChildIndex: number;
	private allItems: SelectItem[];
	private onSelect: (level: ThinkingLevel) => void;
	private onCancel: () => void;
	private onSelectAsDefault?: (level: ThinkingLevel) => void;
	private readonly step?: ThinkingStep;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		currentLevel: ThinkingLevel | "inherit" | undefined,
		availableLevels: ThinkingLevel[],
		onSelect: (level: ThinkingLevel) => void,
		onCancel: () => void,
		onSelectAsDefault?: (level: ThinkingLevel) => void,
		defaultThinkingLevel?: ThinkingLevel,
		step?: ThinkingStep,
	) {
		super();
		this.step = step;
		this.onSelect = onSelect;
		this.onCancel = onCancel;
		this.onSelectAsDefault = onSelectAsDefault;

		this.allItems = availableLevels.map((level) => ({
			value: level,
			label: `${level === currentLevel ? "✓ " : "  "}${level}`,
			description:
				level === defaultThinkingLevel ? `${LEVEL_DESCRIPTIONS[level]} · default` : LEVEL_DESCRIPTIONS[level],
		}));
		if (step?.onInherit) {
			this.allItems.unshift({
				value: "inherit",
				label: currentLevel === "inherit" ? "✓ inherit" : "  inherit",
				description: "Use the parent effort when spawning",
			});
		}

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));
		if (step) {
			this.addChild(new Text(theme.bold(theme.fg("accent", step.title)), 0, 0));
		} else {
			this.addChild(new Text("Thinking Level", 0, 0));
			this.addChild(new Spacer(1));
			this.addChild(new Text(`${keyDisplayText("app.thinking.cycle")} cycles thinking levels in-session`, 0, 0));
		}
		this.addChild(new Spacer(1));

		this.searchInput = new Input();
		this.searchInput.onSubmit = () => this.selectList.handleInput("\r");
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		// Create selector
		this.selectList = this.buildSelectList(this.allItems, step?.preselect ?? currentLevel);
		this.selectListChildIndex = this.children.length;
		this.addChild(this.selectList);
		this.addChild(new Spacer(1));
		const hints = [`${keyDisplayText("tui.select.confirm")} to ${step?.confirmLabel ?? "select"}`];
		if (onSelectAsDefault) hints.push(`${keyDisplayText("app.thinking.save")} to set as default`);
		hints.push(`${keyDisplayText("tui.select.cancel")} to ${step ? "go back" : "cancel"}`);
		this.addChild(new Text(theme.fg("dim", `  ${hints.join(" · ")}`), 0, 0));

		// Add bottom border
		this.addChild(new DynamicBorder());
	}

	private buildSelectList(items: SelectItem[], preselect?: string): SelectList {
		const list = new SelectList(items, Math.max(1, items.length), getSelectListTheme(), THINKING_SELECT_LIST_LAYOUT);
		const currentIndex = items.findIndex((item) => item.value === preselect);
		if (currentIndex !== -1) {
			list.setSelectedIndex(currentIndex);
		}
		list.onSelect = (item) => {
			if (item.value === "inherit") this.step?.onInherit?.();
			else this.onSelect(item.value as ThinkingLevel);
		};
		list.onCancel = () => this.onCancel();
		return list;
	}

	private applyFilter(query: string): void {
		const filtered = query
			? fuzzyFilter(this.allItems, query, (item) => `${item.value} ${item.description ?? ""}`)
			: this.allItems;
		// An exact "high" search should beat the previous "xhigh" highlight.
		const exact = query.trim().toLowerCase();
		const selectedValue =
			this.step && filtered.some((item) => item.value === exact) ? exact : this.selectList.getSelectedItem()?.value;
		const newList = this.buildSelectList(filtered, selectedValue);
		this.children[this.selectListChildIndex] = newList;
		this.selectList = newList;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.thinking.save") && this.onSelectAsDefault) {
			const item = this.selectList.getSelectedItem();
			if (item) this.onSelectAsDefault(item.value as ThinkingLevel);
			return;
		}

		const isNav =
			kb.matches(keyData, "tui.select.up") ||
			kb.matches(keyData, "tui.select.down") ||
			kb.matches(keyData, "tui.select.pageUp") ||
			kb.matches(keyData, "tui.select.pageDown") ||
			kb.matches(keyData, "tui.select.confirm") ||
			kb.matches(keyData, "tui.select.cancel");
		if (isNav) {
			this.selectList.handleInput(keyData);
			return;
		}

		// Cursor keys leave the query as it is and must not rebuild the list.
		const previousQuery = this.searchInput.getValue();
		this.searchInput.handleInput(keyData);
		const query = this.searchInput.getValue();
		if (query !== previousQuery) this.applyFilter(query);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
