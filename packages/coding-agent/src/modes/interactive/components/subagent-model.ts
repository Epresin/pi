// /subagent-model edits user presets, never the live session or the startup model.
import { clampThinkingLevel, modelsAreEqual } from "@earendil-works/pi-ai";
import { Container, type SettingItem, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { ExtensionCommandContext } from "../../../core/extensions/types.ts";
import type { SubagentModelSetting } from "../../../core/settings-manager.ts";
import { defaultSubagentLevel, findTierModel, SUBAGENT_TIERS, TIER_PURPOSE } from "../../../core/subagents/models.ts";
import { getSettingsListTheme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { ModelEffortSelector } from "./model-effort-selector.ts";

export async function openSubagentModelSelector(
	ctx: ExtensionCommandContext,
	{ settingsManager, modelRuntime }: Pick<AgentSession, "settingsManager" | "modelRuntime">,
): Promise<void> {
	const tierLabel = (choice: SubagentModelSetting) => {
		if (choice === null) return "Not configured";
		if (choice === "inherit") return "Inherit parent";
		const status = findTierModel(modelRuntime, choice) ? "" : " [unavailable]";
		return `${choice.provider}/${choice.model} · ${choice.thinkingLevel}${status}`;
	};
	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		let picker: ModelEffortSelector | undefined;
		let focused = false;
		const heading = new Text("", 0, 0);
		const items: SettingItem[] = SUBAGENT_TIERS.map((tier) => ({
			id: tier,
			label: tier,
			description: `Use for ${TIER_PURPOSE[tier]}.`,
			currentValue: tierLabel(settingsManager.getSubagentModel(tier)),
			submenu: (_, close) => {
				const current = settingsManager.getSubagentModel(tier);
				const fixed = current && current !== "inherit" ? current : undefined;
				const currentModel = fixed && findTierModel(modelRuntime, fixed);
				const back = (choice?: SubagentModelSetting) => {
					if (choice !== undefined) settingsManager.setSubagentModel(tier, choice);
					picker = undefined;
					close(tierLabel(choice === undefined ? current : choice));
					tui.requestRender();
				};
				heading.setText(theme.bold(theme.fg("accent", ` Subagent model · ${tier}`)));
				picker = new ModelEffortSelector(tui, {
					modelRuntime,
					currentModel,
					currentLevel: fixed?.thinkingLevel,
					actions: [
						{
							label: "Inherit parent",
							description: "Use the parent model and thinking level when starting a new conversation.",
							current: current === "inherit",
							onSelect: () => back("inherit"),
						},
						{
							label: "Not configured",
							description:
								tier === "balanced"
									? "Require an explicit model or tier for new conversations."
									: "Disable this tier.",
							current: current === null,
							onSelect: () => back(null),
						},
					],
					getInitialLevel: (model) =>
						fixed && modelsAreEqual(currentModel, model)
							? clampThinkingLevel(model, fixed.thinkingLevel)
							: defaultSubagentLevel(settingsManager, model),
					onSelect: ({ model, thinkingLevel }) =>
						back({ provider: model.provider, model: model.id, thinkingLevel }),
					onCancel: back,
				});
				picker.focused = focused;
				return picker;
			},
		}));
		const list = new SettingsList(items, items.length, getSettingsListTheme(), () => {}, done);
		const menu = new Container();
		menu.addChild(new DynamicBorder());
		menu.addChild(new Text(theme.bold(theme.fg("accent", " Subagent models")), 0, 0));
		menu.addChild(
			new Text(theme.fg("muted", " Default tier: balanced · Changes apply to new conversations only."), 0, 0),
		);
		menu.addChild(new Spacer(1));
		menu.addChild(list);
		menu.addChild(new DynamicBorder());
		return {
			capturesViewportInput: true,
			get focused() {
				return focused;
			},
			set focused(value: boolean) {
				focused = value;
				if (picker) picker.focused = value;
			},
			render: (width) => (picker ? [...heading.render(width), ...picker.render(width)] : menu.render(width)),
			invalidate: () => menu.invalidate(),
			handleInput: (data) => list.handleInput(data),
			dispose: () => picker?.dispose(),
		};
	});
}
