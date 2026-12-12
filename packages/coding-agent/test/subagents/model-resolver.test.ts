// Keep semantic defaults separate from the user's explicit model selection.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { formatModelTiersPrompt } from "../../src/extensions/subagents/envelope.ts";
import { resolveModelSelection } from "../../src/extensions/subagents/model-resolver.ts";
import { loadSubagentTiersConfig, saveSubagentTiersConfig } from "../../src/extensions/subagents/model-tiers.ts";

function model(id: string): Model<"openai-responses"> {
	return {
		id,
		name: id,
		provider: "test",
		api: "openai-responses",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32000,
		maxTokens: 1024,
	};
}

const parent = model("parent");
const neon = model("neon-2");
const models = [parent, neon, model("normal"), model("lite"), model("large")];
const registry = {
	find: (provider: string, id: string) => models.find((m) => m.id === id && m.provider === provider),
	getAll: () => models,
};
const config = {
	tiers: { balanced: { model: "test/normal" }, fast: { model: "test/lite" }, super: { model: "test/large" } },
};

describe("subagent models", () => {
	it("uses the parent without a configured default", () => {
		expect(resolveModelSelection(undefined, parent, registry, { tiers: {} })).toEqual({ ok: true, model: parent });
	});
	it("uses balanced by default and resolves each semantic tier", () => {
		expect(resolveModelSelection(undefined, parent, registry, config)).toEqual({
			ok: true,
			model: models[2],
			resolvedViaTier: "balanced",
		});
		for (const [tier, entry] of Object.entries(config.tiers)) {
			expect(resolveModelSelection(tier, parent, registry, config)).toMatchObject({
				ok: true,
				model: { id: entry.model.split("/")[1] },
				resolvedViaTier: tier,
			});
		}
	});
	it("keeps manual exact and fuzzy overrides outside the tiers", () => {
		for (const name of ["test/neon-2", "neon-2", "neon"])
			expect(resolveModelSelection(name, parent, registry, config)).toEqual({ ok: true, model: neon });
	});
	it("persists the mapping without putting provider IDs in tool descriptions", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tiers-"));
		try {
			const path = join(dir, "tiers.json");
			saveSubagentTiersConfig(path, config);
			const actual = loadSubagentTiersConfig(path);
			expect(actual).toEqual(config);
			expect(formatModelTiersPrompt(actual)).not.toContain("test/");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
