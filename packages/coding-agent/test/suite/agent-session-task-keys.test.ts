// A test-only notebook keeps the last committed text. Only the runtime knows which execution owns its ID.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineTool, type ExtensionAPI, type ExtensionFactory } from "../../src/core/extensions/types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { StartedTask, TaskStarter, TaskWork } from "../../src/core/tasks/runtime.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";
import { expireWait, inspectTasks, text } from "./task-fixtures.ts";

interface Notebook {
	lines: string[];
}

interface Job {
	id: string;
	signal: AbortSignal;
	finish(): void;
	fail(error: Error): void;
}

let h: Harness;
let api: ExtensionAPI;
let saved: Map<string, Notebook>;
let jobs: Job[];

function start(
	book: Notebook,
	line: string,
	hold: boolean | undefined,
	{ taskId, signal }: TaskWork,
): StartedTask<void> {
	const done = Promise.withResolvers<void>();
	const lines = [...book.lines, line];
	jobs.push({ id: taskId, signal, finish: done.resolve, fail: done.reject });
	signal.addEventListener("abort", () => done.reject(signal.reason), { once: true });
	if (!hold) done.resolve();
	return {
		done: done.promise,
		actions: {
			append: (input) => {
				lines.push(String(input));
				return { result: text("queued") };
			},
		},
		finish: () => ({
			...text(lines.join(" ")),
			onCommit() {
				book.lines = lines;
				saved.set(taskId, book);
			},
		}),
	};
}

async function setup(extra?: ExtensionFactory, sessionManager?: SessionManager) {
	saved = new Map();
	jobs = [];
	h = await createHarness({
		sessionManager,
		extensionFactories: [
			inspectTasks,
			(pi) => {
				api = pi;
				const send = defineTool({
					name: "note_send",
					label: "Append",
					description: "Add a note to a running job",
					parameters: Type.Object({ id: Type.String(), line: Type.String() }),
					execute: ({ id, line }, { tasks }) => tasks.act(id, "append", line),
				});
				pi.registerTool(send);
				pi.registerTool({
					name: "note",
					label: "Note",
					description: "Start or continue a notebook",
					parameters: Type.Object({
						id: Type.Optional(Type.String()),
						line: Type.String(),
						hold: Type.Optional(Type.Boolean()),
					}),
					taskControls: { append: send },
					execute({ id, line, hold }, { tasks }) {
						const book: Notebook | undefined = id === undefined ? { lines: [] } : saved.get(id);
						if (!book) throw new Error("No saved notebook");
						return tasks.run({ key: book, yieldMs: hold ? 0 : undefined }, (work) =>
							start(book, line, hold, work),
						);
					},
				});
				return extra?.(pi);
			},
		],
	});
	await h.session.bindExtensions({});
}

/** Retain the exact same key even on failure, independently of the notebook's saved history. */
function fixedKey(starter: TaskStarter<string>): ExtensionFactory {
	const key = { privateText: "tool-only" };
	return (pi) => {
		pi.registerTool({
			name: "fixed",
			label: "Fixed",
			description: "One key without a tool-local history",
			parameters: Type.Object({ background: Type.Optional(Type.Boolean()), end: Type.Optional(Type.String()) }),
			execute: ({ background, end }, { tasks }) =>
				end ? tasks.act(end, "end") : tasks.run({ key, yieldMs: background ? 0 : undefined }, starter),
		});
	};
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await h.session.beginShutdown();
	h.cleanup();
});

function note(line: string, id?: string, hold = false) {
	return fauxToolCall("note", { line, ...(id && { id }), hold }, { id: "repeated" });
}

function send(id: string, line: string) {
	return fauxToolCall("note_send", { id, line }, { id: "repeated" });
}

function cancel(taskId: string) {
	return fauxToolCall("cancel", { task_id: taskId }, { id: "repeated" });
}

