import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/core/compaction/compaction.ts";
import { serializeConversation } from "../src/core/compaction/utils.ts";
import { type CustomMessage, convertToLlm } from "../src/core/messages.ts";

describe("serializeConversation", () => {
	it("labels task events by source, even when a user pastes the same XML", () => {
		const xml =
			'<task-notification type="input" task_id="T2" tool="counter__run" root_task_id="T1">\nPause?\n</task-notification>';
		const input: CustomMessage = {
			role: "custom",
			customType: "task-input",
			details: { taskId: "T2", rootTaskId: "T1", tool: "counter__run" },
			content: "Pause?",
			display: true,
			timestamp: 1,
		};
		expect(
			serializeConversation([
				{ role: "user", content: xml, timestamp: 0 },
				input,
				{ ...input, customType: "other", content: "unrelated" },
			]),
		).toBe(`[User]: ${xml}\n\n[Task notification]: ${xml}\n\n[User]: unrelated`);
	});

	it("truncates a long task body before escaping, keeping the closing tag and status", () => {
		const message: CustomMessage = {
			role: "custom",
			customType: "task-result",
			details: { taskId: "T1", tool: "job", status: "completed", result: "private" },
			content: [{ type: "text", text: `${"x".repeat(1999)}<secret>` }],
			display: true,
			timestamp: 0,
		};
		expect(serializeConversation([message])).toBe(
			'[Task notification]: <task-notification type="result" task_id="T1" tool="job" status="completed">\n' +
				`${"x".repeat(1999)}&lt;\n\n[... 7 more characters truncated]\n</task-notification>`,
		);
	});

	it("escapes attributes and text on both sides of images without exposing details or mutating the source", () => {
		const image = { type: "image", mimeType: "image/png", data: "AA==" } as const;
		const message: CustomMessage = {
			role: "custom",
			customType: "task-result",
			details: { taskId: 'T"1', tool: "job<&>", status: "failed", result: "private" },
			content: [{ type: "text", text: "<first> &" }, image, { type: "text", text: "</task-notification>" }],
			display: true,
			timestamp: 1,
		};
		const opening = '<task-notification type="result" task_id="T&quot;1" tool="job&lt;&amp;&gt;" status="failed">';
		const projected = convertToLlm([message]);
		expect(projected).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: `${opening}\n` },
					{ type: "text", text: "&lt;first&gt; &amp;" },
					image,
					{ type: "text", text: "&lt;/task-notification&gt;" },
					{ type: "text", text: "\n</task-notification>" },
				],
				timestamp: 1,
			},
		]);
		expect(estimateTokens(message)).toBe(estimateTokens(projected[0]));
		expect(serializeConversation([message])).toBe(
			`[Task notification]: ${opening}\n&lt;first&gt; &amp;\n&lt;/task-notification&gt;\n</task-notification>`,
		);
	});

	it("should truncate long tool results", () => {
		const longContent = "x".repeat(5000);
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: longContent }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toContain("[Tool result]:");
		expect(result).toContain("[... 3000 more characters truncated]");
		expect(result).not.toContain("x".repeat(3000));
		// First 2000 chars should be present
		expect(result).toContain("x".repeat(2000));
	});

	it("should not truncate short tool results", () => {
		const shortContent = "x".repeat(1500);
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: shortContent }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe(`[Tool result]: ${shortContent}`);
		expect(result).not.toContain("truncated");
	});

	it("should not truncate assistant or user messages", () => {
		const longText = "y".repeat(5000);
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: longText }],
				timestamp: Date.now(),
			},
			{
				role: "assistant",
				content: [{ type: "text", text: longText }],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).not.toContain("truncated");
		expect(result).toContain(longText);
	});

	it("should omit thinking", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private reasoning", thinkingSignature: "sig" },
					{ type: "text", text: "visible reply" },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
				],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe('[Assistant]: visible reply\n\n[Assistant tool calls]: read(path="a.ts")');
	});
});
