import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "../src/index.ts";

const input = { role: "user", content: "draft", timestamp: 1 } as const;

function respond(...messages: ReturnType<typeof fauxAssistantMessage>[]): StreamFn {
	return () => {
		const message = messages.shift();
		if (!message) throw new Error("unexpected provider request");
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		return stream;
	};
}

describe("Agent transcript host", () => {
	afterEach(() => vi.restoreAllMocks());

	it("uses accepted values for prompts, queued input, continuations and run events", async () => {
		const accepted: AgentMessage[] = [];
		const published: AgentMessage[] = [];
		const requests: string[][] = [];
		const reply = respond(fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three"));
		const agent = new Agent({
			host: {
				async commitMessage(draft) {
					const message = draft.role === "user" ? { ...draft, content: "accepted" } : draft;
					accepted.push(message);
					return message;
				},
			},
			streamFn: (model, context, options) => {
				requests.push(context.messages.flatMap((m) => (m.role === "user" ? [String(m.content)] : [])));
				return reply(model, context, options);
			},
		});
		agent.subscribe((event) => {
			if (event.type === "message_end") published.push(event.message);
		});
		agent.followUp(input);
		await agent.prompt(input);
		agent.steer(input);
		await agent.continue();
		expect(input.content).toBe("draft");
		expect(requests).toEqual([["accepted"], ["accepted", "accepted"], ["accepted", "accepted", "accepted"]]);
		expect(accepted).toHaveLength(6);
		for (const [index, message] of accepted.entries()) {
			expect(agent.state.messages[index]).toBe(message);
			expect(published[index]).toBe(message);
		}
	});

	it("accepts the synthetic failure through the same host before publishing it", async () => {
		const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "edited" });
		const agent = new Agent({
			streamFn: () => {
				throw new Error("broken");
			},
			host: { commitMessage: (m) => (m.role === "assistant" ? failure : m) },
		});
		const seen: AgentMessage[] = [];
		agent.subscribe((e) => {
			if (e.type === "message_end" && e.message.role === "assistant") seen.push(e.message);
			if (e.type === "turn_end") seen.push(e.message);
			if (e.type === "agent_end") seen.push(...e.messages);
		});
		await agent.prompt(input);
		expect(seen).toHaveLength(3);
		for (const message of seen) expect(message).toBe(failure);
		expect(agent.state.messages.at(-1)).toBe(failure);
	});

	it.each(["commit", "role", "event"])("does not turn a local failure (%s) into an assistant message", async (at) => {
		const error = new Error("local timeout");
		const commits: string[] = [];
		const events: AgentEvent[] = [];
		const agent = new Agent({
			streamFn: respond(),
			host: {
				commitMessage(message) {
					commits.push(message.role);
					if (at === "commit") throw error;
					if (at === "role") return fauxAssistantMessage("wrong role");
					return message;
				},
				onEvent(event) {
					if (at === "event" && event.type === "message_start") throw error;
				},
			},
		});
		agent.subscribe((e) => {
			events.push(e);
		});
		if (at === "role") await expect(agent.prompt(input)).rejects.toThrow("role");
		else await expect(agent.prompt(input)).rejects.toBe(error);
		expect(commits).toEqual(at === "event" ? [] : ["user"]);
		expect(agent.state.messages).toEqual([]);
		expect(events.filter((e) => e.type === "agent_end")).toHaveLength(1);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("finishes observers once and preserves the original write error if host cleanup also fails", async () => {
		const report = vi.spyOn(console, "error").mockImplementation(() => {});
		const failure = new Error("append failed");
		const ends: string[] = [];
		const agent = new Agent({
			streamFn: respond(),
			host: {
				commitMessage() {
					throw failure;
				},
				onEvent(e) {
					if (e.type === "agent_end") throw new Error("cleanup failed");
				},
			},
		});
		agent.subscribe(async (e) => {
			if (e.type === "agent_end") {
				await setImmediate();
				ends.push(e.type);
			}
		});
		await expect(agent.prompt(input)).rejects.toBe(failure);
		expect(ends).toEqual(["agent_end"]);
		expect(report).toHaveBeenCalledTimes(1);
	});

	it("drains running siblings before surfacing a required host error", async () => {
		const failed = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const error = new Error("host failed");
		const tool: AgentTool = {
			name: "perform",
			label: "perform",
			description: "perform",
			parameters: obj({}),
			async execute(_params, { execution }) {
				if (execution.toolCallId === "slow") await release.promise;
				return { content: [], details: {} };
			},
		};
		const agent = new Agent({
			initialState: { tools: [tool] },
			streamFn: respond(
				fauxAssistantMessage(
					["slow", "fast"].map((id) => fauxToolCall("perform", {}, { id })),
					{ stopReason: "toolUse" },
				),
			),
			host: {
				commitMessage: (m) => m,
				onEvent(event) {
					if (event.type === "tool_execution_end" && event.toolCallId === "fast") {
						failed.resolve();
						throw error;
					}
				},
			},
		});
		const pending = agent.prompt(input).catch((err: unknown) => err);
		await failed.promise;
		await setImmediate();
		const busy = agent.state.isStreaming;
		release.resolve();
		expect(await pending).toBe(error);
		expect(busy).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("isolates rejected observers, waits for siblings and keeps their processed results in source order", async () => {
		const report = vi.spyOn(console, "error").mockImplementation(() => {});
		const slow = Promise.withResolvers<void>();
		const fast = Promise.withResolvers<void>();
		const tool = (name: string): AgentTool => ({
			name,
			label: name,
			description: name,
			parameters: obj({}),
			async execute(_params, { execution }) {
				execution.update({ content: [], details: {} });
				if (name === "slow") await slow.promise;
				return { content: [{ type: "text", text: "raw" }], details: {} };
			},
		});
		const names = ["slow", "fast"];
		const agent = new Agent({
			initialState: { tools: names.map(tool) },
			streamFn: respond(
				fauxAssistantMessage(
					names.map((name) => fauxToolCall(name, {}, { id: "same" })),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			),
			afterToolCall: async ({ toolCall }) => ({ content: [{ type: "text", text: toolCall.name }] }),
		});
		const ends: string[] = [];
		agent.subscribe(async (event) => {
			if (
				event.type === "tool_execution_update" ||
				event.type === "tool_execution_end" ||
				event.type === "agent_end"
			)
				throw new Error("observer");
		});
		agent.subscribe((event) => {
			if (event.type === "agent_end") ends.push("end");
			if (event.type === "tool_execution_end") {
				ends.push(event.toolName);
				if (event.toolName === "fast") fast.resolve();
			}
		});
		const pending = agent.prompt(input);
		await fast.promise;
		expect(agent.state.isStreaming).toBe(true);
		expect(agent.state.pendingToolCalls.has("same")).toBe(true);
		slow.resolve();
		await pending;
		expect(ends).toEqual(["fast", "slow", "end"]);
		expect(agent.state.messages.flatMap((m) => (m.role === "toolResult" ? [m.content] : []))).toEqual(
			names.map((text) => [{ type: "text", text }]),
		);
		expect(report).toHaveBeenCalledTimes(5);
	});
});
