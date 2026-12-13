import { fauxAssistantMessage, fauxToolCall, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	computeFileLists,
	DEFAULT_COMPACTION_SETTINGS,
	prepareBranchEntries,
	prepareCompaction,
} from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

function toolResult(call: ToolCall, isError: boolean): ToolResultMessage {
	return { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError, timestamp: 0 };
}

describe("compaction file operations", () => {
	it("counts only successful direct calls in history and the split-turn prefix", () => {
		const session = SessionManager.inMemory();
		const read = fauxToolCall("read", { path: "read.ts" });
		const failed = fauxToolCall("edit", { path: "read.ts" });
		const write = fauxToolCall("write", { path: "created.ts" });
		const missing = fauxToolCall("write", { path: "missing.ts" }, { id: "reused" });
		session.appendMessage(fauxAssistantMessage([read, failed, write, missing]));
		session.appendMessage(toolResult(write, false));
		session.appendMessage(toolResult(failed, true));
		session.appendMessage(toolResult(read, false));

		session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
		const update = fauxToolCall("write", { path: "updated.ts" }, { id: "reused" });
		const hidden = fauxToolCall("edit", { path: "hidden.ts" });
		const aborted = fauxToolCall("write", { path: "cancelled.ts" });
		session.appendMessage(fauxAssistantMessage([update, hidden, aborted]));
		session.appendMessage(toolResult(update, false));
		const resultId = session.appendMessage(toolResult(hidden, false));
		session.appendMessage({ ...toolResult(aborted, true), content: [{ type: "text", text: "Operation aborted" }] });
		session.appendContextEdit(resultId, null);
		session.appendMessage(fauxAssistantMessage("kept"));

		const entries = session.getBranch();
		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		expect(preparation?.isSplitTurn).toBe(true);
		const expected = { readFiles: ["read.ts"], modifiedFiles: ["created.ts", "updated.ts"] };
		expect(computeFileLists(preparation!.fileOps)).toEqual(expected);
		expect(computeFileLists(prepareBranchEntries(entries).fileOps)).toEqual(expected);
	});

	it.each([false, true])("includes only successful nested calls (outer isError: %s)", (isError) => {
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "codemode-1",
			toolName: "codemode",
			content: [{ type: "text", text: "large output".repeat(1000) }],
			isError,
			timestamp: 0,
			nestedCalls: {
				calls: [
					{ id: "codemode-1/1", name: "read", arguments: { path: "a.ts" }, status: "ok" },
					{ id: "codemode-1/2", name: "edit", arguments: { path: "b.ts", edits: [] }, status: "ok" },
					{ id: "codemode-1/3", name: "write", argumentsBytes: 40000, status: "ok" },
					{ id: "codemode-1/4", name: "edit", arguments: { path: "failed.ts" }, status: "error" },
					{ id: "codemode-1/5", name: "write", arguments: { path: "pending.ts" }, status: "unfinished" },
				],
				complete: false,
			},
		};
		const session = SessionManager.inMemory();
		const call = fauxAssistantMessage(fauxToolCall("codemode", {}, { id: result.toolCallId }));
		session.appendMessage(call);
		const resultId = session.appendMessage(result);
		session.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		const entries = session.getBranch();
		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 });
		const branch = prepareBranchEntries(entries, 100);
		const expected = { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] };
		expect(computeFileLists(preparation!.fileOps)).toEqual(expected);
		expect(computeFileLists(branch.fileOps)).toEqual(expected);
		expect(branch.messages.map((message) => message.role)).toEqual(["assistant", "user"]);

		session.appendContextEdit(resultId, null);
		expect(computeFileLists(prepareBranchEntries(session.getBranch()).fileOps)).toEqual({
			readFiles: [],
			modifiedFiles: [],
		});
	});
});
