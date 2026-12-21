// The dashboard reads persisted JSONL, not the active conversation or the model API.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectUsageData, makeHourlyKey, parseSessionBuffer } from "../src/bundled/usage/data.ts";
import { buildGraphCsv, buildTableCsv } from "../src/bundled/usage/export.ts";
import { buildGraphModel } from "../src/bundled/usage/graph.ts";

const now = new Date(2026, 6, 15, 12, 30);
const hour = Math.floor(now.getTime() / 3_600_000 - 1) * 3_600_000;
const timestamp = new Date(hour).toISOString();
const header = { type: "session", id: "original", cwd: "/projects/app", version: 3, timestamp };
const usage = { input: 20, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1, cost: { total: 2 } };
const subagent = {
	type: "usage",
	id: "child",
	timestamp,
	kind: "subagent",
	provider: "p",
	model: "worker",
	usage,
	note: "private task note",
};
const warm = {
	...subagent,
	id: "warm",
	kind: "cache_warm",
	provider: "q",
	model: "cached",
	usage: { input: 0, output: 0, cacheRead: 30, cacheWrite: 0, cost: { total: 3 } },
};
const assistant = {
	type: "message",
	id: "reply",
	timestamp,
	message: {
		role: "assistant",
		provider: "p",
		model: "alias",
		responseModel: "parent",
		thinkingLevel: "high",
		timestamp: hour,
		usage,
	},
};

function jsonl(...entries: object[]): string {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

// tmustier/pi-extensions#152: a standalone entry is a bill, not an assistant turn.
describe("usage dashboard accounting", () => {
	let root: string;
	let sessionsDir: string;
	let cachePath: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "epi-usage-data-"));
		sessionsDir = join(root, "sessions");
		cachePath = join(root, "usage-extension-cache.json");
		mkdirSync(sessionsDir);
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("recognizes compact and spaced usage records without consuming the next turn's context change", async () => {
		const lines = jsonl(
			header,
			{ type: "compaction" },
			subagent,
			warm,
			{ ...subagent, id: "orphan", provider: "" },
			assistant,
		).replace('"type":"usage","id":"warm"', '"type": "usage","id":"warm"');
		const { messages } = await parseSessionBuffer(Buffer.from(lines));
		expect(messages).toMatchObject([
			{
				source: "auxiliary",
				provider: "p",
				model: "worker",
				thinkingLevel: "",
				sourceId: "child",
				reasoning: 1,
				timestamp: hour,
			},
			{ source: "auxiliary", provider: "q", model: "cached", cacheRead: 30 },
			{ source: "auxiliary", provider: "Tools", model: "summaries" },
			{ source: "assistant", model: "parent", thinkingLevel: "high", afterContextChange: true },
		]);
	});

	it("counts parallel entries once each across forks, including unknown kinds, in every view and export", async () => {
		writeFileSync(join(sessionsDir, "a.jsonl"), jsonl(header, assistant, subagent, warm));
		mkdirSync(join(sessionsDir, "branch"));
		writeFileSync(
			join(sessionsDir, "branch", "b.jsonl"),
			jsonl(
				{ ...header, id: "fork" },
				assistant,
				subagent,
				{ ...subagent, id: "other", kind: "task" },
				{ ...subagent, id: "third", kind: "other" },
			),
		);
		const options = { sessionsDir, cachePath, now };
		const data = await collectUsageData(options);
		if (!data) throw new Error("Unexpected cancellation");
		expect(data.today.totals).toEqual({
			cost: 11,
			messages: 1,
			sessions: 2,
			tokens: { total: 104, input: 80, output: 8, cacheRead: 42, cacheWrite: 16 },
		});
		expect(data.today.providers.get("p")?.models.get("worker")).toMatchObject({ cost: 6, messages: 0 });
		expect(data.today.providers.get("q")?.models.get("cached")).toMatchObject({
			cost: 3,
			messages: 0,
			tokens: { total: 0, cacheRead: 30 },
		});
		expect(data.today.providers.has("Tools")).toBe(false);
		expect(data.today.insights.insights).toContainEqual(
			expect.objectContaining({ headline: expect.stringContaining("outside assistant messages") }),
		);
		expect(data.hourly.get(hour)?.get(makeHourlyKey("p", "worker", ""))).toMatchObject({
			cost: 6,
			input: 60,
			messages: 0,
			reasoning: 3,
		});
		const graph = buildGraphModel(data.hourly, {
			period: "today",
			bounds: data.bounds,
			metric: "cost",
			groupBy: "model",
			cumulative: true,
		});
		expect(graph.series[0].total).toBe(11);
		expect(buildGraphCsv(graph)).toContain("bucket_start,Total,worker,cached,parent");
		expect(buildTableCsv(data.today.providers, data.today.totals)).toContain("p,worker,2,0,6,78,60,6,9,12");
		expect(readFileSync(cachePath, "utf8")).not.toContain(subagent.note);
		const onProgress = vi.fn();
		const again = await collectUsageData({ ...options, onProgress });
		expect(onProgress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mode: "update", filesToParse: 0 }));
		expect(again?.allTime).toEqual(data.allTime);
	});

	it("rebuilds a v6 cache even when size and modification time still match", async () => {
		const path = join(sessionsDir, "parent.jsonl");
		writeFileSync(path, jsonl(header, subagent));
		const { size, mtimeMs } = statSync(path);
		const file = { size, mtimeMs, sessionId: header.id, cwd: header.cwd, messages: [], toolUsages: [] };
		writeFileSync(cachePath, JSON.stringify({ version: 6, names: [], files: { [path]: file } }));
		const data = await collectUsageData({ sessionsDir, cachePath, now });
		expect(data?.allTime.totals.cost).toBe(2);
		expect(JSON.parse(readFileSync(cachePath, "utf8")).version).toBe(7);
	});

	it("does not double count a nested tool report when a child session file already accounts for it", async () => {
		const tool = {
			type: "message",
			id: "tool",
			timestamp,
			message: {
				role: "toolResult",
				toolName: "subagent",
				content: [{ type: "text", text: "x".repeat(70_000) }],
				details: { results: [{ sessionFile: "child.jsonl", usage }] },
				usage,
			},
		};
		writeFileSync(join(sessionsDir, "parent.jsonl"), jsonl(header, tool));
		writeFileSync(join(sessionsDir, "child.jsonl"), jsonl({ ...header, id: "child" }, assistant));
		const data = await collectUsageData({ sessionsDir, cachePath, now });
		expect(data?.today.totals).toMatchObject({ cost: 2, messages: 1, sessions: 1 });
	});
});
