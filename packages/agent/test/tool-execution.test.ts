import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type DirectToolOptions,
	executeToolDirect,
	type ToolExecution,
} from "../src/index.ts";
import { executeToolBatch, runToolCall } from "../src/tool-execution.ts";

const parameters = obj({ text: str() });
const echo: AgentTool<typeof parameters> = {
	name: "echo",
	label: "Echo",
	description: "Echo text",
	parameters,
	async execute({ text }) {
		return { content: [{ type: "text", text }], details: {} };
	},
};
const call = fauxToolCall("echo", { text: "original" }, { id: "provider/42" });
const options = { assistantMessage: fauxAssistantMessage(call), context: { messages: [] }, tools: [echo] };

describe("executeToolDirect", () => {
	it("passes trusted parameters through without preparation, validation or hooks", async () => {
		const schema = obj({ text: str({ minLength: 1 }) });
		const params = { text: "" };
		const ids: string[] = [];
		const tool: AgentTool<typeof schema, string> = {
			...echo,
			parameters: schema,
			prepareArguments() {
				throw new Error("Unexpected preparation");
			},
			async execute(input, { execution }) {
				expectTypeOf(input).toEqualTypeOf<{ text: string }>();
				expect(input).toBe(params);
				expect(execution.args).toBe(input);
				expect(execution.rootToolCallId).toBe(execution.toolCallId);
				expect(execution.parentToken).toBeUndefined();
				expect(execution.hasUpdateListener).toBe(false);
				ids.push(execution.toolCallId);
				const result = { content: [], details: input.text };
				execution.update(result);
				return result;
			},
		};

		expectTypeOf<DirectToolOptions<string>>().not.toHaveProperty("beforeToolCall");
		expectTypeOf<DirectToolOptions<string>>().not.toHaveProperty("afterToolCall");
		const result = await executeToolDirect(tool, params);
		expectTypeOf(result).toEqualTypeOf<AgentToolResult<string>>();
		expect(result.details).toBe("");
		await executeToolDirect(tool, params);
		expect(ids[0]).not.toBe(ids[1]);
	});

	it("isolates progress and lifetimes of overlapping calls with the same id", async () => {
		const release = Promise.withResolvers<void>();
		const views: AgentToolContext<string>["execution"][] = [];
		const tool: AgentTool<typeof parameters, string> = {
			...echo,
			async execute({ text }, { execution }) {
				views.push(execution);
				expect(execution.hasUpdateListener).toBe(true);
				if (text === "slow") await release.promise;
				const result = { content: [], details: text };
				execution.update(result);
				return result;
			},
		};
		const updates: string[] = [];
		const run = (text: string) =>
			executeToolDirect(
				tool,
				{ text },
				{
					toolCallId: "same",
					onUpdate: (partial) => {
						expectTypeOf(partial).toEqualTypeOf<AgentToolResult<string>>();
						updates.push(`${text}:${partial.details}`);
					},
				},
			);

		const pending = run("slow");
		await run("fast");
		const [slow, fast] = views;
		expect(slow.token).not.toBe(fast.token);
		expect(slow).toMatchObject({ toolCallId: "same", phase: "running" });
		expect(fast).toMatchObject({ toolCallId: "same", phase: "completed" });
		const lateUpdate = fast.update;
		lateUpdate({ content: [], details: "late" });
		release.resolve();
		await pending;
		expect(updates).toEqual(["fast:fast", "slow:slow"]);
	});

	it("passes cancellation to the body and rejects with the original thrown value", async () => {
		const reason = new Error("cancelled by caller");
		const signal = AbortSignal.abort(reason);
		let view: ToolExecution | undefined;
		const tool: typeof echo = {
			...echo,
			async execute(_params, { execution }) {
				view = execution;
				execution.signal?.throwIfAborted();
				throw new Error("Missing cancellation");
			},
		};

		await expect(executeToolDirect(tool, { text: "stop" }, { signal })).rejects.toBe(reason);
		expect(view?.signal).toBe(signal);
		expect(view?.phase).toBe("failed");
	});
});

