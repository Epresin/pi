import { setImmediate } from "node:timers/promises";
import type { ToolExecution } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolCallEvent, ToolResultEvent } from "../../src/core/extensions/types.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getToolResult, type Harness } from "./harness.ts";

// Keep the live references but snapshot phases before the next callback can change them.
function traceExecutions() {
	const hooks: (ToolCallEvent | ToolResultEvent)[] = [];
	const observations: {
		id: string;
		execution: ToolExecution | undefined;
		phase: ToolExecution["phase"] | undefined;
		args: unknown;
		signal: AbortSignal | undefined;
	}[] = [];

	function observe(id: string, execution: ToolExecution | undefined, args: unknown) {
		observations.push({ id, execution, phase: execution?.phase, args, signal: execution?.signal });
	}

	function register(pi: ExtensionAPI) {
		pi.on("tool_call", (event, ctx) => {
			hooks.push(event);
			observe(event.toolCallId, ctx.execution, event.input);
		});
		pi.on("tool_result", (event, ctx) => {
			hooks.push(event);
			observe(event.toolCallId, ctx.execution, event.input);
		});
	}

	function completed(id: string, name: string, parent?: ToolExecution): ToolExecution {
		const seen = observations.filter((entry) => entry.id === id);
		const execution = seen[0]?.execution;
		if (!execution) throw new Error(`Missing tool_call execution for ${id}`);
		expect(seen.map((entry) => entry.phase)).toEqual(["preparing", "running", "finalizing"]);
		for (const entry of seen) {
			expect(entry.execution).toBe(execution);
			expect(entry.args).toBe(execution.args);
			expect(entry.signal).toBe(execution.signal);
		}
		expect(execution.phase).toBe("completed");
		expect(execution.signal).toBeDefined();
		expect(execution.toolName).toBe(name);
		expect(execution.toolCallId).toBe(id);
		expect(execution.rootToolCallId).toBe(parent?.rootToolCallId ?? id);
		expect(execution.parentToolCallId).toBe(parent?.toolCallId);
		expect(execution.parentToken).toBe(parent?.token);
		return execution;
	}

	return { register, observe, completed, observations, hooks };
}

