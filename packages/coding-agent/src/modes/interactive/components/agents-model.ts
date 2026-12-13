// /agents-model shares the /model picker without changing the parent session's model or effort.
import { Container, type SettingItem, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { ExtensionCommandContext } from "../../../core/extensions/types.ts";
import type { SubagentManager } from "../../../core/subagents/manager.ts";
import { findSubagentModel } from "../../../core/subagents/model-resolver.ts";
import { getTierNote, SUBAGENT_TIER_KEYS, type SubagentTierEntry } from "../../../core/subagents/model-tiers.ts";
import { getSettingsListTheme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { ModelEffortSelector } from "./model-effort-selector.ts";

export async function openSubagentModelsSelector(
	ctx: ExtensionCommandContext,
	session: AgentSession,
	manager: Pick<SubagentManager, "getTiersConfig" | "setTierModel">,
): Promise<void> {
	if (!ctx.hasUI) return;
	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		const root = new Container();
		root.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		root.addChild(new Text(theme.bold(theme.fg("accent", " Subagent Model Tiers")), 0, 0));
		root.addChild(
			new Text(
				theme.fg("muted", " Default: balanced (parent model if unset) · inherit uses the parent effort"),
				0,
				0,
			),
		);
		root.addChild(new Spacer(1));

		// getTiersConfig reads the settings file. Refresh this snapshot only after a save.
		let { tiers } = manager.getTiersConfig();
		let picker: ModelEffortSelector | undefined;
		let focused = false;
		const items: SettingItem[] = SUBAGENT_TIER_KEYS.map((tier) => ({
			id: tier,
			label: tier,
			get description() {
				return getTierNote(tier, tiers[tier]);
			},
			currentValue: tierLabel(tiers[tier]),
			submenu: (_, close) => {
				const current = tiers[tier];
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
						model: current && findSubagentModel(current.model, ctx.model, ctx.modelRegistry),
						effort: current?.effort,
						onSelect(model, effort) {
							try {
								const id = model && `${model.provider}/${model.id}`;
								tiers = manager.setTierModel(tier, id, effort).tiers;
							} catch (error) {
								const message = error instanceof Error ? error.message : String(error);
								ctx.ui.notify(`Could not save ${tier} tier: ${message}`, "error");
								return back();
							}
							back(tierLabel(tiers[tier]));
						},
					},
					back,
				);
				picker.focused = focused;
				return picker;
			},
		}));

		// The picker saves the structured model/effort pair; never parse the list's display label.
		const list = new SettingsList(items, items.length, getSettingsListTheme(), () => {}, done);
		root.addChild(list);
		root.addChild(new Spacer(1));
		root.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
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

function tierLabel(entry: SubagentTierEntry | undefined): string {
	return entry ? `${entry.model} · ${entry.effort ?? "inherit"}` : "(not set)";
}
