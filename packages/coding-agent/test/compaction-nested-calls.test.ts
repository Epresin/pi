import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperationHint,
	prepareBranchEntries,
} from "../src/core/compaction/index.ts";

describe("compaction file operations", () => {
	const hints = new Map<string, FileOperationHint>([
		["inspect", { kind: "read", pathArgument: "source" }],
		["change", { kind: "edited", pathArgument: "target" }],
		["save", { kind: "written", pathArgument: "target" }],
	]);
	const lookup = (name: string) => hints.get(name);

	it("uses declared arguments and never infers operations from old tool names", () => {
		const message = fauxAssistantMessage([
			fauxToolCall("read", { path: "unrelated" }),
			fauxToolCall("edit", { path: "unrelated" }),
			fauxToolCall("write", { path: "unrelated" }),
			fauxToolCall("inspect", { source: "a.ts" }),
			fauxToolCall("inspect", { source: "b.ts" }),
			fauxToolCall("save", { target: "b.ts" }),
			fauxToolCall("save", { target: 2 }),
		]);
		const ops = createFileOps();
		extractFileOpsFromMessage(message, ops, lookup);
		expect(computeFileLists(ops)).toEqual({ readFiles: ["a.ts"], modifiedFiles: ["b.ts"] });
	});

	it("includes files touched by nested calls recorded on tool results", () => {
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "codemode-1",
			toolName: "codemode",
			content: [],
			isError: false,
			timestamp: 0,
			nestedCalls: {
				calls: [
					{ id: "codemode-1/1", name: "inspect", arguments: { source: "a.ts" }, status: "ok" },
					{ id: "codemode-1/2", name: "change", arguments: { target: "b.ts" }, status: "ok" },
					{ id: "codemode-1/3", name: "save", argumentsBytes: 40000, status: "ok" },
					{ id: "codemode-1/4", name: "write", arguments: { path: "unrelated" }, status: "ok" },
				],
				complete: false,
			},
		};
		const fileOps = createFileOps();
		extractFileOpsFromMessage(result, fileOps, lookup);
		expect(computeFileLists(fileOps)).toEqual({ readFiles: ["a.ts"], modifiedFiles: ["b.ts"] });
		const branch = prepareBranchEntries(
			[{ type: "message", id: "result", parentId: null, timestamp: new Date(0).toISOString(), message: result }],
			0,
			lookup,
		);
		expect(branch.fileOps).toEqual(fileOps);
		expect(branch.messages).toEqual([]);
	});
});
