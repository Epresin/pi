// Keep semantic defaults separate from explicit requests and persisted model selections.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { findSubagentModel, resolveSubagentModel } from "../../src/core/subagents/model-resolver.ts";
import {
	getSubagentConfigPath,
	getTierNote,
	loadSubagentTiersConfig,
	type SubagentTiersConfig,
	saveSubagentTiersConfig,
} from "../../src/core/subagents/model-tiers.ts";

function model(id: string, provider = "test"): Model<"openai-responses"> {
	return {
		id,
		name: id,
		provider,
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
const lite = { ...model("lite"), reasoning: false };
const normal = model("normal");
const large = { ...model("large"), thinkingLevelMap: { max: "max" } };
const other = model("normal", "other");
const nested = model("vendor/neon-2:free", "router");
const remote = model("custom", "remote/provider");
const models = [parent, lite, other, normal, large, nested, remote, model("test/missing", "router")];
const registry = {
	find: (provider: string, id: string) => models.find((m) => m.id === id && m.provider === provider),
	getAvailable: () => models,
};
const config: SubagentTiersConfig = {
	tiers: {
		fast: { model: "test/lite" },
		balanced: { model: "test/normal", effort: "medium" },
		super: { model: "test/large", effort: "max" },
	},
};

function resolve(model?: string, reasoning_effort?: string, tiers = config) {
	return resolveSubagentModel({ model, reasoning_effort }, parent, "low", registry, tiers);
}

describe("subagent model selection", () => {
	it("inherits the parent when balanced is unset, but never substitutes it for other tiers", () => {
		const empty = { tiers: {} };
		for (const name of [undefined, "balanced"]) {
			expect(resolve(name, undefined, empty)).toEqual({ model: parent, thinkingLevel: "low" });
		}
		expect(() => resolve("fast", undefined, empty)).toThrow(/fast.*not configured/);
		expect(() => resolveSubagentModel({}, undefined, "low", registry, empty)).toThrow(/No parent model/);
	});

	it("uses balanced by default and honors each configured model and effort", () => {
		expect(resolve()).toEqual({ model: normal, thinkingLevel: "medium" });
		expect(resolve("balanced")).toEqual(resolve());
		expect(resolve(" FAST ")).toEqual({ model: lite, thinkingLevel: "off" });
		expect(resolve("super")).toEqual({ model: large, thinkingLevel: "max" });
	});

	it("inherits the parent effort when a tier sets only a model", () => {
		expect(resolve("super", undefined, { tiers: { super: { model: "test/large" } } })).toEqual({
			model: large,
			thinkingLevel: "low",
		});
	});

	it("validates overrides, then clamps the selected effort to the model's supported levels", () => {
		expect(resolve("super", " OFF ").thinkingLevel).toBe("off");
		expect(resolve(undefined, "max").thinkingLevel).toBe("high");
		expect(resolve("fast", "high").thinkingLevel).toBe("off");
		expect(() => resolve("fast", "invalid")).toThrow(/Invalid reasoning_effort .*max/);
	});

	it("keeps manual overrides outside the tiers and prefers the parent's provider for a shared ID", () => {
		expect(resolve("normal")).toEqual({ model: normal, thinkingLevel: "low" });
		expect(resolve("other/normal").model).toBe(other);
		expect(resolve("router/vendor/neon-2:free").model).toBe(nested);
		expect(resolve("remote/provider/custom").model).toBe(remote);
		expect(resolve("neon").model).toBe(nested);
		expect(findSubagentModel("normal", undefined, registry)).toBeUndefined();
	});

	it("never substitutes a similar ID or a gateway's namesake for a missing stored model", () => {
		for (const reference of ["norm", "test/norm", "test/missing"]) {
			const tiers = { balanced: { model: reference } };
			expect(findSubagentModel(reference, parent, registry)).toBeUndefined();
			expect(() => resolve(undefined, undefined, { tiers })).toThrow(/balanced.*unavailable/);
		}
		expect(() => resolve("test/missing")).toThrow(/unavailable model/);
	});
});

function configDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-tiers-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("subagent tier configuration", () => {
	it("round-trips shorthand, notes and effort in the agent directory", () => {
		const dir = join(configDir(), "agent");
		const path = getSubagentConfigPath(dir);
		expect(path).toBe(join(dir, "codex-subagents.json"));
		expect(loadSubagentTiersConfig(path)).toEqual({ tiers: {} });
		const tiers = {
			fast: { model: "test/lite" },
			balanced: { model: "test/normal", note: "Routine tasks" },
			super: { model: "test/large", effort: "max", note: "Heavy tasks" },
		} satisfies SubagentTiersConfig["tiers"];
		saveSubagentTiersConfig(path, { tiers });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ tiers: { ...tiers, fast: "test/lite" } });
		expect(loadSubagentTiersConfig(path)).toEqual({ tiers });
		expect(getTierNote("super", tiers.super)).toBe("Heavy tasks");
		expect(getTierNote("fast", tiers.fast)).not.toContain("test/lite");
	});

	it("normalizes effort and ignores invalid fields without dropping the model or note", () => {
		const path = getSubagentConfigPath(configDir());
		const tiers = {
			fast: { model: " test/lite ", effort: " OFF " },
			balanced: { model: "test/normal", effort: "invalid", note: " Routine tasks " },
			super: { model: "test/large", effort: 42 },
		};
		writeFileSync(path, JSON.stringify({ tiers }));
		expect(loadSubagentTiersConfig(path).tiers).toEqual({
			fast: { model: "test/lite", effort: "off" },
			balanced: { model: "test/normal", note: "Routine tasks" },
			super: { model: "test/large" },
		});
	});
});
