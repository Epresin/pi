// Configure each subagent tier with the same model and effort picker as /model.
import { Container, type SettingItem, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";
import { getSessionScope } from "../../core/agent-session.ts";
import type { ExtensionCommandContext } from "../../core/extensions/types.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { ModelEffortSelector } from "../../modes/interactive/components/model-effort-selector.ts";
import { getSettingsListTheme } from "../../modes/interactive/theme/theme.ts";
import { resolveModelSelection } from "./model-resolver.ts";
import { getTierNote, SUBAGENT_TIER_KEYS, type SubagentTierEntry } from "./model-tiers.ts";
import type { CodexSubagentRuntime } from "./runtime.ts";

function tierLabel(entry: SubagentTierEntry | undefined): string {
	return entry ? `${entry.model} · ${entry.effort ?? "inherit"}` : "(not set)";
}

export async function openSubagentModelsSelector(
	ctx: ExtensionCommandContext,
	runtime: CodexSubagentRuntime,
): Promise<void> {
	if (!ctx.hasUI) return;
	const { session } = getSessionScope(ctx.modelRegistry);
	runtime.reloadTiersConfig();

	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		const root = new Container();
		root.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		root.addChild(new Text(theme.bold(theme.fg("accent", " Subagent Model Tiers")), 0, 0));
		root.addChild(
			new Text(
				theme.fg("muted", " Default: balanced (parent model if unset) · inherit uses the parent effort"),
				0,
				0,
			),
		);
		root.addChild(new Spacer(1));

		let picker: ModelEffortSelector | undefined;
		let focused = false;
		const items: SettingItem[] = SUBAGENT_TIER_KEYS.map((tier) => {
			const entry = runtime.getTiersConfig().tiers[tier];
			return {
				id: tier,
				label: tier,
				description: getTierNote(tier, entry),
				currentValue: tierLabel(entry),
				submenu: (_, close) => {
					const current = runtime.getTiersConfig().tiers[tier];
					const resolved = current && resolveModelSelection(current.model, ctx.model, ctx.modelRegistry);
					const back = (label?: string) => {
						picker = undefined;
						close(label);
						tui.requestRender();
					};
					picker = new ModelEffortSelector(
						tui,
						session,
						{
							kind: "tier",
							name: tier,
							model: resolved?.ok ? resolved.model : undefined,
							effort: current?.effort,
							onSelect(model, effort) {
								const updated = runtime.setTierModel(tier, model && `${model.provider}/${model.id}`, effort);
								back(tierLabel(updated.tiers[tier]));
							},
						},
						back,
					);
					picker.focused = focused;
					return picker;
				},
			};
		});

		// Only the picker has the structured model/effort pair. Never parse the display label.
		const list = new SettingsList(items, items.length, getSettingsListTheme(), () => {}, done);
		root.addChild(list);
		root.addChild(new Spacer(1));
		root.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

		return {
			capturesViewportInput: true,
			get focused() {
				return focused;
			},
			set focused(value: boolean) {
				focused = value;
				if (picker) picker.focused = value;
			},
			render: (width: number) => (picker ?? root).render(width),
			invalidate: () => root.invalidate(),
			handleInput: (data: string) => list.handleInput(data),
			dispose: () => picker?.dispose(),
		};
	});
}