async function batch(...calls: ToolCall[]) {
	h.setResponses([
		fauxAssistantMessage(calls, { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("received"),
		fauxAssistantMessage("received another"),
	]);
	await h.session.prompt("go");
	return getToolResult(h, calls.at(-1)!.name);
}

function notices() {
	return h.session.messages.filter((m) => m.role === "custom" && m.customType === "task-result").map(getMessageText);
}

async function finish(job: Job) {
	job.finish();
	await setImmediate();
	await h.session.waitForIdle();
}

describe("reusing a task ID", () => {
	it("uses a fresh execution and a single published history across foreground and background runs", async () => {
		await setup();
		const first = await batch(note("a"));
		const { id, signal } = jobs[0];
		expect(getMessageText(first)).toContain(id);
		expect(getMessageText(first)).toContain("\na");
		const receipt = await batch(note("b", id, true));
		expect(receipt.details).toMatchObject({ taskId: id, status: "running" });
		expect(jobs[1].signal).not.toBe(signal);
		expect((await batch(note("overlap", id))).isError).toBe(true);
		expect((await batch(send(id, "c"))).isError).toBe(false);
		expect(saved.get(id)?.lines).toEqual(["a"]);
		await finish(jobs[1]);
		expect(notices()).toEqual([expect.stringContaining(`Task ${id} (note) completed; tool output follows\na b c`)]);
		expect((await batch(send(id, "too late"))).isError).toBe(true);
		expect(getMessageText(await batch(note("d", id)))).toContain("a b c d");
		expect(jobs.map((job) => job.id)).toEqual([id, id, id]);
		expect(getMessageText(await batch(fauxToolCall("wait", {})))).toBe("No background tasks to wait for.");
	});

	it("does not alias equal-looking keys or duplicate provider call IDs", async () => {
		await setup();
		await batch(note("a"), note("a"));
		const [a, b] = jobs;
		expect(a.id).not.toBe(b.id);
		await batch(note("x", a.id, true), note("y", b.id, true));
		expect(jobs.slice(2).map((job) => job.id)).toEqual([a.id, b.id]);
		await finish(jobs[3]);
		await finish(jobs[2]);
		expect(saved.get(a.id)?.lines).toEqual(["a", "x"]);
		expect(saved.get(b.id)?.lines).toEqual(["a", "y"]);
	});

	it("cancels only the current execution, retaining the last good checkpoint", async () => {
		await setup();
		await batch(note("first"));
		const { id, signal } = jobs[0];
		await batch(note("discarded", id, true));
		expect(getMessageText(await batch(cancel(id)))).toBe(`Task ${id} cancelled.`);
		expect(signal.aborted).toBe(false);
		expect(jobs[1].signal.aborted).toBe(true);
		expect(notices()).toEqual([]);
		expect((await batch(note("retry", id))).isError).toBe(false);
		expect(jobs[2].signal.aborted).toBe(false);
		expect(saved.get(id)?.lines).toEqual(["first", "retry"]);
	});

	it("keeps the ID visible after foreground result hooks without exposing the key to the model", async () => {
		const ids: string[] = [];
		await setup(
			fixedKey((work) => {
				ids.push(work.taskId);
				return { done: Promise.resolve("original"), finish: text };
			}),
		);
		api.on("tool_result", (event) => {
			if (event.toolName === "fixed") return { content: text("filtered").content };
		});
		for (let i = 0; i < 2; i++) {
			const reply = await batch(fauxToolCall("fixed", {}));
			expect(getMessageText(reply)).toContain(ids[0]);
			expect(getMessageText(reply)).toContain("filtered");
			expect(getMessageText(reply)).not.toMatch(/original|tool-only/);
			expect(reply.details).toEqual({});
		}
		expect(ids).toEqual([ids[0], ids[0]]);
	});

	it("keeps the same ID when an immediate yield turns into a foreground answer during sampling", async () => {
		const ids: string[] = [];
		await setup(
			fixedKey(({ taskId }) => {
				ids.push(taskId);
				const done = Promise.withResolvers<string>();
				return {
					done: done.promise,
					async progress() {
						done.resolve("quick result");
						await setImmediate();
						return text("stale snapshot");
					},
					finish: text,
				};
			}),
		);
		for (let i = 0; i < 2; i++) {
			const reply = await batch(fauxToolCall("fixed", { background: true }));
			expect(getMessageText(reply)).toBe(`Task ${ids[0]} (fixed):\nquick result`);
		}
		expect(ids).toEqual([ids[0], ids[0]]);
		expect(notices()).toEqual([]);
	});

	it("uses only the current run's progress and actions when waiting on a reused ID", async () => {
		const ids: string[] = [];
		await setup(
			fixedKey(({ taskId, signal }) => {
				ids.push(taskId);
				const run = ids.length;
				const done = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => done.reject(signal.reason), { once: true });
				let sample = 0;
				return {
					done: done.promise,
					progress: () => ({ content: text(`run ${run}, sample ${sample}`).content, accept: () => sample++ }),
					actions: {
						end: () => {
							done.resolve(`end ${run}`);
							return { result: text("ok") };
						},
					},
					finish: text,
				};
			}),
		);
		for (let run = 1; run <= 2; run++) {
			const receipt = await batch(fauxToolCall("fixed", { background: true }));
			expect(getMessageText(receipt)).toContain(`run ${run}, sample 0`);
			const reply = await expireWait(() => batch(fauxToolCall("wait", { wait_ms: 5000 })));
			expect(getMessageText(reply)).toContain(ids[0]);
			expect(getMessageText(reply)).toContain(`run ${run}, sample 1`);
			expect(getMessageText(reply)).toContain("fixed.end");
			expect((await batch(fauxToolCall("fixed", { end: ids[0] }))).isError).toBe(false);
		}
		expect(notices()).toEqual([expect.stringContaining("end 1"), expect.stringContaining("end 2")]);
	});

	it("does not consume a key when the session is at capacity and survives recent-task eviction", async () => {
		await setup();
		await batch(note("pinned", undefined, true));
		const { id } = jobs[0];
		await finish(jobs[0]);
		await batch(...Array.from({ length: 32 }, () => note("other", undefined, true)));
		expect(h.session.getBackgroundTasks()).toHaveLength(33);
		expect(h.session.getBackgroundTasks().at(-1)?.taskId).toBe(id);
		expect(getMessageText(await batch(note("full", id)))).toContain("capacity");
		expect(jobs).toHaveLength(33);
		h.setResponses([
			async () => {
				for (const job of jobs.slice(1)) job.finish();
				await setImmediate();
				return fauxAssistantMessage("all done");
			},
			fauxAssistantMessage("received"),
		]);
		await h.session.prompt("finish the rest");
		expect(notices()).toHaveLength(33);
		const recent = h.session.getBackgroundTasks();
		expect(recent).toHaveLength(32);
		expect(recent.some((row) => row.taskId === id)).toBe(false);
		// Admission evicts the oldest delivered ID, but not its continuation.
		await batch(note("advance"));
		expect(getMessageText(await batch(fauxToolCall("inspect_tasks", {})))).not.toContain(id);
		expect(getMessageText(await batch(note("after eviction", id)))).toContain(id);
		expect(saved.get(id)?.lines).toEqual(["pinned", "after eviction"]);
	});
});

describe.each(["parallel", "sequential"] as const)("one operation per key in a %s batch", (mode) => {
	it("starts only one run, even if the first one finishes immediately", async () => {
		await setup();
		h.session.agent.toolExecution = mode;
		await batch(note("start"));
		const { id } = jobs[0];
		expect((await batch(note("first", id), note("second", id))).isError).toBe(true);
		expect(jobs).toHaveLength(2);
		expect(saved.get(id)?.lines).toEqual(["start", "first"]);
	});

	it("does not allow a sibling control to hit the newly started execution", async () => {
		await setup();
		h.session.agent.toolExecution = mode;
		await batch(note("start"));
		const { id } = jobs[0];
		expect((await batch(note("running", id, true), cancel(id))).isError).toBe(true);
		expect(jobs[1].signal.aborted).toBe(false);
		expect((await batch(send(id, "first"), send(id, "second"))).isError).toBe(true);
		await finish(jobs[1]);
		expect(saved.get(id)?.lines).toEqual(["start", "running", "first"]);
	});

	it("does not let the cancellation and restart of a live job share a batch", async () => {
		await setup();
		h.session.agent.toolExecution = mode;
		await batch(note("base"));
		const { id } = jobs[0];
		await batch(note("disposable", id, true));
		expect((await batch(cancel(id), note("early", id))).isError).toBe(true);
		expect(jobs).toHaveLength(2);
		expect((await batch(note("later", id))).isError).toBe(false);
		expect(saved.get(id)?.lines).toEqual(["base", "later"]);
	});
});

describe("the commit boundary", () => {
	it("retains a prior success when a continuation fails to start", async () => {
		const ids: string[] = [];
		await setup(
			fixedKey(({ taskId }) => {
				ids.push(taskId);
				if (ids.length === 2) throw new Error("not started");
				return { done: Promise.resolve("ok"), finish: text };
			}),
		);
		await batch(fauxToolCall("fixed", {}));
		expect(getMessageText(await batch(fauxToolCall("fixed", { background: true })))).toBe("not started");
		expect((await batch(fauxToolCall("fixed", {}))).isError).toBe(false);
		expect(ids).toEqual([ids[0], ids[0], ids[0]]);
		expect(notices()).toEqual([]);
	});

	it("does not invent a checkpoint after the first run returns a business error", async () => {
		const start = vi.fn(() => ({
			done: Promise.resolve("failed"),
			finish: (value: string) => ({ ...text(value), isError: true }),
		}));
		await setup(fixedKey(start));
		expect((await batch(fauxToolCall("fixed", {}))).isError).toBe(true);
		expect(getMessageText(await batch(fauxToolCall("fixed", {})))).toContain("no committed success");
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("does not turn a business error into a new checkpoint when result hooks change its public status", async () => {
		const failed = Promise.withResolvers<string>();
		const ids: string[] = [];
		await setup(
			fixedKey(({ taskId }) => {
				ids.push(taskId);
				if (ids.length === 2)
					return { done: failed.promise, finish: (value) => ({ ...text(value), isError: true }) };
				return { done: Promise.resolve("ok"), finish: text };
			}),
		);
		api.on("tool_result", (event) => {
			if (event.toolName === "fixed") return { isError: false };
		});
		await batch(fauxToolCall("fixed", {}));
		const good = h.sessionManager.getLeafId()!;
		await batch(fauxToolCall("fixed", { background: true }));
		failed.resolve("recoverable");
		await setImmediate();
		await h.session.waitForIdle();
		expect(notices()).toHaveLength(1);
		await h.session.navigateTree(good);
		expect((await batch(fauxToolCall("fixed", {}))).isError).toBe(false);
		expect(ids).toEqual([ids[0], ids[0], ids[0]]);
	});

	it("cannot reuse a finished, queued run before its result enters the transcript", async () => {
		await setup();
		await batch(note("base"));
		const { id } = jobs[0];
		await batch(note("next", id, true));
		h.setResponses([
			async () => {
				jobs[1].finish();
				await setImmediate();
				return fauxAssistantMessage(note("early", id), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("received"),
		]);
		await h.session.prompt("overlap");
		expect(getToolResult(h, "note").isError).toBe(true);
		expect(notices()).toHaveLength(1);
		expect((await batch(note("later", id))).isError).toBe(false);
		expect(saved.get(id)?.lines).toEqual(["base", "next", "later"]);
	});

	it("does not overlap the old result hook even after cancel has confirmed cleanup", async () => {
		const hook = Promise.withResolvers<void>();
		await setup((pi) => {
			pi.on("tool_result", async (event) => {
				if (event.toolName === "note" && event.input.line === "cancel") await hook.promise;
			});
		});
		await batch(note("base"));
		const { id } = jobs[0];
		await batch(note("cancel", id, true));
		try {
			expect((await batch(cancel(id))).isError).toBe(false);
			expect((await batch(note("early", id))).isError).toBe(true);
		} finally {
			hook.resolve();
		}
		await setImmediate();
		expect((await batch(note("later", id))).isError).toBe(false);
		expect(saved.get(id)?.lines).toEqual(["base", "later"]);
		expect(notices()).toEqual([]);
	});

	it("keeps a timed-out cancellation busy until the late cancellation is delivered", async () => {
		const cleanup = Promise.withResolvers<void>();
		const ids: string[] = [];
		await setup(
			fixedKey(({ taskId, signal }) => {
				ids.push(taskId);
				if (ids.length !== 2) return { done: Promise.resolve("normal"), finish: text };
				const done = new Promise<string>((_, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
				return { done: done.finally(() => cleanup.promise), finish: text };
			}),
		);
		await batch(fauxToolCall("fixed", {}));
		await batch(fauxToolCall("fixed", { background: true }));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const cancelling = batch(cancel(ids[0]));
			await setImmediate();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(getMessageText(await cancelling)).toContain("within 60 seconds");
			expect((await batch(fauxToolCall("fixed", {}))).isError).toBe(true);
			expect(ids).toHaveLength(2);
		} finally {
			vi.useRealTimers();
			cleanup.resolve();
		}
		await setImmediate();
		await h.session.waitForIdle();
		expect(notices()).toEqual([expect.stringContaining(`${ids[0]} (fixed) cancelled`)]);
		expect((await batch(fauxToolCall("fixed", {}))).isError).toBe(false);
		expect(ids).toEqual([ids[0], ids[0], ids[0]]);
	});

	it.each(["foreground", "background"])(
		"pins the latest %s success, not the receipt or an older checkpoint",
		async (mode) => {
			await setup();
			await batch(note("base"));
			const { id } = jobs[0];
			const before = h.sessionManager.getLeafId()!;
			await batch(note("private", id, mode === "background"));
			const receipt = h.sessionManager.getLeafId()!;
			if (mode === "background") await finish(jobs[1]);
			const success = h.sessionManager.getLeafId()!;
			await h.session.navigateTree(mode === "background" ? receipt : before);
			const denied = await batch(note("would fork", id));
			expect(denied.isError).toBe(true);
			expect(getMessageText(denied)).toContain("branch");
			expect(jobs).toHaveLength(2);
			await h.session.navigateTree(success);
			expect((await batch(note("allowed", id))).isError).toBe(false);
			expect(saved.get(id)?.lines).toEqual(["base", "private", "allowed"]);
		},
	);

	it.each(["foreground", "background"])("does not move the checkpoint on a rejected %s result", async (mode) => {
		await setup((pi) => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "note" && event.input.line === "bad") return { isError: true };
			});
		});
		await batch(note("saved"));
		const { id } = jobs[0];
		const checkpoint = h.sessionManager.getLeafId()!;
		await batch(note("bad", id, mode === "background"));
		if (mode === "background") await finish(jobs[1]);
		expect(saved.get(id)?.lines).toEqual(["saved"]);
		await h.session.navigateTree(checkpoint);
		expect((await batch(note("retry", id))).isError).toBe(false);
		expect(saved.get(id)?.lines).toEqual(["saved", "retry"]);
	});

	it("blocks reuse after a lost receipt instead of treating deletion from the registry as success", async () => {
		await setup((pi) => {
			pi.on("message_end", ({ message }) => {
				if (
					message.role === "toolResult" &&
					message.toolName === "note" &&
					getMessageText(message).includes("running.")
				) {
					return { message: { ...message, content: text("receipt removed").content } };
				}
			});
		});
		await batch(note("base"));
		const { id } = jobs[0];
		await batch(note("lost", id, true));
		expect(jobs[1].signal.aborted).toBe(true);
		expect(getMessageText(await batch(note("unsafe", id)))).toContain("unconfirmed");
		expect(jobs).toHaveLength(2);
		expect(saved.get(id)?.lines).toEqual(["base"]);
	});

	it("does not unlock a failed cleanup after its error notification commits", async () => {
		await setup();
		await batch(note("base"));
		const { id } = jobs[0];
		await batch(note("bad cleanup", id, true));
		jobs[1].fail(new Error("cleanup failed"));
		await setImmediate();
		await h.session.waitForIdle();
		expect(notices()).toEqual([expect.stringContaining("cleanup failed")]);
		expect(getMessageText(await batch(note("unsafe", id)))).toContain("unconfirmed");
		expect(jobs).toHaveLength(2);
	});

	it("does not let a possibly written result authorize another run", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-task-keys-"));
		try {
			await setup(undefined, SessionManager.create(dir, dir));
			await batch(note("base"));
			const { id } = jobs[0];
			await batch(note("unconfirmed", id, true));
			const write = h.sessionManager._persist.bind(h.sessionManager);
			const spy = vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
				write(entry);
				if (entry.type === "custom_message" && entry.customType === "task-result") throw new Error("after append");
			});
			h.setResponses([
				async () => {
					jobs[1].finish();
					await setImmediate();
					return fauxAssistantMessage("done");
				},
			]);
			await expect(h.session.prompt("commit the queued result")).rejects.toThrow("after append");
			spy.mockRestore();
			expect(getMessageText(await batch(note("unsafe", id)))).toContain("unconfirmed");
			expect(jobs).toHaveLength(2);
			expect(saved.get(id)?.lines).toEqual(["base"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not publish or release an abandoned foreground result", async () => {
		await setup();
		await batch(note("base"));
		const { id } = jobs[0];
		const write = h.sessionManager._persist.bind(h.sessionManager);
		const spy = vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
			if (entry.type === "message" && entry.message.role === "toolResult") throw new Error("write failed");
			write(entry);
		});
		await expect(batch(note("dropped", id))).rejects.toThrow("write failed");
		spy.mockRestore();
		expect(getMessageText(await batch(note("unsafe", id)))).toContain("unconfirmed");
		expect(saved.get(id)?.lines).toEqual(["base"]);
		expect(jobs).toHaveLength(2);
	});
});

