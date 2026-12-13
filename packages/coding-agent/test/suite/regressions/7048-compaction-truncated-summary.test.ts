import { type AssistantMessage, fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

function seedCompactableSession(harness: Harness): string {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	const userId = harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
	});
	const model = harness.getModel();
	const assistant: AssistantMessage = {
		...fauxAssistantMessage("assistant response to compact", { timestamp: now - 500 }),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 100,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	return userId;
}

describe("summary validation", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it.each([
		["blank", fauxAssistantMessage([])],
		["whitespace-only", fauxAssistantMessage(" \n\t")],
		["thinking-only", fauxAssistantMessage(fauxThinking("no visible summary"))],
	] as const)("does not replace history with a %s summary", async (_, response) => {
		harness = await createHarness();
		seedCompactableSession(harness);
		harness.sessionManager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		harness.setResponses([response]);
		const leaf = harness.sessionManager.getLeafId();

		await expect(harness.session.compact()).rejects.toThrow("Summarization was empty");
		expect(harness.sessionManager.getLeafId()).toBe(leaf);
	});

	it.each([
		["history", [fauxAssistantMessage("")], "Summarization was empty"],
		[
			"prefix",
			[fauxAssistantMessage("history"), fauxAssistantMessage(fauxThinking("no visible prefix"))],
			"Turn prefix summarization was empty",
		],
	] as const)("rejects an empty split-turn %s before combining summaries", async (_, responses, error) => {
		harness = await createHarness();
		seedCompactableSession(harness);
		seedCompactableSession(harness);
		harness.setResponses([...responses]);
		const leaf = harness.sessionManager.getLeafId();

		await expect(harness.session.compact()).rejects.toThrow(error);
		expect(harness.sessionManager.getLeafId()).toBe(leaf);
		expect(harness.faux.state.callCount).toBe(responses.length);
	});

	it("does not switch branches or write a branch preamble when the summary is empty", async () => {
		harness = await createHarness();
		const target = seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage(" \t")]);
		const leaf = harness.sessionManager.getLeafId();

		await expect(harness.session.navigateTree(target, { summarize: true })).rejects.toThrow(
			"Branch summarization was empty",
		);
		expect(harness.sessionManager.getLeafId()).toBe(leaf);
	});

	it("keeps bug report summary errors distinct", async () => {
		harness = await createHarness();
		seedCompactableSession(harness);
		harness.setResponses([
			fauxAssistantMessage(" \n"),
			fauxAssistantMessage(fauxToolCall("read", { path: "a.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("", { stopReason: "aborted" }),
		]);
		const options = { signal: new AbortController().signal };
		await expect(harness.session.summarizeForBugReport(options)).rejects.toThrow("Bug report summary was empty");
		await expect(harness.session.summarizeForBugReport(options)).rejects.toThrow(
			"Bug report summary attempted to call a tool",
		);
		await expect(harness.session.summarizeForBugReport(options)).rejects.toThrow("Bug report summary was cancelled");
	});

	// Regression test for #7048.
	it("does not persist a length-limited summary", async () => {
		harness = await createHarness();
		seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage("partial summar", { stopReason: "length" })]);

		await expect(harness.session.compact()).rejects.toThrow("generation hit the token cap");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
	});
});
