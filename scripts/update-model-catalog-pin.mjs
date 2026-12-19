#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hydrateModelCatalog } from "../packages/ai/scripts/hydrate-model-catalog.ts";
import { readModelDataProviderIds } from "../packages/ai/scripts/model-data.ts";

// Request the typed catalog; its bytes are what a revision hashes.
const MODEL_TYPES = "types=chat,image,classifier";
const REVISION_RE = /^sha256-[0-9a-f]{64}$/;

function sha256(bytes) {
	return `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Read only the bundled model data of a pi-ai release, never install or execute its code. */
export function readBuiltinModels(dataDir) {
	const builtin = {};
	for (const file of readdirSync(dataDir)) {
		if (!file.endsWith(".json") || file === ".manifest.json") continue;
		const groups = JSON.parse(readFileSync(join(dataDir, file), "utf8"));
		builtin[file.slice(0, -".json".length)] = Object.values(groups).flatMap((group) => Object.values(group));
	}
	return builtin;
}

/** A tag's pi.dev pin can predate its last catalog changes. Pin the published pi-ai tarball in that case. */
async function readCatalog(root, { revision, piAiVersion }, localFile) {
	if (typeof revision !== "string" || !REVISION_RE.test(revision)) throw new Error("Invalid model catalog pin");
	let url = `https://pi.dev/api/models/revisions/${revision}?${MODEL_TYPES}`;
	if (piAiVersion !== undefined) {
		const { version } = JSON.parse(readFileSync(join(root, "packages/ai/package.json"), "utf8"));
		if (typeof piAiVersion !== "string" || piAiVersion !== version || !/^\d+\.\d+\.\d+$/.test(piAiVersion)) {
			throw new Error(`Expected a pi-ai ${version} catalog, got ${piAiVersion}`);
		}
		url = `https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${piAiVersion}.tgz`;
	}
	let bytes;
	if (localFile !== undefined) {
		// Nix has fetched this exact artifact outside the offline build.
		bytes = readFileSync(localFile);
	} else {
		const response = await fetch(url);
		if (!response.ok) throw new Error(`Catalog revision ${revision} is unavailable: HTTP ${response.status}`);
		bytes = Buffer.from(await response.arrayBuffer());
	}
	if (sha256(bytes) !== revision) throw new Error(`Catalog revision ${revision} does not match its content`);
	if (piAiVersion === undefined) return bytes;
	const directory = mkdtempSync(join(tmpdir(), "pi-ai-catalog-"));
	try {
		execFileSync("tar", ["-xzf", "-", "-C", directory, "package/dist/providers/data"], { input: bytes });
		return Buffer.from(JSON.stringify(readBuiltinModels(join(directory, "package/dist/providers/data"))));
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Discover the newest published catalog. It is generated from main, which is
 * what this checkout builds. Do not send `pi-version`: on main it is the last
 * released version, and pi.dev answers it with the catalog for released
 * clients, which predates any `MINIMUM_PI_VERSION` bump main depends on.
 */
async function fetchLiveCatalog() {
	const response = await fetch(`https://pi.dev/api/models?${MODEL_TYPES}`);
	if (!response.ok) throw new Error(`Catalog discovery failed: HTTP ${response.status}`);
	const revision = response.headers.get("x-pi-model-catalog-revision");
	if (typeof revision !== "string" || !REVISION_RE.test(revision)) {
		throw new Error("Catalog discovery returned an invalid or missing revision");
	}
	if (sha256(Buffer.from(await response.arrayBuffer())) !== revision) {
		throw new Error("Catalog discovery body does not match its revision");
	}
	return revision;
}

/**
 * Return the `provider/type/api` model groups the catalog provides for this
 * checkout's providers. The generated `*.models.ts` types are derived from the
 * data, which is grouped by API, so code only type-checks when the catalog has
 * the same groups as main: e.g. OPENCODE_CLASSIFIER_MODELS needs opencode
 * classifier models, and a provider factory returning
 * `Provider<"openai-completions">` fails when its models use another API.
 */
function modelApiGroups(root, bytes) {
	const catalog = JSON.parse(bytes.toString("utf8"));
	const groups = new Set();
	for (const provider of readModelDataProviderIds(join(root, "packages/ai"))) {
		for (const model of catalog[provider] ?? []) groups.add(`${provider}/${model.type}/${model.api}`);
	}
	return groups;
}

/** Hydrate the checkout's model data from catalog bytes, as the Nix build does. */
export function hydrateModelCatalogBytes(root, bytes, options = {}) {
	const directory = mkdtempSync(join(tmpdir(), "pi-model-catalog-pin-"));
	try {
		const catalogPath = join(directory, "models.all.json");
		writeFileSync(catalogPath, bytes);
		hydrateModelCatalog(join(root, "packages/ai"), catalogPath, options);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** Return why the catalog cannot hydrate this checkout, or undefined if it can. */
function hydrationProblem(root, bytes) {
	try {
		hydrateModelCatalogBytes(root, bytes, { validateOnly: true });
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Build CI and EPI packages against the same verified revision as the checkout's Nix build. */
export async function hydratePinnedCatalog(root, localFile) {
	const pinPath = join(root, "nix/model-catalog.json");
	const pin = JSON.parse(readFileSync(pinPath, "utf8"));
	hydrateModelCatalogBytes(root, await readCatalog(root, pin, localFile));
	return pin.revision;
}

/**
 * Pin the live model catalog for Nix builds. With `ifStale`, keep the current
 * pin while it still hydrates this checkout and has the same model groups as
 * the live catalog for the checkout's providers. Returns the pinned revision
 * and its catalog bytes.
 */
export async function updateModelCatalogPin(root, { ifStale = false } = {}) {
	const pinPath = join(root, "nix/model-catalog.json");
	const pin = JSON.parse(readFileSync(pinPath, "utf8"));
	const current = pin.revision;
	let currentBytes;
	if (ifStale) {
		currentBytes = await readCatalog(root, pin);
		const problem = hydrationProblem(root, currentBytes);
		if (problem) {
			console.error(`Pinned model catalog is stale: ${problem}`);
			currentBytes = undefined;
		}
	}

	const revision = await fetchLiveCatalog();
	// Do not record a pin until its immutable URL serves a catalog this checkout can build with.
	const bytes = await readCatalog(root, { revision });
	if (currentBytes) {
		// The live catalog is generated from main. Main's code may depend on a model
		// group the pin lacks, e.g. after a provider gained classifier models or
		// switched APIs.
		const pinned = modelApiGroups(root, currentBytes);
		const live = modelApiGroups(root, bytes);
		const missing = [...live].filter((group) => !pinned.has(group)).sort();
		const extra = [...pinned].filter((group) => !live.has(group)).sort();
		if (missing.length === 0 && extra.length === 0) return { revision: current, updated: false, bytes: currentBytes };
		const differences = [
			missing.length > 0 ? `missing ${missing.join(", ")}` : "",
			extra.length > 0 ? `extra ${extra.join(", ")}` : "",
		].filter(Boolean);
		console.error(`Pinned model catalog is stale: model groups differ (${differences.join("; ")})`);
	}
	const problem = hydrationProblem(root, bytes);
	if (problem) throw new Error(`Live model catalog ${revision} cannot hydrate this checkout: ${problem}`);
	writeFileSync(pinPath, `${JSON.stringify({ revision }, null, 2)}\n`);
	return { revision, updated: revision !== current, bytes };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const args = process.argv.slice(2);
	const root = join(dirname(fileURLToPath(import.meta.url)), "..");
	if (args[0] === "--hydrate-only" && args.length <= 2) {
		console.log(`Hydrated model catalog ${await hydratePinnedCatalog(root, args[1])}`);
	} else if (args.length === 0 || (args.length === 1 && args[0] === "--if-stale")) {
		const { revision, updated } = await updateModelCatalogPin(root, { ifStale: args[0] === "--if-stale" });
		console.log(`${updated ? "Pinned" : "Kept"} model catalog ${revision}`);
	} else {
		throw new Error("Usage: node scripts/update-model-catalog-pin.mjs [--if-stale | --hydrate-only [file]]");
	}
}
