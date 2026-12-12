/**
 * Resolve tier aliases (`fast` / `balanced` / `super`) and explicit or fuzzy
 * model references against Pi's model registry.
 */

import type { Model } from "@earendil-works/pi-ai";
import { isSubagentTierKey, type SubagentTierKey, type SubagentTiersConfig } from "./model-tiers.ts";

export interface ModelRegistryLike {
	find(provider: string, modelId: string): Model<any> | undefined;
	getAll(): Model<any>[];
	getAvailable?(): Model<any>[];
}

export function getAvailableModels(registry: ModelRegistryLike): Model<any>[] {
	const available = registry.getAvailable?.();
	return available && available.length > 0 ? available : registry.getAll();
}

function normalizeModelText(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s._/]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function tokenizeModelText(text: string): string[] {
	return normalizeModelText(text)
		.split("-")
		.filter((part) => part.length > 0);
}

/**
 * Compare two model IDs so higher embedded version numbers sort later
 * (e.g., `gpt-6.2-sol` > `gpt-6.1-sol`).
 */
function compareModelVersionPreference(a: string, b: string): number {
	const partsA = a.toLowerCase().match(/\d+|[^\d]+/g) ?? [];
	const partsB = b.toLowerCase().match(/\d+|[^\d]+/g) ?? [];
	const len = Math.max(partsA.length, partsB.length);
	for (let i = 0; i < len; i++) {
		const pa = partsA[i] ?? "";
		const pb = partsB[i] ?? "";
		if (pa === pb) continue;
		const na = /^\d+$/.test(pa) ? Number(pa) : Number.NaN;
		const nb = /^\d+$/.test(pb) ? Number(pb) : Number.NaN;
		if (!Number.isNaN(na) && !Number.isNaN(nb)) {
			if (na !== nb) return na - nb;
		} else {
			return pa.localeCompare(pb);
		}
	}
	return 0;
}

function resolveConcreteModel(
	raw: string,
	parentModel: Model<any> | undefined,
	registry: ModelRegistryLike,
): { ok: true; model: Model<any> | undefined } | { ok: false; error: string } {
	const available = getAvailableModels(registry);

	// 1. Exact "provider/modelId" match
	const slashIdx = raw.indexOf("/");
	if (slashIdx !== -1) {
		const provider = raw.slice(0, slashIdx);
		const modelId = raw.slice(slashIdx + 1);
		const exact = available.find(
			(m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === modelId.toLowerCase(),
		);
		if (exact) return { ok: true, model: exact };
		const direct = registry.find(provider, modelId);
		if (direct) return { ok: true, model: direct };
	}

	// 2. Exact modelId match (prefer same provider as parent)
	const exactIdMatches = available.filter((m) => m.id.toLowerCase() === raw.toLowerCase());
	if (exactIdMatches.length === 1) {
		return { ok: true, model: exactIdMatches[0] };
	}
	if (exactIdMatches.length > 1 && parentModel) {
		const sameProvider = exactIdMatches.find((m) => m.provider === parentModel.provider);
		if (sameProvider) return { ok: true, model: sameProvider };
	}
	if (exactIdMatches.length > 0) {
		return { ok: true, model: exactIdMatches[0] };
	}

	// 3. Fuzzy match (handles punctuation/spaces like "6.2 sol" and prefers higher versions on ties)
	const query = normalizeModelText(raw);
	const queryTokens = tokenizeModelText(raw);
	let best: Model<any> | undefined;
	let bestScore = 0;

	for (const m of available) {
		const id = normalizeModelText(m.id);
		const name = normalizeModelText(m.name ?? m.id);
		const full = normalizeModelText(`${m.provider}/${m.id}`);
		const candidateTokens = new Set([...tokenizeModelText(m.id), ...tokenizeModelText(m.provider)]);

		let score = 0;
		if (id === query || full === query) {
			score = 100;
		} else if (id.includes(query) || full.includes(query)) {
			score = 60 + (query.length / Math.max(1, id.length)) * 30;
		} else if (queryTokens.length > 1 && queryTokens.every((t) => candidateTokens.has(t) || full.includes(t))) {
			score = 55 + (query.length / Math.max(1, id.length)) * 25;
		} else if (name.includes(query)) {
			score = 40 + (query.length / Math.max(1, name.length)) * 20;
		}

		if (parentModel && m.provider === parentModel.provider && score > 0) {
			score += 5;
		}

		if (score > bestScore) {
			bestScore = score;
			best = m;
		} else if (score > 0 && score === bestScore && best) {
			if (compareModelVersionPreference(m.id, best.id) > 0) {
				best = m;
			}
		}
	}

	if (best && bestScore >= 40) {
		return { ok: true, model: best };
	}

	const list = available.map((m) => `${m.provider}/${m.id}`).join(", ");
	return {
		ok: false,
		error: `Unknown or unavailable model "${raw}". Available models: ${list || "(none)"}`,
	};
}

export function resolveModelSelection(
	requested: string | undefined,
	parentModel: Model<any> | undefined,
	registry: ModelRegistryLike,
	tiersConfig?: SubagentTiersConfig,
): { ok: true; model: Model<any> | undefined; resolvedViaTier?: SubagentTierKey } | { ok: false; error: string } {
	const raw = requested?.trim();
	if (!raw) {
		const defaultBalanced = tiersConfig?.tiers.balanced?.model;
		if (defaultBalanced) {
			const res = resolveConcreteModel(defaultBalanced, parentModel, registry);
			if (!res.ok) {
				return {
					ok: false,
					error: `Default subagent tier "balanced" is configured to "${defaultBalanced}", which is unavailable. ${res.error}`,
				};
			}
			return { ok: true, model: res.model, resolvedViaTier: "balanced" };
		}
		return { ok: true, model: parentModel };
	}

	const lower = raw.toLowerCase();
	if (tiersConfig && isSubagentTierKey(lower)) {
		const tierEntry = tiersConfig.tiers[lower];
		if (tierEntry?.model) {
			const res = resolveConcreteModel(tierEntry.model, parentModel, registry);
			if (!res.ok) {
				return {
					ok: false,
					error: `Subagent tier "${lower}" is configured to "${tierEntry.model}", which is unavailable. ${res.error}`,
				};
			}
			return { ok: true, model: res.model, resolvedViaTier: lower };
		}
	}

	return resolveConcreteModel(raw, parentModel, registry);
}
