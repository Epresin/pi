// Resolve subagent model and effort once so resumed tasks can keep the concrete selection.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import { THINKING_LEVEL_OPTIONS } from "../defaults.ts";
import type { ModelRegistry } from "../model-registry.ts";
import { resolveModelReference } from "../model-resolver.ts";
import { isSubagentTierKey, parseSubagentEffort, type SubagentTiersConfig } from "./model-tiers.ts";

type Registry = Pick<ModelRegistry, "find" | "getAvailable">;

/** Default to balanced, then inherit the parent's model only if balanced is unset. */
export function resolveSubagentModel(
	input: { model?: string; reasoning_effort?: string },
	parentModel: Model<Api> | undefined,
	parentEffort: ThinkingLevel,
	registry: Registry,
	config: SubagentTiersConfig,
): { model: Model<Api>; thinkingLevel: ThinkingLevel } {
	const requested = input.model?.trim() || "balanced";
	const key = requested.toLowerCase();
	const tier = isSubagentTierKey(key) ? key : undefined;
	const entry = tier && config.tiers[tier];
	if (tier && !entry && tier !== "balanced") {
		throw new Error(`Subagent tier "${tier}" is not configured.`);
	}
	const reference = tier ? entry?.model : requested;
	const model =
		reference === undefined
			? parentModel
			: findSubagentModel(reference, parentModel, registry, tier ? "exact" : "fuzzy");
	if (!model) {
		if (!reference) throw new Error("No parent model to inherit for the balanced subagent tier.");
		if (tier) throw new Error(`Subagent tier "${tier}" is configured to "${reference}", which is unavailable.`);
		throw new Error(`Unknown or unavailable model "${reference}". Use provider/id to select a specific model.`);
	}

	let effort = entry?.effort ?? parentEffort;
	const override = input.reasoning_effort?.trim();
	if (override) {
		const level = parseSubagentEffort(override);
		if (!level) {
			throw new Error(
				`Invalid reasoning_effort "${override}": expected one of ${THINKING_LEVEL_OPTIONS.join(", ")}.`,
			);
		}
		effort = level;
	}
	return { model, thinkingLevel: clampThinkingLevel(model, effort) };
}

/** Stored models and provider/id requests must never resolve to a similar model or another provider. */
export function findSubagentModel(
	requested: string,
	parentModel: Model<Api> | undefined,
	registry: Registry,
	match: "exact" | "fuzzy" = "exact",
): Model<Api> | undefined {
	const text = requested.trim();
	const slash = text.indexOf("/");
	if (slash !== -1) {
		const direct = registry.find(text.slice(0, slash), text.slice(slash + 1));
		if (direct) return direct;
		// Provider IDs can themselves contain slashes.
		const key = text.toLowerCase();
		const available = registry.getAvailable();
		return available.find(
			({ provider, id }) =>
				key[provider.length] === "/" &&
				key.startsWith(provider.toLowerCase()) &&
				key.slice(provider.length + 1) === id.toLowerCase(),
		);
	}
	const result = resolveModelReference(
		{ text, thinkingSuffix: "none", fuzzy: match === "fuzzy" },
		registry.getAvailable(),
		(provider) => provider === parentModel?.provider,
	);
	return result.status === "resolved" ? result.model : undefined;
}
