import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { Agent, type AgentTool, type ToolExecutionMode } from "../src/index.ts";

const names = ["first", "second", "third"];
const failure = new Error("local timeout");

type Fault = "assistant" | "start" | "update" | "end" | "prepare" | "write" | "published";

function fixture(mode: ToolExecutionMode, fault: Fault) {
	const bodies: string[] = [];
	const finalized: string[] = [];
	const writes: string[] = [];
	const events: string[] = [];
	let requests = 0;
	const tools: AgentTool[] = names.map((name) => ({
		name,
		label: name,
		description: name,
		parameters: obj({}),
		async execute(_params, { execution }) {
			bodies.push(name);
			execution.update({ content: [], details: {} });
			return { content: [{ type: "text", text: "before processing" }], details: {} };
		},
	}));
	const agent = new Agent({
		initialState: { tools },
		toolExecution: mode,
		streamFn() {
			if (++requests > 1) throw new Error("Unexpected retry");
			const stream = createAssistantMessageEventStream();
			// The provider can reuse an ID. Recovery must track positions, not IDs.
			const message = fauxAssistantMessage(
				names.map((name) => fauxToolCall(name, {}, { id: "same" })),
				{ stopReason: "toolUse" },
			);
			stream.push({ type: "done", reason: "toolUse", message });
			return stream;
		},
		afterToolCall: async ({ execution }) => {
			finalized.push(execution.toolName);
			return { content: [{ type: "text", text: `processed ${execution.toolName}` }] };
		},
		prepareToolResultMessage(execution, message) {
			if (fault === "prepare" && execution.toolName === "second") {
				message.content = [{ type: "text", text: "partially prepared" }];
				throw failure;
			}
		},
		host: {
			commitMessage(message) {
				if (message.role === "toolResult") {
					writes.push(message.toolName);
					if (fault === "write" && message.toolName === "second") throw failure;
				}
				return message;
			},
			onEvent(event) {
				events.push(event.type);
				if (fault === "assistant" && event.type === "message_end" && event.message.role === "assistant")
					throw failure;
				if (
					(event.type === "tool_execution_start" ||
						event.type === "tool_execution_update" ||
						event.type === "tool_execution_end") &&
					event.type === `tool_execution_${fault}` &&
					event.toolName === "second"
				)
					throw failure;
				if (
					fault === "published" &&
					event.type === "message_end" &&
					event.message.role === "toolResult" &&
					event.message.toolName === "second"
				)
					throw failure;
			},
		},
	});
	const results = () => agent.state.messages.flatMap((message) => (message.role === "toolResult" ? [message] : []));
	return { agent, bodies, finalized, writes, events, results };
}

describe("batch recovery", () => {
	it("answers calls in an accepted assistant message even if its publication fails", async () => {
		const { agent, bodies, results, writes } = fixture("parallel", "assistant");
		await expect(agent.prompt("go")).rejects.toBe(failure);
		expect(bodies).toEqual([]);
		expect(writes).toEqual(names);
		for (const m of results()) expect(m.content[0]).toMatchObject({ text: expect.stringMatching(/not started/i) });
	});

	it("notifies public observers of accepted results despite a host notification failure", async () => {
		const { agent } = fixture("parallel", "published");
		const observed: string[] = [];
		agent.subscribe((e) => {
			if (e.type === "message_end" && e.message.role === "toolResult") observed.push(e.message.toolName);
		});
		await expect(agent.prompt("go")).rejects.toBe(failure);
		expect(observed).toEqual(names);
	});

	it.each(["parallel", "sequential"] as const)("does not dispatch past a %s preflight failure", async (mode) => {
		const { agent, bodies, writes, results } = fixture(mode, "start");
		await expect(agent.prompt("go")).rejects.toBe(failure);
		expect(bodies).toEqual(mode === "parallel" ? [] : ["first"]);
		expect(writes).toEqual(names);
		for (const result of results().slice(bodies.length)) {
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/not (started|executed)/i) });
		}
	});

	it.each(["update", "end", "published"] as const)(
		"keeps each finalized result once on a parallel %s failure",
		async (fault) => {
			const { agent, bodies, finalized, writes, events, results } = fixture("parallel", fault);
			await expect(agent.prompt("go")).rejects.toBe(failure);
			expect(bodies).toEqual(names);
			expect(finalized.sort()).toEqual(names);
			expect(writes).toEqual(names);
			expect(results().map((m) => m.content)).toEqual(
				names.map((name) => [{ type: "text", text: `processed ${name}` }]),
			);
			expect(events.filter((e) => e === "agent_end")).toHaveLength(1);
		},
	);

	it("distinguishes a finished sequential call from the unstarted suffix", async () => {
		const { agent, bodies, results } = fixture("sequential", "end");
		await expect(agent.prompt("go")).rejects.toBe(failure);
		expect(bodies).toEqual(["first", "second"]);
		expect(results().map((m) => m.isError)).toEqual([false, false, true]);
		expect(results()[1].content[0]).toMatchObject({ text: "processed second" });
	});

	it("never publishes a half-prepared message or suggests replaying an executed tool", async () => {
		const { agent, results, writes } = fixture("parallel", "prepare");
		await expect(agent.prompt("go")).rejects.toBe(failure);
		expect(writes).toEqual(names);
		expect(results().map((m) => m.isError)).toEqual([false, true, false]);
		expect(results()[1].content[0]).toMatchObject({ text: expect.stringMatching(/side effects/i) });
		expect(results()[2].content[0]).toMatchObject({ text: "processed third" });
	});

	it("does not repair through a failing store or duplicate an accepted prefix", async () => {
		const { agent, results, writes } = fixture("parallel", "write");
		await expect(agent.prompt("go")).rejects.toBe(failure);
		expect(writes).toEqual(["first", "second"]);
		expect(results().map((m) => m.toolName)).toEqual(["first"]);
	});
});
