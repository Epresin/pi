/**
 * Native Pi-style `/subagent-models` tier selector.
 */

import type { ExtensionCommandContext } from "../../core/extensions/types.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { getSelectListTheme, getSettingsListTheme, type Theme } from "../../modes/interactive/theme/theme.ts";
import {
	Container,
	fuzzyFilter,
	getKeybindings,
	Input,
	type SelectItem,
	SelectList,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { getAvailableModels } from "./model-resolver.ts";
import { getTierNote, SUBAGENT_TIER_KEYS, type SubagentTierKey } from "./model-tiers.ts";
import type { CodexSubagentRuntime } from "./runtime.ts";

const UNSET_DISPLAY = "(not set)";

class SearchableModelSubmenu extends Container {
	private readonly allOptions: SelectItem[];
	private readonly searchInput: Input;
	private selectList: SelectList;
	private readonly listChildIndex: number;
	private readonly onSelectCb: (value: string) => void;
	private readonly onCancelCb: () => void;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		theme: Theme,
		onSelect: (value: string) => void,
		onCancel: () => void,
	) {
		super();
		this.allOptions = options;
		this.onSelectCb = onSelect;
		this.onCancelCb = onCancel;

		this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
		this.addChild(new Text(theme.fg("muted", description), 0, 0));
		this.addChild(new Spacer(1));

		this.searchInput = new Input();
		this.searchInput.onSubmit = () => {
			this.selectList.handleInput("\r");
		};
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.selectList = this.buildList(options, currentValue);
		this.listChildIndex = this.children.length;
		this.addChild(this.selectList);

		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  Type to filter · Enter to select · Esc to go back"), 0, 0));
	}

	private buildList(options: SelectItem[], preselect: string): SelectList {
		const list = new SelectList(options, Math.min(Math.max(options.length, 1), 10), getSelectListTheme(), {
			minPrimaryColumnWidth: 16,
			maxPrimaryColumnWidth: 46,
		});
		const idx = options.findIndex((o) => o.value === preselect);
		if (idx !== -1) list.setSelectedIndex(idx);
		list.onSelect = (item) => this.onSelectCb(item.value);
		list.onCancel = () => this.onCancelCb();
		return list;
	}

	private applyFilter(query: string): void {
		const filtered = query
			? fuzzyFilter(this.allOptions, query, (item) => `${item.label} ${item.description ?? ""}`)
			: this.allOptions;
		const nextList = this.buildList(filtered, "");
		this.children[this.listChildIndex] = nextList;
		this.selectList = nextList;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isNav =
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.pageUp") ||
			kb.matches(data, "tui.select.pageDown") ||
			kb.matches(data, "tui.select.confirm") ||
			kb.matches(data, "tui.select.cancel");
		if (isNav) {
			this.selectList.handleInput(data);
			return;
		}
		const prev = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		const next = this.searchInput.getValue();
		if (next !== prev) {
			this.applyFilter(next);
		}
	}
}

export async function openSubagentModelsSelector(
	ctx: ExtensionCommandContext,
	runtime: CodexSubagentRuntime,
): Promise<void> {
	if (!ctx.hasUI) return;

	const models = getAvailableModels(ctx.modelRegistry);
	const tiersConfig = runtime.reloadTiersConfig();

	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		const root = new Container();
		root.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		root.addChild(new Text(` ${theme.bold(theme.fg("accent", "Subagent Model Tiers"))}`, 0, 0));
		root.addChild(
			new Text(
				` ${theme.fg("muted", "Default when model omitted: balanced (falls back to parent if unset) · Enter to assign · Esc to close")}`,
				0,
				0,
			),
		);
		root.addChild(new Spacer(1));

		const items: SettingItem[] = SUBAGENT_TIER_KEYS.map((tier: SubagentTierKey) => {
			const entry = tiersConfig.tiers[tier];
			const note = getTierNote(tier, entry);
			return {
				id: tier,
				label: tier,
				description: note,
				currentValue: entry?.model ?? UNSET_DISPLAY,
				submenu: (currentValue, closeSubmenu) => {
					const options: SelectItem[] = [
						{
							value: UNSET_DISPLAY,
							label: UNSET_DISPLAY,
							description: "Disable this tier (omit from spawn_agent prompt)",
						},
						...models.map((m) => {
							const fullId = `${m.provider}/${m.id}`;
							const isCurrent = fullId === currentValue;
							const meta: string[] = [m.provider];
							if (m.contextWindow) meta.push(`${Math.round(m.contextWindow / 1000)}k`);
							if (m.reasoning) meta.push("reasoning");
							return {
								value: fullId,
								label: isCurrent ? `${m.id} ✓` : m.id,
								description: meta.join(" · "),
							};
						}),
					];
					return new SearchableModelSubmenu(
						`Select model for tier: ${tier}`,
						note,
						options,
						currentValue,
						theme,
						(selected) => {
							closeSubmenu(selected);
							tui.requestRender();
						},
						() => {
							closeSubmenu();
							tui.requestRender();
						},
					);
				},
			};
		});

		const settingsList = new SettingsList(
			items,
			SUBAGENT_TIER_KEYS.length,
			getSettingsListTheme(),
			(id, newValue) => {
				const tier = id as SubagentTierKey;
				runtime.setTierModel(tier, newValue === UNSET_DISPLAY ? undefined : newValue);
				tui.requestRender();
			},
			() => done(),
		);
		root.addChild(settingsList);
		root.addChild(new Spacer(1));
		root.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

		return {
			render: (width: number) => root.render(width),
			invalidate: () => root.invalidate(),
			handleInput: (data: string) => {
				settingsList.handleInput(data);
				tui.requestRender();
			},
		};
	});
}
