import { runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackgroundControls, formatTaskRow, orderedTasks } from "../src/core/background-controls.ts";
import { BackgroundProgress, reportBackgroundText } from "../src/core/background-progress.ts";
import { type BackgroundTaskInfo, BackgroundTasks } from "../src/core/background-tasks.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";

describe("background output previews", () => {
	it("preserves UTF-8 across chunks and counts identical writes separately from rolling UI snapshots", () => {
		const progress = new BackgroundProgress();
		const decoder = new OutputAccumulator();
		const bytes = Buffer.from("测试");
		reportBackgroundText(progress.update, decoder.append(bytes.subarray(0, 2)));
		expect(progress.read(100)).toBe("");
		reportBackgroundText(progress.update, decoder.append(bytes.subarray(2)));
		progress.update({ content: [fauxText("测试")], details: undefined });
		expect(progress.read(100)).toBe("测试");
		reportBackgroundText(progress.update, decoder.append(bytes));
		progress.update({ content: [fauxText("测试测试")], details: undefined });
		expect(progress.read(100)).toBe("测试");
		expect(progress.read(100)).toBe("");
		expect(progress.remaining([fauxText("测试测试done")])).toEqual([fauxText("done")]);
	});

	it("bounds the unread tail without discarding the final result when part of a preview was omitted", () => {
		const progress = new BackgroundProgress();
		const full = `${"a".repeat(100_000)}last line`;
		reportBackgroundText(progress.update, full);
		expect(progress.read(9)).toBe("[Earlier progress omitted]\nlast line");
		expect(progress.read(9)).toBe("");
		expect(progress.remaining([fauxText(full)])).toEqual([fauxText(full)]);
	});

	it("keeps one bounded snapshot independent of wait's unread position", () => {
		const progress = new BackgroundProgress();
		reportBackgroundText(progress.update, "one\n");
		expect(progress.peek()).toBe("one\n");
		expect(progress.read(100)).toBe("one\n");
		reportBackgroundText(progress.update, "two");
		expect(progress.peek()).toBe("one\ntwo");
		expect(progress.peek()).toBe("one\ntwo");
		expect(progress.read(100)).toBe("two");
		expect(progress.read(100)).toBe("");
		expect(progress.peek()).toBe("one\ntwo");
		expect(progress.remaining([fauxText("one\ntwo!")])).toEqual([fauxText("!")]);

		const tail = "b".repeat(8192);
		reportBackgroundText(progress.update, tail);
		expect(progress.peek()).toBe(`[Earlier progress omitted]\n${tail}`);
		expect(progress.read(8192)).toBe(tail);
		reportBackgroundText(progress.update, "c");
		expect(progress.read(8192)).toBe("c");
		expect(progress.peek()).toBe(`[Earlier progress omitted]\n${tail.slice(1)}c`);
	});

	it("does not treat repeated snapshots or metadata as new output", () => {
		const progress = new BackgroundProgress();
		const update = { content: [fauxText("ready")], details: {} };
		progress.update(update);
		const last = progress.lastOutputAt;
		expect(progress.read(20)).toBe("ready");
		progress.update(update);
		progress.update({ content: [], details: { status: "running" } });
		expect(progress.lastOutputAt).toBe(last);
		expect(progress.read(20)).toBe("");
		const formatted = [fauxText("ready\n"), fauxText("body")];
		expect(progress.remaining(formatted)).toEqual(formatted);
	});
});

describe("background task rows", () => {
	it("keeps active rows stable, orders finished tasks by end time, and never invents interrupted durations", () => {
		const base: BackgroundTaskInfo = {
			id: "first",
			toolName: "bash",
			toolCallId: "id",
			status: "running",
			startedAt: 1000,
		};
		const rows: BackgroundTaskInfo[] = [
			{ ...base, id: "old", status: "failed", endedAt: 3100 },
			base,
			{ ...base, id: "unknown", status: "interrupted" },
			{ ...base, id: "second", startedAt: 1100 },
			{ ...base, id: "last", status: "cancelled", endedAt: 6000 },
		];
		const sorted = orderedTasks(rows);
		expect(sorted.map((row) => row.id)).toEqual(["first", "second", "last", "old", "unknown"]);
		expect(formatTaskRow(sorted[0], 9100)).toContain("8.1s");
		expect(formatTaskRow(sorted[2], 9100)).toContain("5.0s");
		expect(formatTaskRow(sorted[3], 9100)).toContain("2.1s");
		expect(formatTaskRow(sorted[4], 9100)).toContain("—");
	});
});

async function runningJob() {
	const gate = Promise.withResolvers<void>();
	const ready = vi.fn();
	const tasks = new BackgroundTasks({
		source: () => undefined,
		steering: () => false,
		canPreview: () => true,
		activate() {},
		finalize: async (_task, _args, result) => ({ content: result.content, isError: false }),
		persist() {},
		ready,
		error(error) {
			throw error;
		},
	});
	await tasks.run(
		{
			name: "job",
			label: "job",
			description: "test",
			parameters: Type.Object({}),
			async execute() {
				await gate.promise;
				return { content: [fauxText("done")], details: {} };
			},
		},
		0,
		"id",
		{},
	);
	const wait = wrapToolDefinition(createBackgroundControls(tasks)[0]);
	function call(args: JsonObject) {
		const toolCall = fauxToolCall("wait", args);
		return runToolCall(toolCall, {
			tools: [wait],
			context: { messages: [] },
			assistantMessage: fauxAssistantMessage(toolCall),
		});
	}
	return { tasks, call, ready, finish: gate.resolve };
}

describe("wait deadlines", () => {
	afterEach(() => {
		vi.useRealTimers();
	});
	it("returns at 30s by default, never polls on its own, and does not time out an internal drain", async () => {
		vi.useFakeTimers();
		const { tasks, call, ready, finish } = await runningJob();
		const draining = vi.fn();
		const drain = tasks.wait().then(draining);
		const result = vi.fn();
		const wait = call({});
		void wait.then(result);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(result).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect((await wait).result.details).toMatchObject({
			timedOut: true,
			tasks: [{ status: "running", elapsedMs: 30_000, lastOutputAgoMs: null }],
		});
		await vi.advanceTimersByTimeAsync(120_000);
		expect(vi.getTimerCount()).toBe(0);
		expect(ready).not.toHaveBeenCalled();
		expect(draining).not.toHaveBeenCalled();
		finish();
		await drain;
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it("rejects invalid timeouts without disturbing the job and clears early-return timers", async () => {
		vi.useFakeTimers();
		const { tasks, call, finish } = await runningJob();
		for (const timeout_ms of [-1, 1.5, 2147483648, "bad", true]) {
			const outcome = await call({ timeout_ms });
			expect(outcome.isError).toBe(true);
		}
		expect(tasks.hasRunning).toBe(true);
		const early = call({ timeout_ms: 2000 });
		await vi.advanceTimersByTimeAsync(10);
		finish();
		expect((await early).result.content).toContainEqual(fauxText("done"));
		expect(vi.getTimerCount()).toBe(0);
	});
});