describe("key ownership", () => {
	it("does not transfer an address to a new session even if the same extension retains the key", async () => {
		const ids: string[] = [];
		const extension = fixedKey(({ taskId }) => {
			ids.push(taskId);
			return { done: Promise.resolve("ok"), finish: text };
		});
		await setup(extension);
		await batch(fauxToolCall("fixed", {}));
		await h.session.beginShutdown();
		h.cleanup();
		await setup(extension);
		await batch(fauxToolCall("fixed", {}));
		expect(new Set(ids).size).toBe(2);
		expect(getMessageText(await batch(cancel(ids[0])))).toContain("Unknown task");
	});

	it("rejects a replacement tool with the same name and the exact same key", async () => {
		await setup();
		await batch(note("owner"));
		api.registerTool({ ...h.session.getToolDefinition("note")! });
		expect(getMessageText(await batch(note("intruder", jobs[0].id)))).toContain("different tool binding");
		expect(jobs).toHaveLength(1);
	});

	it("rejects nested and direct SDK uses, which have no independent transcript commit point", async () => {
		await setup((pi) => {
			pi.registerTool({
				name: "relay",
				label: "Relay",
				description: "Call a nested notebook",
				parameters: Type.Object({}),
				async execute(_args, ctx) {
					const { result, isError } = await ctx.executeTool("note", { line: "nested" });
					return { ...result, isError };
				},
			});
		});
		const tool = h.session.agent.state.tools.find((t) => t.name === "note")!;
		await expect(executeToolDirect(tool, { line: "direct" })).rejects.toThrow("direct model call");
		expect(getMessageText(await batch(fauxToolCall("relay", {})))).toContain("direct model call");
		expect(jobs).toHaveLength(0);
	});
});
