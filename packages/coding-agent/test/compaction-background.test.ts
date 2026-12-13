import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	contentText,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { BACKGROUND_RESULT } from "../src/core/background-results.ts";
import {
	compact,
	computeFileLists,
	DEFAULT_COMPACTION_SETTINGS,
	findTurnStartIndex,
	generateBranchSummary,
	prepareBranchEntries,
	prepareCompaction,
} from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };

describe("background tasks in summaries", () => {
	it("keeps the original request in a split turn and labels both history and prefix outputs as tool results", async () => {
		const session = SessionManager.inMemory();
		session.appendCustomMessageEntry("extension", "ordinary custom input", false);
		session.appendCustomMessageEntry(BACKGROUND_RESULT, "earlier output", true);
		session.appendMessage({ role: "user", content: "original request", timestamp: 1 });
		session.appendMessage(fauxAssistantMessage("working"));
		session.appendCustomMessageEntry(BACKGROUND_RESULT, [{ type: "text", text: "later output".repeat(500) }], true);
		session.appendMessage(fauxAssistantMessage("kept"));
		const entries = session.getBranch();
		expect(findTurnStartIndex(entries, 1, 0)).toBe(0);
		expect(findTurnStartIndex(entries, 5, 0)).toBe(2);
		const preparation = prepareCompaction(entries, settings)!;
		expect(preparation.isSplitTurn).toBe(true);
		expect(preparation.turnPrefixMessages.map((message) => message.role)).toEqual(["user", "assistant", "custom"]);

		const prompts: string[] = [];
		const streamFn: StreamFn = (_model, context) => {
			for (const message of context.messages) {
				if (message.role === "user") prompts.push(contentText(message.content));
			}
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("summary") });
			return stream;
		};
		await compact(
			preparation,
			fauxProvider().getModel(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			streamFn,
		);
		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain("[User]: ordinary custom input\n\n[Tool result]: earlier output");
		expect(prompts[1]).toContain("[User]: original request");
		expect(prompts[1]).toContain("[Tool result]: later output");
		expect(prompts[1]).toContain("more characters truncated]");
		expect(prompts[1]).toContain("## Original Request");
	});

	it("does not treat a running receipt as proof of a successful operation", () => {
		const session = SessionManager.inMemory();
		const write = fauxToolCall("write", { path: "pending.ts" });
		session.appendMessage(fauxAssistantMessage(write));
		session.appendMessage({
			role: "toolResult",
			toolName: write.name,
			toolCallId: write.id,
			content: [{ type: "text", text: "running" }],
			isError: false,
			timestamp: 0,
			details: {
				backgroundTask: { id: "task", toolName: write.name, toolCallId: write.id, status: "running", startedAt: 0 },
			},
		});
		session.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		const entries = session.getBranch();
		expect(computeFileLists(prepareCompaction(entries, settings)!.fileOps).modifiedFiles).toEqual([]);
		expect(computeFileLists(prepareBranchEntries(entries).fileOps).modifiedFiles).toEqual([]);
	});

	it("preserves file lists when only a background result arrived after the branch point", async () => {
		const session = SessionManager.inMemory();
		const options = {
			model: fauxProvider().getModel(),
			signal: new AbortController().signal,
			streamFn: () => {
				throw new Error("No conversation to summarize");
			},
		};
		session.appendCustomMessageEntry(BACKGROUND_RESULT, "output", true);
		expect(await generateBranchSummary(session.getBranch(), options)).toEqual({ summary: "No content to summarize" });
		session.appendCustomMessageEntry(BACKGROUND_RESULT, "output", true, {
			backgroundNestedCalls: [
				{ complete: true, calls: [{ id: "1", name: "write", arguments: { path: "output.ts" }, status: "ok" }] },
			],
		});
		const result = await generateBranchSummary(session.getBranch(), options);
		expect(result.modifiedFiles).toEqual(["output.ts"]);
		expect(result.summary).toContain("<modified-files>\noutput.ts\n</modified-files>");
	});

	it.each(["wait", "custom"])(
		"tracks confirmed calls in %s deliveries until omitted by a context edit",
		(delivery) => {
			const session = SessionManager.inMemory();
			const details = {
				backgroundNestedCalls: [
					{
						complete: false,
						calls: [
							{ id: "1", name: "read", arguments: { path: "a.ts" }, status: "ok" },
							{ id: "2", name: "edit", arguments: { path: "failed.ts" }, status: "error" },
							{ id: "3", name: "write", arguments: { path: "pending.ts" }, status: "unfinished" },
						],
					},
					{ complete: true, calls: [{ id: "4", name: "edit", arguments: { path: "b.ts" }, status: "ok" }] },
				],
			};
			session.appendCustomMessageEntry("extension", "ordinary input", true, details);
			session.appendCustomMessageEntry(BACKGROUND_RESULT, "malformed", true, {
				backgroundNestedCalls: [null, { calls: 5 }, { calls: [null, { status: "ok", arguments: null }] }],
			});
			const content = [{ type: "text" as const, text: "large output".repeat(1000) }];
			const id =
				delivery === "custom"
					? session.appendCustomMessageEntry(BACKGROUND_RESULT, content, true, details)
					: session.appendMessage({
							role: "toolResult",
							toolCallId: "w",
							toolName: "wait",
							content,
							details,
							isError: false,
							timestamp: 1,
						});
			session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
			const entries = session.getBranch();
			const branch = prepareBranchEntries(entries, 100);
			expect(branch.messages.map((message) => message.role)).toEqual(["custom", "user"]);
			const expected = { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] };
			expect(computeFileLists(prepareCompaction(entries, settings)!.fileOps)).toEqual(expected);
			expect(computeFileLists(branch.fileOps)).toEqual(expected);

			session.appendContextEdit(id, null);
			const edited = session.getBranch();
			const empty = { readFiles: [], modifiedFiles: [] };
			expect(computeFileLists(prepareCompaction(edited, settings)!.fileOps)).toEqual(empty);
			expect(computeFileLists(prepareBranchEntries(edited).fileOps)).toEqual(empty);
		},
	);
});