describe("AgentSession tool execution context", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("shares a live execution across hooks, extension tools and nested base tool overrides", async () => {
		const trace = traceExecutions();
		const nested = new AbortController();
		const rootId = "provider/call/42";
		const relayId = `${rootId}/1`;
		const lookupId = `${relayId}/1`;
		const blockedId = `${relayId}/2`;
		harness = await createHarness({
			tools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Look up a key.",
					parameters: Type.Object({ key: Type.String() }),
					execute: async (args, ctx) => {
						trace.observe(ctx.execution.toolCallId, ctx.execution, args);
						ctx.execution.update({ content: [], details: {} });
						return { content: [{ type: "text", text: "private" }], details: { raw: true } };
					},
				},
			],
			extensionFactories: [
				trace.register,
				(pi) => {
					pi.on("tool_call", (event) => {
						if (event.toolName !== "lookup") return;
						if (event.input.key === "deny") return { block: true, reason: "denied" };
						event.input.key = "patched";
					});
					pi.on("tool_result", (event) => {
						if (event.toolName === "lookup") return { content: [{ type: "text", text: "public" }] };
					});
					pi.registerTool({
						name: "relay",
						label: "Relay",
						description: "Run both lookups.",
						parameters: Type.Object({}),
						execute: async (args, ctx) => {
							trace.observe(ctx.execution.toolCallId, ctx.execution, args);
							const allowed = await ctx.executeTool("lookup", { key: "original" });
							await ctx.executeTool("lookup", { key: "deny" });
							return { content: allowed.result.content, details: {} };
						},
					});
					pi.registerTool({
						name: "outer",
						label: "Outer",
						description: "Delegate to relay.",
						parameters: Type.Object({}),
						execute: async (args, ctx) => {
							trace.observe(ctx.execution.toolCallId, ctx.execution, args);
							return (await ctx.executeTool("relay", {}, { signal: nested.signal })).result;
						},
					});
				},
			],
		});
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("outer", {}, { id: rootId })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		const root = trace.completed(rootId, "outer");
		const relay = trace.completed(relayId, "relay", root);
		const lookup = trace.completed(lookupId, "lookup", relay);
		expect(root.signal).not.toBe(nested.signal);
		expect(relay.signal).toBe(nested.signal);
		expect(lookup.signal).toBe(nested.signal);
		expect(lookup.args).toEqual({ key: "patched" });
		const blocked = trace.observations.filter((entry) => entry.id === blockedId);
		expect(blocked.map((entry) => entry.phase)).toEqual(["preparing"]);
		expect(blocked[0].execution?.phase).toBe("failed");
		expect(blocked[0].execution?.parentToken).toBe(relay.token);
		expect(blocked[0].execution?.durationMs).toBeUndefined();

		const result = getToolResult(harness, "outer");
		expect(harness.session.messages.filter((message) => message.role === "toolResult")).toEqual([result]);
		expect(result.content).toEqual([{ type: "text", text: "public" }]);
		const durationMs = expect.any(Number);
		expect(result.nestedCalls).toStrictEqual({
			complete: true,
			calls: [
				{ id: relayId, name: "relay", arguments: {}, status: "ok", durationMs },
				{ id: lookupId, name: "lookup", arguments: { key: "original" }, status: "ok", durationMs },
				{ id: blockedId, name: "lookup", arguments: { key: "deny" }, status: "error", error: "denied", durationMs },
			],
		});
		const events = [
			...trace.hooks,
			...harness.eventsOfType("tool_execution_start"),
			...harness.eventsOfType("tool_execution_update"),
			...harness.eventsOfType("tool_execution_end"),
		];
		const lookupEvents = events.filter((event) => event.toolCallId === lookupId);
		expect(lookupEvents).toHaveLength(5);
		for (const event of lookupEvents) expect(event.parentToolCallId).toBe(relayId);
		for (const item of [...events, result]) {
			for (const key of ["execution", "token", "parentToken", "rootToolCallId", "signal", "update", "phase"]) {
				expect(item).not.toHaveProperty(key);
			}
		}
	});

	it.each([
		["same", "same"],
		["call", "call/1"],
	])("isolates nested records and usage when provider IDs %s and %s collide", async (firstId, secondId) => {
		function usage(input: number): Usage {
			return {
				input,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input,
				cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input, totalFromProvider: true },
			};
		}

		const finished: number[] = [];
		const stillPending: boolean[] = [];
		const parameters = Type.Object({ value: Type.Number() });
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "leaf",
						label: "Leaf",
						description: "Echo a value.",
						parameters,
						execute: async ({ value }) => {
							if (value === 1) await setImmediate();
							return { content: [{ type: "text", text: String(value) }], details: {}, usage: usage(value) };
						},
					});
					for (const [name, child, rate] of [
						["outer", "relay", 100],
						["relay", "leaf", 10],
					] as const) {
						pi.registerTool({
							name,
							label: name,
							description: `Delegate to ${child}.`,
							parameters,
							execute: async (args, ctx) => {
								const { result } = await ctx.executeTool(child, args);
								if (name === "outer") {
									finished.push(args.value);
									stillPending.push(agent.state.pendingToolCalls.has(ctx.execution.toolCallId));
								}
								return { content: result.content, details: {}, usage: usage(rate * args.value) };
							},
						});
					}
				},
			],
		});
		const { agent } = harness.session;
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("outer", { value: 1 }, { id: firstId }),
					// A preflight failure must not consume the next call's record.
					fauxToolCall("outer", {}, { id: secondId }),
					fauxToolCall("outer", { value: 2 }, { id: secondId }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(finished).toEqual([2, 1]);
		expect(stillPending).toEqual([true, true]);
		expect(agent.state.pendingToolCalls.size).toBe(0);
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results).toHaveLength(3);
		expect(results[1]).toMatchObject({ toolCallId: secondId, isError: true });
		expect(results[1].nestedCalls).toBeUndefined();
		expect(results[1].usage).toBeUndefined();
		for (const [result, id, value] of [
			[results[0], firstId, 1],
			[results[2], secondId, 2],
		] as const) {
			const durationMs = expect.any(Number);
			expect(result).toStrictEqual({
				role: "toolResult",
				toolCallId: id,
				toolName: "outer",
				content: [{ type: "text", text: String(value) }],
				details: {},
				isError: false,
				durationMs,
				timestamp: expect.any(Number),
				usage: usage(111 * value),
				nestedCalls: {
					complete: true,
					calls: [
						{ id: `${id}/1`, name: "relay", arguments: { value }, status: "ok", durationMs },
						{ id: `${id}/1/1`, name: "leaf", arguments: { value }, status: "ok", durationMs },
					],
				},
			});
		}
	});

	it("keeps concurrent calls from a codemode script distinct under the same parent", async () => {
		const trace = traceExecutions();
		const bothRunning = Promise.withResolvers<void>();
		let started = 0;
		harness = await createHarness({
			initialActiveToolNames: ["codemode"],
			extensionFactories: [
				createCodemodeExtension({ models: false }),
				trace.register,
				(pi) => {
					pi.registerTool({
						name: "echo",
						label: "Echo",
						description: "Wait for the other call before replying.",
						parameters: Type.Object({ text: Type.String() }),
						execute: async (args, ctx) => {
							trace.observe(ctx.execution.toolCallId, ctx.execution, args);
							if (++started === 2) bothRunning.resolve();
							await bothRunning.promise;
							return { content: [{ type: "text", text: args.text }], details: {} };
						},
					});
				},
			],
		});
		await harness.session.bindExtensions({});
		const id = "provider/script";
		const code = 'return (await Promise.all([tools.echo({text: "a"}), tools.echo({text: "b"})])).join("-");';
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code }, { id })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");

		expect(getToolResult(harness, "codemode").content[1]).toEqual({ type: "text", text: "a-b" });
		const root = trace.observations[0].execution;
		if (!root) throw new Error("Missing codemode execution");
		expect(root.rootToolCallId).toBe(id);
		expect(root.phase).toBe("completed");
		expect(trace.observations.at(-1)?.execution).toBe(root);
		const first = trace.completed(`${id}/1`, "echo", root);
		const second = trace.completed(`${id}/2`, "echo", root);
		expect(new Set([root.token, first.token, second.token]).size).toBe(3);
		expect(first.args).toEqual({ text: "a" });
		expect(second.args).toEqual({ text: "b" });
	});
});
