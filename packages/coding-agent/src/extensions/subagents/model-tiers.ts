/**
 * Static user-configured subagent model tiers (`fast`, `balanced`, `super`).
 *
 * Stored in `<agentDir>/codex-subagents.json`. Tier descriptions exposed to the
 * LLM are purely semantic and never leak concrete model IDs or touch the live
 * model registry, keeping tool definitions prompt-cache stable.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SUBAGENT_TIER_KEYS = ["fast", "balanced", "super"] as const;
export type SubagentTierKey = (typeof SUBAGENT_TIER_KEYS)[number];

export interface SubagentTierEntry {
	model: string;
	note?: string;
}

export interface SubagentTiersConfig {
	tiers: Partial<Record<SubagentTierKey, SubagentTierEntry>>;
}

export const TIER_DEFAULTS: Record<SubagentTierKey, { label: string; note: string }> = {
	fast: {
		label: "fast",
		note: "Lightweight fast model for quick search, reading, or mechanical subtasks.",
	},
	balanced: {
		label: "balanced",
		note: "Default general-purpose workhorse model for routine coding, edits, and tool-heavy tasks.",
	},
	super: {
		label: "super",
		note: "Heavyweight reasoning model for complex architecture, hard debugging, or deep audits.",
	},
};

export const SUBAGENT_CONFIG_FILENAME = "codex-subagents.json";

export function getSubagentConfigPath(agentDir: string): string {
	return join(agentDir, SUBAGENT_CONFIG_FILENAME);
}

export function isSubagentTierKey(value: string): value is SubagentTierKey {
	return (SUBAGENT_TIER_KEYS as readonly string[]).includes(value);
}

export function getTierNote(tier: SubagentTierKey, entry?: SubagentTierEntry): string {
	const custom = entry?.note?.trim();
	return custom || TIER_DEFAULTS[tier].note;
}

export function loadSubagentTiersConfig(configPath: string): SubagentTiersConfig {
	if (!existsSync(configPath)) {
		return { tiers: {} };
	}
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return { tiers: {} };
		const tiersObj = (raw as { tiers?: unknown }).tiers;
		if (!tiersObj || typeof tiersObj !== "object") return { tiers: {} };

		const tiers: Partial<Record<SubagentTierKey, SubagentTierEntry>> = {};
		for (const key of SUBAGENT_TIER_KEYS) {
			const val = (tiersObj as Record<string, unknown>)[key];
			if (typeof val === "string" && val.trim()) {
				tiers[key] = { model: val.trim() };
			} else if (val && typeof val === "object") {
				const model = (val as { model?: unknown }).model;
				const note = (val as { note?: unknown }).note;
				if (typeof model === "string" && model.trim()) {
					tiers[key] = {
						model: model.trim(),
						...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}),
					};
				}
			}
		}
		return { tiers };
	} catch {
		return { tiers: {} };
	}
}

export function saveSubagentTiersConfig(configPath: string, config: SubagentTiersConfig): void {
	const dir = dirname(configPath);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	const serializedTiers: Record<string, string | { model: string; note: string }> = {};
	for (const key of SUBAGENT_TIER_KEYS) {
		const entry = config.tiers[key];
		if (!entry?.model?.trim()) continue;
		const model = entry.model.trim();
		const note = entry.note?.trim();
		serializedTiers[key] = note ? { model, note } : model;
	}
	const payload = { tiers: serializedTiers };
	writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}
