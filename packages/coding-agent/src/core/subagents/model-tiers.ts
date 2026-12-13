// User-configured subagent tiers live in <agentDir>/codex-subagents.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { stripBom } from "../../utils/text.ts";
import { THINKING_LEVEL_OPTIONS } from "../defaults.ts";

export const SUBAGENT_TIER_KEYS = ["fast", "balanced", "super"] as const;
export type SubagentTierKey = (typeof SUBAGENT_TIER_KEYS)[number];

export interface SubagentTierEntry {
	model: string;
	effort?: ThinkingLevel;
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
	return SUBAGENT_TIER_KEYS.some((key) => key === value);
}

/** Keep the tool description independent of model IDs and effort settings. */
export function getTierNote(tier: SubagentTierKey, entry?: SubagentTierEntry): string {
	return entry?.note?.trim() || TIER_DEFAULTS[tier].note;
}

export function parseSubagentEffort(value: string): ThinkingLevel | undefined {
	const normalized = value.trim().toLowerCase();
	return THINKING_LEVEL_OPTIONS.find((level) => level === normalized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accept both a model string and an object with optional effort and note. */
export function loadSubagentTiersConfig(configPath: string): SubagentTiersConfig {
	const tiers: SubagentTiersConfig["tiers"] = {};
	if (!existsSync(configPath)) return { tiers };
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(readFileSync(configPath, "utf8")));
	} catch {
		return { tiers };
	}
	if (!isRecord(parsed) || !isRecord(parsed.tiers)) return { tiers };
	for (const key of SUBAGENT_TIER_KEYS) {
		const value = parsed.tiers[key];
		const entry = typeof value === "string" ? { model: value } : value;
		if (!isRecord(entry) || typeof entry.model !== "string" || !entry.model.trim()) continue;
		const effort = typeof entry.effort === "string" ? parseSubagentEffort(entry.effort) : undefined;
		const note = typeof entry.note === "string" ? entry.note.trim() : undefined;
		tiers[key] = { model: entry.model.trim(), ...(effort && { effort }), ...(note && { note }) };
	}
	return { tiers };
}

export function saveSubagentTiersConfig(configPath: string, config: SubagentTiersConfig): void {
	const tiers: Partial<Record<SubagentTierKey, string | SubagentTierEntry>> = {};
	for (const key of SUBAGENT_TIER_KEYS) {
		const entry = config.tiers[key];
		if (!entry?.model.trim()) continue;
		const model = entry.model.trim();
		const note = entry.note?.trim() || undefined;
		tiers[key] = note || entry.effort ? { model, effort: entry.effort, note } : model;
	}
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, `${JSON.stringify({ tiers }, null, 2)}\n`);
}
