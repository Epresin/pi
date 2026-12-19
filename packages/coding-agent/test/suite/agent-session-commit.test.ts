import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

function tool(name: string, ran: string[]): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		async execute(_params, ctx) {
			ran.push(name);
			ctx.execution.update({ content: [], details: {} });
			return { content: [{ type: "text", text: name }], details: {} };
		},
	};
}

function calls(...names: string[]) {
	return fauxAssistantMessage(
		names.map((name) => fauxToolCall(name, {}, { id: name })),
		{ stopReason: "toolUse" },
	);
}

function results(manager: SessionManager): string[] {
	return manager
		.getBranch()
		.flatMap((e) => (e.type === "message" && e.message.role === "toolResult" ? [getMessageText(e.message)] : []));
}

describe("AgentSession message commit", () => {
	let harness: Harness | undefined;
	let directory: string;

	async function start(options: HarnessOptions = {}) {
		directory = mkdtempSync(join(tmpdir(), "pi-commit-"));
		harness = await createHarness({ ...options, sessionManager: SessionManager.create(directory, directory) });
		await harness.session.bindExtensions({});
		return harness;
	}

	afterEach(() => {
		vi.restoreAllMocks();
		harness?.cleanup();
		harness = undefined;
		rmSync(directory, { recursive: true, force: true });
	});

	it("commits replacements before observation and runs the committed assistant's calls", async () => {
		const ran: string[] = [];
		const original = calls("original");
		const order: string[] = [];
		const { session, sessionManager, setResponses } = await start({
			tools: [tool("original", ran), tool("replacement", ran)],
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async ({ message }) => {
						if (message.role === "assistant" && message.stopReason === "toolUse") {
							await setImmediate();
							return { message: { ...message, content: [fauxToolCall("replacement", {}, { id: "new" })] } };
						}
						if (message.role === "toolResult") {
							order.push(`hook:${results(sessionManager).length}`);
							return { message: { ...message, content: [{ type: "text", text: "published" }] } };
						}
					});
					pi.on("turn_end", (e) => {
						if (e.toolResults.length)
							order.push(`turn:${getMessageText(e.toolResults[0])}:${e.toolResultEntryIds.length}`);
					});
				},
			],
		});
		const observed: AgentMessage[] = [];
		session.subscribe((event) => {
			if (event.type !== "message_end") return;
			observed.push(event.message);
			if (event.message.role === "toolResult") {
				const disk = SessionManager.open(sessionManager.getSessionFile()!, directory);
				order.push(`observer:${results(disk).join()}`);
			}
		});
		let next: string[] = [];
		setResponses([
			original,
			(ctx) => {
				next = ctx.messages.filter((m) => m.role === "toolResult").map(getMessageText);
				return fauxAssistantMessage("done");
			},
		]);
		await session.prompt("run");
		expect(ran).toEqual(["replacement"]);
		expect(order).toEqual(["hook:0", "observer:published", "turn:published:1"]);
		expect(next).toEqual(["published"]);
		expect(session.messages).toEqual(observed);
		expect(original.content[0]).toMatchObject({ type: "toolCall", name: "original" });
	});

	it("rejects a failed append without advertising it, retrying it or inventing a provider error", async () => {
		const ran: string[] = [];
		const { session, sessionManager, setResponses, eventsOfType, faux } = await start({
			tools: [tool("first", ran), tool("second", ran)],
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		const failure = new Error("EPIPE: session storage");
		const persist = sessionManager._persist.bind(sessionManager);
		vi.spyOn(sessionManager, "_persist").mockImplementation((entry) => {
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "second")
				throw failure;
			persist(entry);
		});
		setResponses([calls("first", "second"), fauxAssistantMessage("not expected")]);
		await expect(session.prompt("run")).rejects.toBe(failure);
		expect(session.isIdle).toBe(true);
		expect(faux.state.callCount).toBe(1);
		expect(ran).toEqual(["first", "second"]);
		expect(eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(eventsOfType("agent_end")).toHaveLength(1);
		expect(eventsOfType("agent_settled")).toHaveLength(1);
		const disk = SessionManager.open(sessionManager.getSessionFile()!, directory);
		expect(results(disk)).toEqual(["first"]);
		expect(session.messages).toEqual(disk.buildSessionProjection().messages);
		expect(session.messages.at(-1)?.role).toBe("toolResult");
		expect(eventsOfType("message_end").map((e) => e.message)).toEqual(session.messages);
	});

	it("does not retry deferred writes through a broken store during settlement", async () => {
		const { session, sessionManager, setResponses, eventsOfType } = await start();
		const failure = new Error("session storage failed");
		const persist = sessionManager._persist.bind(sessionManager);
		let failures = 0;
		vi.spyOn(sessionManager, "_persist").mockImplementation((entry) => {
			if (entry.type === "message" && entry.message.role === "assistant") {
				failures++;
				throw failure;
			}
			if (entry.type === "custom_message") throw new Error("second failure");
			persist(entry);
		});
		setResponses([
			async () => {
				await session.sendCustomMessage(
					{ customType: "note", content: "later", display: false, details: {} },
					{ triggerTurn: false },
				);
				return fauxAssistantMessage("reply");
			},
		]);
		await expect(session.prompt("go")).rejects.toBe(failure);
		expect(failures).toBe(1);
		expect(session.isIdle).toBe(true);
		expect(eventsOfType("agent_settled")).toHaveLength(1);
	});

	it("does not persist a pending replacement after synchronous disposal", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { session, sessionManager, setResponses } = await start({
			extensionFactories: [
				(pi) => {
					pi.on("message_end", async ({ message }) => {
						if (message.role !== "assistant") return;
						entered.resolve();
						await gate.promise;
						return { message: { ...message, content: [{ type: "text", text: "late" }] } };
					});
				},
			],
		});
		setResponses([fauxAssistantMessage("done")]);
		const pending = session.prompt("start");
		await entered.promise;
		const leaf = sessionManager.getLeafId();
		session.dispose();
		gate.resolve();
		await pending;
		expect(sessionManager.getLeafId()).toBe(leaf);
	});

	it("keeps sync and async public observer errors out of tool results and retries", async () => {
		const report = vi.spyOn(console, "error").mockImplementation(() => {});
		const ran: string[] = [];
		const { session, sessionManager, setResponses, eventsOfType } = await start({
			tools: [tool("first", ran), tool("second", ran)],
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		session.subscribe((e) => {
			if (e.type === "tool_execution_update") throw new Error("EPIPE: observer");
		});
		session.subscribe(async (e) => {
			if (e.type === "message_end" && e.message.role === "toolResult") throw new Error("503 observer");
		});
		const received: string[] = [];
		session.subscribe((e) => {
			if (e.type === "message_end" && e.message.role === "toolResult") received.push(e.message.toolName);
		});
		setResponses([calls("first", "second"), fauxAssistantMessage("done")]);
		await session.prompt("run");
		await setImmediate();
		expect(ran).toEqual(["first", "second"]);
		expect(results(sessionManager)).toEqual(ran);
		expect(received).toEqual(ran);
		expect(eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(report).toHaveBeenCalledTimes(4);
	});
});
