// Cancellation, nesting and admission use real ToolExecutions, but never a shell or a remote model.
import { setImmediate } from "node:timers/promises";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import type { TaskPolicy, TaskStarter, TaskWork } from "../../src/core/tasks/runtime.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";
import { inspectTasks, text } from "./task-fixtures.ts";

let h: Harness;
async function setup(start: TaskStarter<string>, more?: ExtensionFactory, policy: TaskPolicy = { yieldMs: 0 }) {
	h = await createHarness({
		extensionFactories: [
			inspectTasks,
			(pi) => {
				pi.registerTool({
					name: "work",
					label: "Work",
					description: "Start work",
					parameters: Type.Object({}, { additionalProperties: false }),
					async execute(_args, ctx) {
						return ctx.tasks.run(policy, start);
					},
				});
				return more?.(pi);
			},
		],
	});
	await h.session.bindExtensions({});
}

afterEach(async () => {
	vi.useRealTimers();
	await h.session.beginShutdown();
	h.cleanup();
});

async function batch(...calls: ToolCall[]) {
	h.setResponses([
		fauxAssistantMessage(calls, { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("received"),
	]);
	await h.session.prompt("go");
}

function results() {
	return h.session.messages.filter((m) => m.role === "custom" && m.customType === "task-result").map(getMessageText);
}

function untilAborted(signal: AbortSignal) {
	return new Promise<never>((_, reject) => {
		signal.throwIfAborted();
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

describe("work lifetime", () => {
	it("runs a direct SDK invocation without a commit point to completion instead of issuing an orphan receipt", async () => {
		await setup(() => ({ finish: text, done: Promise.resolve("value") }));
		const tool = h.session.agent.state.tools.find((t) => t.name === "work");
		if (!tool) throw new Error("Missing work tool");
		const output = await executeToolDirect(tool, {});
		expect(getMessageText(output)).toBe("value");
		await batch(fauxToolCall("inspect_tasks", {}));
		expect(getMessageText(getToolResult(h, "inspect_tasks"))).toBe("No tasks.");
	});

	it.each([-1, 2_147_483_648])("rejects an invalid wait of %i ms before starting work", async (yieldMs) => {
		const start = vi.fn(() => ({ finish: text, done: Promise.resolve("unreachable") }));
		await setup(start, undefined, { yieldMs });
		await batch(fauxToolCall("work", {}));
		expect(getMessageText(getToolResult(h, "work"))).toBe("Invalid task wait duration");
		expect(start).not.toHaveBeenCalled();
		expect(results()).toEqual([]);
	});

	it("starts the yield window only once startup actually succeeds", async () => {
		const creating = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		const done = Promise.withResolvers<string>();
		const start = async () => {
			creating.resolve();
			await ready.promise;
			return { finish: text, done: done.promise };
		};
		await setup(start, undefined, { yieldMs: 100 });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const run = batch(fauxToolCall("work", {}));
		await creating.promise;
		await vi.advanceTimersByTimeAsync(1000);
		ready.resolve();
		await vi.advanceTimersByTimeAsync(99);
		const early = h.eventsOfType("tool_execution_end").length;
		await vi.advanceTimersByTimeAsync(1);
		await run;
		const receipt = getMessageText(getToolResult(h, "work"));
		done.resolve("late");
		await setImmediate();
		await h.session.waitForIdle();
		expect(early).toBe(0);
		expect(receipt).toContain("running");
		expect(results()).toEqual([expect.stringContaining("late")]);
	});

	it("propagates abort while the invocation is still waiting for its work", async () => {
		const entered = Promise.withResolvers<TaskWork>();
		let cleaned = false;
		const start = (work: TaskWork) => {
			entered.resolve(work);
			return {
				finish: text,
				done: untilAborted(work.signal).finally(() => {
					cleaned = true;
				}),
			};
		};
		await setup(start, undefined, { yieldMs: 60_000 });
		const run = batch(fauxToolCall("work", {}));
		const work = await entered.promise;
		await h.session.abort();
		await run;
		expect(work.signal.aborted).toBe(true);
		expect(cleaned).toBe(true);
		expect(getToolResult(h, "work").isError).toBe(true);
		expect(results()).toEqual([]);
	});

	it.each([
		{ requested: 0, duration: 5_000 },
		{ requested: 4_999, duration: 5_000 },
		{ requested: 5_000, duration: 5_000 },
		{ requested: 20_000, duration: 20_000 },
		{ requested: undefined, duration: 30_000 },
		{ requested: null, duration: 30_000 },
		{ requested: 300_000, duration: 300_000 },
		{ requested: 300_001, duration: 300_000 },
		{ requested: 2_147_483_648, duration: 300_000 },
	])(
		"task__wait with wait_ms=$requested expires at $duration ms without stopping the job",
		async ({ requested, duration }) => {
			const done = Promise.withResolvers<string>();
			const entered = Promise.withResolvers<TaskWork>();
			const start = vi.fn((work: TaskWork) => {
				entered.resolve(work);
				return { finish: text, done: done.promise };
			});
			await setup(start);
			await batch(fauxToolCall("work", {}));
			const { signal } = await entered.promise;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const wait = () => batch(fauxToolCall("task__wait", requested === undefined ? {} : { wait_ms: requested }));
			const waiting = wait();
			await setImmediate();
			await vi.advanceTimersByTimeAsync(duration - 1);
			const early = h.eventsOfType("tool_execution_end").filter((e) => e.toolName === "task__wait");
			await vi.advanceTimersByTimeAsync(1);
			await waiting;
			const first = getMessageText(getToolResult(h, "task__wait"));
			const later = wait();
			await setImmediate();
			// The lower bound limits the requested window, not how soon results can return.
			await vi.advanceTimersByTimeAsync(1);
			done.resolve("final value");
			await later;
			expect(early).toHaveLength(0);
			expect(first).toContain(`Wait timed out after ${duration} ms. 1 running`);
			expect(signal.aborted).toBe(false);
			expect(getMessageText(getToolResult(h, "task__wait"))).toBe("Notification available.");
			expect(results()).toEqual([expect.stringContaining("final value")]);
			expect(start).toHaveBeenCalledTimes(1);
		},
	);

	it("lists elapsed time from launch and freezes it at completion, not delivery", async () => {
		const done = Promise.withResolvers<string>();
		const finishHook = Promise.withResolvers<void>();
		await setup(
			() => ({ finish: text, done: done.promise }),
			(pi) => {
				pi.on("tool_result", async (event) => {
					if (event.toolName === "work") await finishHook.promise;
				});
			},
		);
		vi.useFakeTimers({ toFake: ["performance"] });
		await batch(fauxToolCall("work", {}));
		vi.advanceTimersByTime(12_000);
		await batch(fauxToolCall("inspect_tasks", {}));
		expect(getMessageText(getToolResult(h, "inspect_tasks"))).toContain("running; elapsed 12.0s");
		vi.advanceTimersByTime(2_500);
		done.resolve("done");
		await setImmediate();
		vi.advanceTimersByTime(60_000);
		finishHook.resolve();
		await setImmediate();
		await h.session.waitForIdle();
		await batch(fauxToolCall("inspect_tasks", {}));
		expect(getMessageText(getToolResult(h, "inspect_tasks"))).toContain("completed; elapsed 14.5s");
		expect(getToolResult(h, "inspect_tasks").details).toMatchObject({ tasks: [{ elapsedMs: 14500 }] });
	});

	it.each(["reload", "shutdown"])("joins cleanup before %s invalidates the running tool", async (action) => {
		const entered = Promise.withResolvers<TaskWork>();
		const cleanup = Promise.withResolvers<void>();
		const order: string[] = [];
		await setup(
			(work) => {
				entered.resolve(work);
				return {
					finish: text,
					done: untilAborted(work.signal).finally(async () => {
						await cleanup.promise;
						order.push("cleaned");
					}),
				};
			},
			(pi) => {
				pi.on("session_shutdown", () => {
					order.push("unloaded");
				});
			},
		);
		await batch(fauxToolCall("work", {}));
		const work = await entered.promise;
		const closing = action === "reload" ? h.session.reload() : h.session.beginShutdown();
		await setImmediate();
		const before = { aborted: work.signal.aborted, order: order.slice() };
		cleanup.resolve();
		await closing;
		await h.session.waitForIdle();
		expect(before).toEqual({ aborted: true, order: [] });
		expect(order).toEqual(action === "reload" ? ["cleaned", "unloaded"] : ["cleaned"]);
		expect(results()).toEqual(action === "reload" ? [expect.stringContaining("cancelled")] : []);
	});

	it("keeps capacity for controls and nested work, not a 33rd live root", async () => {
		const jobs: TaskWork[] = [];
		await setup((work) => {
			jobs.push(work);
			return { finish: text, done: untilAborted(work.signal) };
		});
		await batch(...Array.from({ length: 33 }, () => fauxToolCall("work", {})));
		expect(jobs).toHaveLength(32);
		expect(getMessageText(getToolResult(h, "work"))).toMatch(/capacity/);
		const pending = jobs[0].executeTool("work", {});
		await setImmediate();
		expect(jobs).toHaveLength(33);
		await batch(fauxToolCall("task__cancel", { task_id: jobs[0].taskId }));
		expect(jobs[0].signal.aborted).toBe(true);
		expect((await pending).isError).toBe(true);
		expect(jobs[32].signal.aborted).toBe(true);
		await batch(fauxToolCall("work", {}));
		expect(jobs).toHaveLength(34);
	});
});

describe("managed nested calls", () => {
	it("can yield during slow child cleanup without reporting completion early", async () => {
		const started = Promise.withResolvers<string>();
		const stopping = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await setup(
			(work) => {
				started.resolve("parent finished");
				return {
					finish: text,
					done: untilAborted(work.signal).finally(() => {
						stopping.resolve();
						return release.promise;
					}),
				};
			},
			(pi) => {
				pi.registerTool({
					name: "outer",
					label: "Outer",
					description: "Outer",
					parameters: Type.Object({}),
					execute: (_args, { tasks }) =>
						tasks.run({ yieldMs: 100 }, (work) => {
							void work.executeTool("work", {});
							return { done: started.promise, finish: text };
						}),
				});
			},
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const run = batch(fauxToolCall("outer", {}));
		await stopping.promise;
		await vi.advanceTimersByTimeAsync(100);
		const before = h.session.messages.filter((message) => message.role === "toolResult").map(getMessageText);
		const early = results();
		release.resolve();
		await run;
		await setImmediate();
		await h.session.waitForIdle();
		expect(before).toEqual([expect.stringContaining("(outer) running.")]);
		expect(early).toEqual([]);
		expect(results()).toEqual([expect.stringContaining("parent finished")]);
	});

	it.each(["return", "throw", "ordinary"])("joins a dropped child on parent %s", async (mode) => {
		const child = Promise.withResolvers<void>();
		let cleaned = false;
		const parent = async (caller: Pick<TaskWork, "executeTool">) => {
			void caller.executeTool("work", {});
			await child.promise;
			if (mode === "throw") throw new Error("parent failed");
			return "parent finished";
		};
		await setup(
			(work) => {
				child.resolve();
				return {
					finish: text,
					done: untilAborted(work.signal).finally(async () => {
						await setImmediate();
						cleaned = true;
					}),
				};
			},
			(pi) => {
				pi.registerTool({
					name: "outer",
					label: "Outer",
					description: "Outer",
					parameters: Type.Object({}),
					async execute(_args, ctx) {
						if (mode === "ordinary") return text(await parent(ctx));
						return ctx.tasks.run({}, (work) => ({ finish: text, done: parent(work) }));
					},
				});
			},
		);
		await batch(fauxToolCall("outer", {}));
		expect(cleaned).toBe(true);
		expect(getToolResult(h, "outer").isError).toBe(mode === "throw");
		expect(results()).toEqual([]);
	});

	it("admits a late child only through the callable view, sends a prompt, and records it after agent_end", async () => {
		const go = Promise.withResolvers<void>();
		const woke = Promise.withResolvers<void>();
		const job = Promise.withResolvers<TaskWork>();
		await setup(
			(work) => {
				job.resolve(work);
				work.requestInput("need confirmation");
				return { finish: text, done: untilAborted(work.signal) };
			},
			(pi) => {
				const parent = async (work: TaskWork) => {
					await go.promise;
					const hidden = await work.executeTool("task__wait", {});
					const child = await work.executeTool("work", {});
					return [getMessageText(hidden.result), getMessageText(child.result)].join("; ");
				};
				pi.registerTool({
					name: "outer",
					label: "Outer",
					description: "Outer",
					parameters: Type.Object({}),
					async execute(_args, ctx) {
						return ctx.tasks.run({ yieldMs: 0 }, (work) => ({ finish: text, done: parent(work) }));
					},
				});
			},
		);
		await batch(fauxToolCall("outer", {}));
		h.session.subscribe((e) => {
			if (e.type === "agent_settled") woke.resolve();
		});
		go.resolve();
		await woke.promise;
		const { taskId } = await job.promise;
		const prompt = h.session.messages.find((m) => m.role === "custom" && m.customType === "task-input");
		expect(getMessageText(prompt)).toContain(taskId);
		expect(results()).toEqual([]);
		await batch(fauxToolCall("task__cancel", { task_id: taskId }));
		expect(results()).toEqual([expect.stringContaining("Tool task__wait not found; Task cancelled.")]);
		const result = h.session.messages.find((m) => m.role === "custom" && m.customType === "task-result");
		expect(result).toMatchObject({
			details: {
				nestedCalls: {
					complete: true,
					calls: [
						{ name: "task__wait", status: "error" },
						{ name: "work", status: "error" },
					],
				},
			},
		});
	});
});

describe("control boundaries", () => {
	it("does not let an ordinary relay detach work by supplying its own signal", async () => {
		const override = new AbortController();
		const child = Promise.withResolvers<TaskWork>();
		const parent = async (work: TaskWork) => {
			void work.executeTool("relay", {});
			await child.promise;
			return "parent done";
		};
		await setup(
			(work) => {
				child.resolve(work);
				return { finish: text, done: untilAborted(work.signal) };
			},
			(pi) => {
				pi.registerTool({
					name: "relay",
					label: "relay",
					description: "Relay",
					parameters: Type.Object({}),
					async execute(_args, ctx) {
						return (await ctx.executeTool("work", {}, { signal: override.signal })).result;
					},
				});
				pi.registerTool({
					name: "outer",
					label: "outer",
					description: "Outer",
					parameters: Type.Object({}),
					async execute(_args, ctx) {
						return ctx.tasks.run({}, (work) => ({ finish: text, done: parent(work) }));
					},
				});
			},
		);
		const run = batch(fauxToolCall("outer", {}));
		const work = await child.promise;
		await setImmediate();
		const stopped = work.signal.aborted;
		override.abort();
		await run;
		expect(stopped).toBe(true);
		expect(getMessageText(getToolResult(h, "outer"))).toBe("parent done");
	});

	it("does not let another tool or a replacement with the same name use the old actions", async () => {
		const work = Promise.withResolvers<TaskWork>();
		const read = vi.fn(() => ({ result: text("private") }));
		let replace = () => {};
		await setup(
			(ctx) => {
				work.resolve(ctx);
				return { finish: text, done: untilAborted(ctx.signal), actions: { read } };
			},
			(pi) => {
				const register = (name: string) =>
					pi.registerTool({
						name,
						label: name,
						description: name,
						parameters: Type.Object({ id: Type.String() }),
						async execute({ id }, ctx) {
							return ctx.tasks.act(id, "read");
						},
					});
				register("other");
				replace = () => register("work");
			},
		);
		await batch(fauxToolCall("work", {}));
		const { taskId } = await work.promise;
		await batch(fauxToolCall("other", { id: taskId }));
		expect(getToolResult(h, "other").isError).toBe(true);
		replace();
		expect(h.session.getToolDefinition("work")?.description).toBe("work");
		await batch(fauxToolCall("work", { id: taskId }));
		expect(getToolResult(h, "work").isError).toBe(true);
		expect(getMessageText(getToolResult(h, "work"))).toContain("No active work.read");
		expect(read).not.toHaveBeenCalled();
	});

	it("keeps a cancelled creator from starting another job or leaking a late nested call", async () => {
		const parent = Promise.withResolvers<TaskWork>();
		const started = vi.fn(() => ({ finish: text, done: Promise.resolve("unreachable") }));
		await setup(started, (pi) => {
			pi.registerTool({
				name: "outer",
				label: "outer",
				description: "Outer",
				parameters: Type.Object({}),
				async execute(_args, ctx) {
					return ctx.tasks.run({ yieldMs: 0 }, (work) => {
						parent.resolve(work);
						return { finish: text, done: untilAborted(work.signal) };
					});
				},
			});
		});
		await batch(fauxToolCall("outer", {}));
		const work = await parent.promise;
		await batch(fauxToolCall("task__cancel", { task_id: work.taskId }));
		await expect(work.executeTool("work", {})).rejects.toThrow();
		expect(started).not.toHaveBeenCalled();
	});
});
