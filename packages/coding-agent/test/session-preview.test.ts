import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { getKeybindings, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { SessionPreviewOptions } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createCompactionSummaryMessage } from "../src/core/messages.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { createSessionPreviewView } from "../src/modes/interactive/session-preview.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { userMsg } from "./utilities.ts";

function preview(
	messages: SessionPreviewOptions["messages"],
	maxMessages: number,
	isRunning = false,
	onInterrupt?: SessionPreviewOptions["onInterrupt"],
) {
	let emit!: Parameters<NonNullable<SessionPreviewOptions["subscribe"]>>[0];
	let canTrim = true;
	const view = createSessionPreviewView(
		{
			messages,
			isRunning: () => isRunning,
			onInterrupt,
			subscribe: (listener) => {
				emit = listener;
				return () => {};
			},
		},
		{
			ui: new TuiMainScreen(new VirtualTerminal()),
			cwd: process.cwd(),
			maxMessages,
			canTrim: () => canTrim,
			outputPad: 1,
			showImages: false,
			imageWidthCells: 30,
			initialToolsExpanded: false,
			initialHideThinking: false,
			getToolRenderers: () => undefined,
			getMarkdownTheme,
			getMarkdownTransformers: () => [],
		},
		() => {},
	);
	return {
		...view,
		emit,
		delayTrimming: (delay: boolean) => {
			canTrim = !delay;
		},
		txt: () => view.chatContainer.render(120).join("\n"),
	};
}

beforeAll(() => initTheme("dark"));

describe("session transcript preview", () => {
	it("uses the configured subagent interrupt key in the read-only bar", () => {
		const previous = getKeybindings();
		const interrupt = vi.fn();
		const view = preview([], 10, true, interrupt);
		try {
			setKeybindings(new KeybindingsManager({ "app.agents.interrupt": "v" }));
			expect(view.readOnlyBar.render(160).join("\n")).toContain("v interrupt");
			view.readOnlyBar.handleInput?.("x");
			expect(interrupt).not.toHaveBeenCalled();
			view.readOnlyBar.handleInput?.("v");
			expect(interrupt).toHaveBeenCalledOnce();
		} finally {
			setKeybindings(previous);
			view.dispose();
		}
	});

	it("replaces the waiting notice when a live session receives its first message", () => {
		const view = preview([], 10, true);
		try {
			expect(view.txt()).toContain("Waiting for messages...");
			view.emit({ type: "message_end", message: userMsg("First message") });
			expect(view.txt()).not.toContain("Waiting for messages...");
			expect(view.txt()).toContain("First message");
		} finally {
			view.dispose();
		}
	});

	it("shows compacted work in order and expands saved and live compaction markers", () => {
		const view = preview(
			[
				userMsg("Older assignment"),
				createCompactionSummaryMessage("Saved summary", 100, new Date().toISOString()),
				fauxAssistantMessage("New response"),
			],
			10,
		);
		try {
			view.emit({ type: "compaction_end", result: { summary: "Live summary", tokensBefore: 200 } });
			const collapsed = view.txt();
			expect(collapsed.indexOf("Older assignment")).toBeLessThan(collapsed.indexOf("[compaction]"));
			expect(collapsed.indexOf("[compaction]")).toBeLessThan(collapsed.indexOf("New response"));
			expect(collapsed).not.toContain("Saved summary");
			expect(collapsed).not.toContain("Live summary");
			view.readOnlyBar.handleInput?.("o");
			expect(view.txt()).toContain("Saved summary");
			expect(view.txt()).toContain("Live summary");
		} finally {
			view.dispose();
		}
	});

	it("keeps the live tool batch and waits to trim until the viewer can safely follow new output", () => {
		const view = preview(
			[
				userMsg("Old assignment"),
				fauxAssistantMessage("Old reply"),
				userMsg("Recent assignment"),
				fauxAssistantMessage("Recent reply"),
			],
			4,
			true,
		);
		try {
			view.readOnlyBar.handleInput?.("o");
			const tool = fauxToolCall("worker_tool", {});
			const assistant = fauxAssistantMessage(tool, { stopReason: "toolUse" });
			view.emit({ type: "message_end", message: assistant });
			view.emit({ type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.arguments });
			view.emit({
				type: "tool_execution_update",
				toolCallId: tool.id,
				partialResult: { content: [{ type: "text", text: "partial output" }] },
			});
			expect(view.txt()).toContain("partial output");
			expect(view.txt()).toContain("Old assignment");
			const result = { content: [{ type: "text", text: "complete output" }], isError: false };
			view.emit({ type: "tool_execution_end", toolCallId: tool.id, result });
			view.emit({
				type: "message_end",
				message: { role: "toolResult", toolName: tool.name, toolCallId: tool.id, ...result },
			});
			view.delayTrimming(true);
			view.emit({ type: "turn_end" });
			expect(view.txt()).toContain("Old assignment");
			view.delayTrimming(false);
			view.emit({ type: "agent_settled" });
			const trimmed = view.txt();
			expect(trimmed).toContain("2 earlier messages hidden");
			expect(trimmed).not.toContain("Old assignment");
			expect(trimmed).toContain("Recent assignment");
			expect(trimmed).toContain("complete output");
		} finally {
			view.dispose();
		}
	});

	it("windows historical messages before building the initial preview", () => {
		const view = preview(
			Array.from({ length: 6 }, (_, i) => userMsg(`Assignment ${i + 1}`)),
			5,
		);
		try {
			const rendered = view.txt();
			expect(rendered).toContain("2 earlier messages hidden");
			expect(rendered).not.toContain("Assignment 2");
			expect(rendered).toContain("Assignment 3");
			expect(rendered).toContain("Assignment 6");
		} finally {
			view.dispose();
		}
	});

	it("does not leave an interrupted historical tool spinning", () => {
		const assistant = fauxAssistantMessage(fauxToolCall("worker_tool", {}), { stopReason: "aborted" });
		const view = preview([assistant], 10);
		try {
			const tool = view.chatContainer.children.find((component) => component instanceof ToolExecutionComponent);
			expect(tool?.getExploringSnapshot().isPartial).toBe(false);
			expect(view.txt()).toContain("Tool did not finish");
		} finally {
			view.dispose();
		}
	});
});
