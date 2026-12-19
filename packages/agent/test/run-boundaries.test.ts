import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import {
	Agent,
	type AgentEvent,
	type AgentLoopConfig,
	type AgentMessage,
	agentLoop,
	agentLoopContinue,
	type StreamFn,
} from "../src/index.ts";

const prompt = { role: "user", content: "prompt", timestamp: 1 } as const;
const queued = { role: "user", content: "queued", timestamp: 2 } as const;

function respond(message = fauxAssistantMessage("ok")) {
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "done", reason: "stop", message });
	return stream;
}

describe("Agent run boundaries", () => {
	it("wakes the host for steering only, without changing either queue", () => {
		const wakeups: boolean[] = [];
		const agent = new Agent({
			streamFn: () => respond(),
			host: {
				commitMessage: async (draft) => draft,
				onSteer: () => wakeups.push(agent.hasQueuedMessages("steering")),
			},
		});
		agent.followUp(prompt);
		expect(agent.hasQueuedMessages()).toBe(true);
		expect(agent.hasQueuedMessages("steering")).toBe(false);
		agent.steer(queued);
		expect(wakeups).toEqual([true]);
		expect(agent.peekQueuedMessages()).toEqual([queued]);
		agent.clearSteeringQueue();
		expect(agent.hasQueuedMessages("steering")).toBe(false);
		expect(agent.peekQueuedMessages()).toEqual([prompt]);
	});

	it.each(["turn_end", "prepareNextTurn", "prepareRequest", "transformContext", "convertToLlm", "getApiKey"] as const)(
		"does not enter a provider with an aborted signal from %s",
		async (point) => {
			const signals: boolean[] = [];
			const abortAt = (phase: string) => {
				if (point === phase && signals.length === 1) agent.abort();
			};
			const agent = new Agent({
				initialState: {
					tools: [
						{
							name: "noop",
							label: "noop",
							description: "noop",
							parameters: obj({}),
							execute: async () => ({ content: [], details: {} }),
						},
					],
				},
				streamFn: (_model, _ctx, options) => {
					signals.push(options?.signal?.aborted === true);
					return signals.length === 1
						? respond(fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }))
						: respond();
				},
				prepareNextTurn: () => {
					abortAt("prepareNextTurn");
					return undefined;
				},
				prepareRequest: () => {
					abortAt("prepareRequest");
				},
				transformContext: async (ms) => {
					abortAt("transformContext");
					return ms;
				},
				convertToLlm: async () => {
					abortAt("convertToLlm");
					return [];
				},
				getApiKey: async () => {
					abortAt("getApiKey");
					return "unused";
				},
			});
			const end: AgentMessage[][] = [];
			agent.subscribe((event) => {
				if (event.type === "turn_end") abortAt("turn_end");
				if (event.type === "agent_end") end.push(event.messages);
			});
			await agent.prompt(prompt);
			expect(signals).toEqual([false]);
			expect(agent.state.messages.slice(-2)).toMatchObject([
				{ role: "toolResult", isError: false },
				{ role: "assistant", stopReason: "aborted" },
			]);
			expect(end).toHaveLength(1);
		},
	);

	it("keeps a queued message available when cancellation wins during preparation", async () => {
		let requests = 0;
		const agent = new Agent({
			streamFn: () => {
				requests++;
				if (requests === 1) agent.steer(queued);
				return respond();
			},
			prepareNextTurn: () => {
				agent.abort();
				return undefined;
			},
		});
		await agent.prompt(prompt);
		expect(requests).toBe(1);
		expect(agent.peekQueuedMessages()).toEqual([queued]);
		expect(agent.state.messages).not.toContain(queued);
	});

	it("closes a withdrawn queue-only turn without fabricating a response", async () => {
		const turns: string[] = [];
		let requests = 0;
		const agent = new Agent({
			streamFn: () => {
				if (++requests === 1) agent.steer(queued);
				return respond();
			},
		});
		agent.subscribe((event) => {
			if (event.type.startsWith("turn_")) turns.push(event.type);
			if (event.type === "turn_start" && requests === 1) agent.clearAllQueues();
		});
		await agent.prompt(prompt);
		expect(requests).toBe(1);
		expect(agent.state.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
		expect(turns).toEqual(["turn_start", "turn_end", "turn_start", "turn_cancelled"]);
	});

	it.each(["all", "one-at-a-time"] as const)(
		"keeps retained %s steering ahead of a newer prompt",
		async (steeringMode) => {
			const requests: string[][] = [];
			const agent = new Agent({
				steeringMode,
				streamFn: (_model, ctx) => {
					requests.push(ctx.messages.flatMap((m) => (m.role === "user" ? [String(m.content)] : [])));
					if (requests.length === 1) {
						agent.steer(queued);
						agent.steer({ ...queued, content: "other" });
						agent.abort();
					}
					return respond();
				},
			});
			await agent.prompt(prompt);
			await agent.prompt({ ...prompt, content: "newer" });
			expect(requests).toEqual([["prompt"], ["prompt", "queued", "other", "newer"]]);
			expect(agent.hasQueuedMessages()).toBe(false);
		},
	);

	it("continues for tool results when the user withdraws the only steering message", async () => {
		const users: string[][] = [];
		const agent = new Agent({
			streamFn: (_model, ctx) => {
				users.push(ctx.messages.flatMap((m) => (m.role === "user" ? [String(m.content)] : [])));
				if (users.length === 1) {
					agent.steer(queued);
					return respond(fauxAssistantMessage(fauxToolCall("missing", {}), { stopReason: "toolUse" }));
				}
				return respond();
			},
			prepareNextTurn: () => {
				agent.clearSteeringQueue();
				return undefined;
			},
		});
		await agent.prompt(prompt);
		expect(users).toEqual([["prompt"], ["prompt"]]);
	});
});

describe("low-level agent stream settlement", () => {
	it("closes the prior turn and opens the failure turn once when the next preparation throws", async () => {
		const streamFn: StreamFn = () => respond();
		const config: AgentLoopConfig = {
			model: new Agent({ streamFn }).state.model,
			convertToLlm: () => [],
			finishTurn: () => ({ action: "continue" }),
			prepareNextTurn: () => {
				throw new Error("local timeout");
			},
		};
		const stream = agentLoop([prompt], { messages: [] }, config, undefined, streamFn);
		const turns: string[] = [];
		for await (const event of stream)
			if (event.type === "turn_start" || event.type === "turn_end") turns.push(event.type);
		expect(turns).toEqual(["turn_start", "turn_end", "turn_start", "turn_end"]);
		expect((await stream.result()).at(-1)).toMatchObject({ stopReason: "error", errorMessage: "local timeout" });
	});

	it.each(["prompt", "continue"] as const)(
		"settles iteration and result when %s preparation rejects",
		async (mode) => {
			const streamFn: StreamFn = () => respond();
			const agent = new Agent({ streamFn });
			const config: AgentLoopConfig = {
				model: agent.state.model,
				convertToLlm: () => [],
				prepareRequest: async () => {
					throw Error("local failure");
				},
			};
			const stream =
				mode === "prompt"
					? agentLoop([prompt], { messages: [] }, config, undefined, streamFn)
					: agentLoopContinue({ messages: [prompt] }, config, undefined, streamFn);
			const events: AgentEvent[] = [];
			for await (const event of stream) events.push(event);
			const messages = await stream.result();
			expect(events.at(-1)).toMatchObject({ type: "agent_end", messages });
			expect(messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: "local failure",
			});
		},
		1500,
	);
});
