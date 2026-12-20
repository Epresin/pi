// Resolve a model once per conversation. Only user-supplied references may use fuzzy matching.
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "../agent-session.ts";
import { DEFAULT_THINKING_LEVEL } from "../defaults.ts";
import { resolveUniqueModelReference } from "../model-resolver.ts";
import type { ModelRuntime } from "../model-runtime.ts";
import type { SettingsManager, SubagentModelSetting, SubagentTier } from "../settings-manager.ts";
import type { Child } from "./child.ts";

export const SUBAGENT_TIERS = ["fast", "balanced", "super"] as const satisfies readonly SubagentTier[];
export const TIER_PURPOSE = {
	fast: "quick searches and lightweight tasks",
	balanced: "general work",
	super: "complex reasoning and deep reviews",
} satisfies Record<SubagentTier, string>;

/** Saved selections are exact. A similarly named model or a different provider is not a replacement. */
export function findTierModel(runtime: ModelRuntime, choice: Exclude<SubagentModelSetting, "inherit" | null>) {
	return runtime.getAvailableSnapshot().find((item) => item.provider === choice.provider && item.id === choice.model);
}

/** An explicitly named model uses its own default, not the parent's live effort. */
export function defaultSubagentLevel(settings: SettingsManager, model: Model<Api>) {
	return clampThinkingLevel(
		model,
		settings.getModelThinkingLevel(model.provider, model.id) ??
			settings.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL,
	);
}

/** Return a fresh task key even for two simultaneous launches of the same preset. */
export function createChild(parent: AgentSession, requested = "balanced"): Child {
	const reference = requested.trim();
	if (!reference) throw new Error("A non-empty subagent model is required");
	const key = reference.toLowerCase();
	const tier = SUBAGENT_TIERS.find((name) => name === key);
	if (tier) {
		const choice = parent.settingsManager.getSubagentModel(tier);
		if (choice === null) throw new Error(`Subagent tier "${tier}" is not configured. See /subagent-model.`);
		if (choice === "inherit") {
			const model = parent.model;
			if (!model) throw new Error("No parent model selected");
			return { provider: model.provider, model: model.id, thinkingLevel: parent.thinkingLevel };
		}
		const model = findTierModel(parent.modelRuntime, choice);
		if (!model) throw new Error(`Subagent model unavailable for "${tier}": ${choice.provider}/${choice.model}`);
		return { ...choice, thinkingLevel: clampThinkingLevel(model, choice.thinkingLevel) };
	}
	if (SUBAGENT_TIERS.some((name) => key.startsWith(`${name}:`))) {
		throw new Error("A subagent tier already specifies its thinking level. Use the tier without a suffix.");
	}

	const match = resolveUniqueModelReference(reference, parent.modelRuntime.getAvailableSnapshot());
	if (match.status === "not-found") throw new Error(`Unknown or unavailable subagent model "${reference}".`);
	if (match.status === "ambiguous") {
		const choices = match.candidates.map(({ provider, id }) => `${provider}/${id}`).sort();
		const more = choices.length > 10 ? `\n… and ${choices.length - 10} more` : "";
		throw new Error(
			`Ambiguous subagent model "${reference}". Use provider/id:\n${choices.slice(0, 10).join("\n")}${more}`,
		);
	}
	const { model, thinkingLevel } = match;
	return {
		provider: model.provider,
		model: model.id,
		thinkingLevel:
			thinkingLevel === undefined
				? defaultSubagentLevel(parent.settingsManager, model)
				: clampThinkingLevel(model, thinkingLevel),
	};
}
