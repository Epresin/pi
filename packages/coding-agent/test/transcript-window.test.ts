// Display limits are based on conversation messages, never model tokens or the raw JSONL line count.
import { type AssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { SessionManager, sessionEntryToContextMessages } from "../src/core/session-manager.ts";
import {
	getMessageWindow,
	getTranscriptWindow,
	hiddenHistoryText,
} from "../src/modes/interactive/transcript-window.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

function toolBatch(): (AssistantMessage | ToolResultMessage)[] {
	const calls = ["one", "two"].map((id) => fauxToolCall("read", { path: id }, { id }));
	return [
		{ ...assistantMsg(""), stopReason: "toolUse", content: calls },
		...calls.map((call) => ({
			role: "toolResult" as const,
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text" as const, text: call.id }],
			timestamp: Date.now(),
			isError: false,
		})),
	];
}

describe("transcript window", () => {
	it("trims in stable batches and leaves the original transcript intact", () => {
		const messages = Array.from({ length: 3602 }, (_, i) => userMsg(`message ${i}`));
		const full = messages.slice(0, 3000);
		expect(getMessageWindow(full, 3000).messages).toBe(full);
		for (const [count, hidden] of [
			[3001, 601],
			[3002, 601],
			[3601, 601],
			[3602, 1202],
		]) {
			const result = getMessageWindow(messages.slice(0, count), 3000);
			expect(result.hiddenMessages).toBe(hidden);
			expect(result.messages[0]).toBe(messages[hidden]);
			expect(result.messages.at(-1)).toBe(messages[count - 1]);
		}
		expect(messages).toHaveLength(3602);
	});

	it("keeps raw branch messages, markers and visible extension output without charging for internal state", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(userMsg("oldest"));
		manager.appendMessage(assistantMsg("old reply"));
		manager.appendCompaction("summary", null, 100);
		const user = manager.appendMessage(userMsg("keep original"));
		manager.appendContextEdit(user, null);
		manager.appendCustomMessageEntry("visible", "shown", true);
		manager.appendCustomMessageEntry("mailbox", "hidden", false);
		manager.appendMessage({ role: "system", content: "instructions", timestamp: Date.now() });
		manager.appendCustomEntry("bookkeeping", {});
		manager.appendModelChange("faux", "test");
		manager.appendMessage(assistantMsg("after"));
		const branch = manager.getBranch();
		expect(getTranscriptWindow(branch, 5).entries).toBe(branch);
		const result = getTranscriptWindow(branch, 4);
		expect(result.messageCount).toBe(5);
		expect(result.hiddenMessages).toBe(2);
		expect(result.entries).toEqual(branch.slice(2));
		const messages = branch.flatMap(sessionEntryToContextMessages);
		expect(getMessageWindow(messages, 4).messages).toEqual(result.entries.flatMap(sessionEntryToContextMessages));
		expect(manager.buildSessionContext().messages.filter((m) => m.role === "user")).toHaveLength(0);
	});

	it("retains the assistant with all parallel results, including interleaved extension notices", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(userMsg("older"));
		const [assistant, first, second] = toolBatch();
		manager.appendMessage(assistant);
		manager.appendMessage(first);
		manager.appendCustomMessageEntry("notice", "between tools", true);
		manager.appendMessage(second);
		manager.appendMessage(assistantMsg("last"));
		const branch = manager.getBranch();
		const keep = getTranscriptWindow(branch, 5);
		expect(keep.entries).toEqual(branch.slice(1));
		expect(keep.hiddenMessages).toBe(1);
		expect(getTranscriptWindow(branch, 4).entries).toEqual(branch.slice(-1));
	});

	it("cuts the same batches when reopening as when appending to a trimmed preview", () => {
		const groups = [[userMsg("start")], toolBatch(), [userMsg("next")], toolBatch(), toolBatch(), [userMsg("end")]];
		for (const limit of [1, 2, 4, 5, 8]) {
			let hidden = 0;
			const history = [];
			for (const group of groups) {
				history.push(...group);
				const live = getMessageWindow(history.slice(hidden), limit);
				hidden += live.hiddenMessages;
				const reopened = getMessageWindow(history, limit);
				expect(reopened.hiddenMessages).toBe(hidden);
				expect(reopened.messages).toEqual(live.messages);
				expect(reopened.messages[0]?.role).not.toBe("toolResult");
			}
		}
	});

	it("allows the newest tool batch to exceed a tiny limit but releases it once there is a newer message", () => {
		const batch = toolBatch();
		const messages = [userMsg("old"), ...batch];
		expect(getMessageWindow(messages, 1)).toEqual({ messages: batch, hiddenMessages: 1 });
		const next = userMsg("next");
		expect(getMessageWindow([...messages, next], 1)).toEqual({ messages: [next], hiddenMessages: 4 });
		expect(hiddenHistoryText(1)).toContain("1 earlier message hidden");
		expect(hiddenHistoryText(4)).toContain("4 earlier messages hidden");
	});
});