describe("tool execution", () => {
	it("shares one live view across validation hooks, body, updates and finalization without touching the call", async () => {
		const signal = new AbortController().signal;
		const views: ToolExecution[] = [];
		const phases: string[] = [];
		const args: unknown[] = [];
		let lateUpdate: AgentToolUpdateCallback | undefined;
		const seen: string[] = [];
		const tool: typeof echo = {
			...echo,
			prepareArguments: () => ({ text: "prepared" }),
			async execute(input, ctx) {
				views.push(ctx.execution);
				phases.push(ctx.execution.phase);
				args.push(input);
				lateUpdate = ctx.execution.update;
				ctx.execution.update({ content: [], details: {} });
				return { content: [{ type: "text", text: input.text }], details: {} };
			},
		};
		const outcome = await runToolCall(call, {
			...options,
			tools: [tool],
			signal,
			beforeToolCall: async (ctx) => {
				views.push(ctx.execution);
				phases.push(ctx.execution.phase);
				args.push(ctx.args);
				const input = ctx.args as { text: string };
				input.text += " by hook";
				return undefined;
			},
			onUpdate: async () => {
				await Promise.resolve();
				seen.push("update");
			},
			afterToolCall: async (ctx) => {
				views.push(ctx.execution);
				phases.push(ctx.execution.phase);
				args.push(ctx.args);
				seen.push("after");
				return { details: ctx.execution.durationMs };
			},
		});
		lateUpdate?.({ content: [], details: {} });
		await Promise.resolve();
		expect(seen).toEqual(["update", "after"]);
		expect(phases).toEqual(["preparing", "running", "finalizing"]);
		const execution = views[0]!;
		expect(views[1]).toBe(execution);
		expect(views[2]).toBe(execution);
		expect(args.every((value) => value === execution.args)).toBe(true);
		expect(execution).toMatchObject({
			toolCallId: call.id,
			rootToolCallId: call.id,
			toolName: echo.name,
			phase: "completed",
		});
		expect(execution.signal).toBe(signal);
		expect(execution.parentToken).toBeUndefined();
		expect(Reflect.set(execution, "phase", "running")).toBe(false);
		expect(execution.durationMs).toBe(outcome.durationMs);
		expect(outcome.result.details).toBe(outcome.durationMs);
		expect(outcome.result.content).toEqual([{ type: "text", text: "prepared by hook" }]);
		expect(call.arguments).toEqual({ text: "original" });
		expect(structuredClone(outcome)).toEqual(outcome);
	});

	it("keeps identical provider ids independent, and links nested executions by identity", async () => {
		const parents: ToolExecution[] = [];
		const children: ToolExecution[] = [];
		await Promise.all(
			[1, 2].map(() =>
				runToolCall(call, {
					...options,
					beforeToolCall: async ({ execution }) => {
						parents.push(execution);
						await runToolCall(fauxToolCall("echo", call.arguments, { id: "child" }), {
							...options,
							parent: execution,
							beforeToolCall: async (child) => {
								children.push(child.execution);
								return undefined;
							},
						});
						return undefined;
					},
				}),
			),
		);
		expect(new Set([...parents, ...children].map((view) => view.token)).size).toBe(4);
		for (const [index, child] of children.entries()) {
			expect(child.parentToken).toBe(parents[index].token);
			expect(child.parentToolCallId).toBe(call.id);
			expect(child.rootToolCallId).toBe(call.id);
		}
	});

	it.each(["direct", "pipeline"])("keeps synchronous listener errors outside the %s tool body", async (entry) => {
		const failure = new Error("broken listener");
		const steps: string[] = [];
		let view: ToolExecution | undefined;
		const tool: typeof echo = {
			...echo,
			async execute(_params, { execution }) {
				view = execution;
				try {
					execution.update({ content: [], details: "first" });
				} catch {
					steps.push("tool caught listener failure");
				}
				execution.update({ content: [], details: "second" });
				steps.push("body settled");
				return { content: [], details: {} };
			},
		};
		const onUpdate = ({ details }: AgentToolResult<string>) => {
			if (details === "first") throw failure;
			return new Promise<void>((resolve) =>
				setImmediate(() => {
					steps.push("update settled");
					resolve();
				}),
			);
		};
		const pending =
			entry === "direct"
				? executeToolDirect(tool, { text: "ok" }, { onUpdate })
				: runToolCall(call, {
						...options,
						tools: [tool],
						onUpdate,
						afterToolCall: async () => {
							steps.push("after");
							return undefined;
						},
					});
		await expect(pending).rejects.toBe(failure);
		expect(steps).toEqual(["body settled", "update settled"]);
		expect(view?.phase).toBe("failed");
	});

	it("observes an early listener rejection immediately but waits for the body and all updates to finish", async () => {
		const failure = new Error("progress sink failed");
		const order: string[] = [];
		const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));
		const tool: typeof echo = {
			...echo,
			async execute(_params, { execution }) {
				execution.update({ content: [], details: "fail" });
				await nextTick();
				execution.update({ content: [], details: "last" });
				order.push("body settled");
				return { content: [], details: {} };
			},
		};
		const pending = runToolCall(call, {
			...options,
			tools: [tool],
			onUpdate: async ({ details }) => {
				if (details === "fail") throw failure;
				await nextTick();
				order.push("update settled");
			},
		});
		await expect(pending).rejects.toBe(failure);
		expect(order).toEqual(["body settled", "update settled"]);
	});

	it("accepts a caller's typed partial result handler", async () => {
		const progress: number[] = [];
		const tool: AgentTool<typeof parameters, { bytes: number }> = {
			...echo,
			async execute(_args, ctx) {
				const result = { content: [], details: { bytes: 42 } };
				ctx.execution.update(result);
				return result;
			},
		};
		await runToolCall(call, {
			...options,
			tools: [tool],
			onUpdate: (partial: AgentToolResult<{ bytes: number }>) => {
				progress.push(partial.details.bytes);
			},
		});
		expect(progress).toEqual([42]);
	});

	it("marks a preflight hook interrupted by its signal as aborted even when it throws", async () => {
		const controller = new AbortController();
		let view: ToolExecution | undefined;
		const result = await runToolCall(call, {
			...options,
			signal: controller.signal,
			beforeToolCall: async ({ execution }) => {
				view = execution;
				controller.abort(new Error("cancelled while waiting for approval"));
				controller.signal.throwIfAborted();
				return undefined;
			},
		});
		expect(result.result.content).toEqual([{ type: "text", text: "cancelled while waiting for approval" }]);
		expect(view?.durationMs).toBeUndefined();
		expect(view?.phase).toBe("aborted");
	});

	it.each(["blocked", "before", "body", "after", "recovered"])("settles the view on %s", async (mode) => {
		const steps: string[] = [];
		let view: ToolExecution | undefined;
		const outcome = await runToolCall(call, {
			...options,
			tools: [
				{
					...echo,
					async execute() {
						steps.push("body");
						if (mode === "body" || mode === "recovered") throw new Error("body failed");
						return { content: [], details: {} };
					},
				},
			],
			beforeToolCall: async ({ execution }) => {
				view = execution;
				if (mode === "before") throw new Error("before failed");
				return { block: mode === "blocked" };
			},
			afterToolCall: async () => {
				steps.push("after");
				if (mode === "after") throw new Error("after failed");
				return mode === "recovered" ? { isError: false, content: [] } : undefined;
			},
		});
		const skipped = mode === "blocked" || mode === "before";
		expect(steps).toEqual(skipped ? [] : ["body", "after"]);
		expect(view?.durationMs === undefined).toBe(skipped);
		expect(outcome.isError).toBe(mode !== "recovered");
		expect(view?.phase).toBe(outcome.isError ? "failed" : "completed");
	});

	it.each(["completed", "failed"])(
		"keeps a running tool's %s outcome when cancellation races with settlement",
		async (phase) => {
			const controller = new AbortController();
			let view: ToolExecution | undefined;
			const outcome = await runToolCall(call, {
				...options,
				signal: controller.signal,
				tools: [
					{
						...echo,
						async execute(_args, { execution }) {
							view = execution;
							controller.abort();
							if (phase === "failed") throw new Error("unrelated failure");
							return { content: [], details: {} };
						},
					},
				],
			});
			expect(view?.signal?.aborted).toBe(true);
			expect(view?.phase).toBe(phase);
			expect(outcome.isError).toBe(phase === "failed");
		},
	);

	it.each(["sequential", "parallel"] as const)(
		"pairs %s message preparation with the original execution, not its id",
		async (toolExecution) => {
			const verified: ToolExecution[] = [];
			const committed: ToolExecution[] = [];
			const starts: unknown[] = [];
			const calls = [call, fauxToolCall("echo", {}, { id: call.id }), call];
			const batch = await executeToolBatch(
				calls,
				{ messages: [], tools: [echo] },
				fauxAssistantMessage(calls),
				{
					model: fauxProvider().getModel(),
					convertToLlm: () => [],
					toolExecution,
					beforeToolCall: async ({ execution }) => {
						verified.push(execution);
						return undefined;
					},
					prepareToolResultMessage: async (execution, message) => {
						await Promise.resolve();
						committed.push(execution);
						message.details = { index: verified.indexOf(execution) };
					},
				},
				undefined,
				(event) => {
					if (event.type === "message_start" && event.message.role === "toolResult")
						starts.push(event.message.details);
				},
			);
			expect(committed).toHaveLength(2);
			expect(committed[0]).toBe(verified[0]);
			expect(committed[1]).toBe(verified[1]);
			expect(starts).toEqual([{ index: 0 }, {}, { index: 1 }]);
			expect(structuredClone(batch.messages)).toEqual(batch.messages);
		},
	);

	it("aborts already prepared siblings without dispatching them or forgetting a result", async () => {
		const controller = new AbortController();
		const calls = [call, fauxToolCall("echo", call.arguments), fauxToolCall("echo", call.arguments)];
		const events: AgentEvent[] = [];
		const views: ToolExecution[] = [];
		const phases: string[] = [];
		const batch = await executeToolBatch(
			calls,
			{ messages: [], tools: [echo] },
			fauxAssistantMessage(calls),
			{
				model: fauxProvider().getModel(),
				convertToLlm: () => [],
				beforeToolCall: async ({ execution }) => {
					views.push(execution);
					if (views.length === 2) {
						phases.push(...views.map((view) => view.phase));
						controller.abort();
					}
					return undefined;
				},
			},
			controller.signal,
			(event) => {
				events.push(event);
			},
		);
		expect(phases).toEqual(["prepared", "preparing"]);
		expect(views.map((view) => view.phase)).toEqual(["aborted", "aborted"]);
		expect(batch.messages.map((msg) => msg.toolCallId)).toEqual(calls.map(({ id }) => id));
		expect(batch.messages.every((msg) => msg.isError && msg.durationMs === undefined)).toBe(true);
		expect(events.filter((event) => event.type === "tool_execution_end").map((event) => event.toolCallId)).toEqual([
			calls[1].id,
			calls[2].id,
			calls[0].id,
		]);
		expect(structuredClone(events)).toEqual(events);
	});
});
