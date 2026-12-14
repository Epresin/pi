import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";

function promptWithQueue(run: Harness, queue: "steer" | "followUp", response = fauxAssistantMessage("done")) {
	run.setResponses([
		async () => {
			await run.session[queue]("waiting");
			return response;
		},
		response,
	]);
	return run.session.prompt("start");
}

function expectStillQueued(harness: Harness) {
	const { session } = harness;
	expect(session.isIdle).toBe(true);
	expect(getUserTexts(harness)).toEqual(["start"]);
	expect(session.pendingMessageCount).toBe(1);
	expect(session.agent.peekQueuedMessages().map(getMessageText)).toEqual(["waiting"]);
}

describe("AgentSession run reliability", () => {
	let harness: Harness | undefined;

	async function start(tools: AgentTool[] = []) {
		harness = await createHarness({ tools, settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } } });
		return harness;
	}

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	// #9124: keep the aborted assistant after the tool result without sending another request.
	it("persists an aborted tool turn without consuming steering or calling the provider again", async () => {
		const started = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for cancellation",
			parameters: Type.Object({}),
			async execute(_params, { execution: { signal } }) {
				started.resolve();
				await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
				throw new Error("Operation aborted");
			},
		};
		const run = await start([tool]);
		run.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("unexpected continuation"),
		]);
		const prompt = run.session.prompt("start");
		await Promise.race([started.promise, prompt]);
		await run.session.steer("waiting");
		await run.session.abort();
		await prompt;

		const messages = run.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
		expect(messages.slice(-2)).toMatchObject([
			{ role: "toolResult", isError: true, content: [{ type: "text", text: "Operation aborted" }] },
			{ role: "assistant", stopReason: "aborted" },
		]);
		expect(run.faux.state.callCount).toBe(1);
		expectStillQueued(run);
	});

	it.each(["steer", "followUp"] as const)("can withdraw %s during next-turn preparation", async (queue) => {
		const run = await start();
		const { session } = run;
		const preparing = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const prepare = session.agent.prepareNextTurnWithContext;
		session.agent.prepareNextTurnWithContext = async (turn, signal) => {
			preparing.resolve("preparing");
			await release.promise;
			return prepare?.(turn, signal);
		};

		const prompt = promptWithQueue(run, queue);
		await expect(Promise.race([preparing.promise, prompt])).resolves.toBe("preparing");
		const removed = session.clearQueue();
		release.resolve();
		await prompt;

		expect(removed[queue === "steer" ? "steering" : "followUp"]).toEqual(["waiting"]);
		expect(getUserTexts(run)).toEqual(["start"]);
		expect(run.faux.state.callCount).toBe(1);
		expect(session.pendingMessageCount).toBe(0);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it.each(["steer", "followUp"] as const)("keeps %s queued after a local preparation timeout", async (queue) => {
		const run = await start();
		const { session } = run;
		const prepare = vi.fn(() => {
			throw new Error("timeout");
		});
		session.agent.prepareNextTurnWithContext = prepare;

		// Settlement and queue state must not depend on whether the host propagates the error.
		await Promise.allSettled([promptWithQueue(run, queue)]);

		expect(prepare).toHaveBeenCalledOnce();
		expect(run.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(run.eventsOfType("agent_end")).toMatchObject([{ willRetry: false }]);
		expect(run.faux.state.callCount).toBe(1);
		expectStillQueued(run);
	});

	it("leaves the unaccepted suffix of an all-mode batch queued on cancellation", async () => {
		const run = await start();
		const { session } = run;
		session.setSteeringMode("all");
		run.setResponses([
			async () => {
				await session.steer("first");
				await session.steer("waiting");
				return fauxAssistantMessage("done");
			},
		]);
		session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "user" && getMessageText(event.message) === "first")
				void session.abort();
		});
		await session.prompt("start");
		expect(getUserTexts(run)).toEqual(["start", "first"]);
		expect(session.getSteeringMessages()).toEqual(["waiting"]);
		expect(session.agent.peekQueuedMessages().map(getMessageText)).toEqual(["waiting"]);
		expect(run.faux.state.callCount).toBe(1);
	});

	it("keeps previous steering ahead of a new prompt and startup input behind it", async () => {
		const run = await start();
		const { session } = run;
		await promptWithQueue(
			run,
			"steer",
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
		);
		expectStillQueued(run);
		const seen: string[][] = [];
		run.setResponses([
			(ctx) => {
				seen.push(ctx.messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage("reply");
			},
		]);
		session.agent.subscribe(async (event) => {
			if (event.type === "agent_start") await session.steer("newest");
		});
		await session.prompt("resume");
		expect(seen).toEqual([["start", "waiting", "resume", "newest"]]);
		expect(session.pendingMessageCount).toBe(0);
	});

	it("does not deliver withdrawn follow-ups after the first all-mode message starts", async () => {
		const run = await start();
		const { session } = run;
		session.setFollowUpMode("all");
		run.setResponses([
			async () => {
				await session.followUp("first");
				await session.followUp("second");
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("reply"),
		]);
		let removed: string[] = [];
		session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				getMessageText(event.message) === "first"
			)
				removed = session.clearQueue().followUp;
		});
		await session.prompt("start");
		expect(removed).toEqual(["second"]);
		expect(getUserTexts(run)).toEqual(["start", "first"]);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("keeps a rejected queued message in both the session and agent queues", async () => {
		const run = await start();
		const write = run.sessionManager.appendMessage.bind(run.sessionManager);
		const rejected = new Error("session write failed");
		const append = vi.spyOn(run.sessionManager, "appendMessage").mockImplementation((message) => {
			if (message.role === "user" && getMessageText(message) === "waiting") throw rejected;
			return write(message);
		});
		try {
			await expect(promptWithQueue(run, "steer")).rejects.toBe(rejected);
			expectStillQueued(run);
		} finally {
			append.mockRestore();
		}
	});

	it("retries a provider timeout and delivers steering before follow-ups after recovery", async () => {
		const run = await start();
		run.setResponses([
			async () => {
				await run.session.followUp("later");
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "timeout" });
			},
			async () => {
				await run.session.steer("first");
				return fauxAssistantMessage("recovered");
			},
			fauxAssistantMessage("steered"),
			fauxAssistantMessage("done"),
		]);
		await run.session.prompt("start");

		expect(run.eventsOfType("auto_retry_end")).toMatchObject([{ attempt: 1, success: true }]);
		expect(run.session.messages.filter((m) => m.role !== "system").map(getMessageText)).toEqual([
			"start",
			"recovered",
			"first",
			"steered",
			"later",
			"done",
		]);
		expect(run.session.pendingMessageCount).toBe(0);
	});

	it.each([
		{ errorMessage: "invalid_api_key", retries: 0 },
		{ errorMessage: "timeout", retries: 1 },
	])("keeps follow-ups queued after terminal $errorMessage", async ({ errorMessage, retries }) => {
		const run = await start();
		const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage });
		await promptWithQueue(run, "followUp", failure);

		expect(run.eventsOfType("auto_retry_start")).toHaveLength(retries);
		expect(run.faux.state.callCount).toBe(1 + retries);
		expectStillQueued(run);
	});
});
