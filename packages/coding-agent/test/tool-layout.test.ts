import { Container, Text } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ToolLayout, ToolRenderers } from "../src/core/extensions/types.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ChatContainer } from "../src/modes/interactive/components/chat-container.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { assistantMsg } from "./utilities.ts";

const ui = { requestRender: vi.fn(), mode: "fullscreen" as const, terminal: new VirtualTerminal() };
const result = { content: [{ type: "text", text: "done" }], isError: false };

function row(id: string, renderers: ToolRenderers) {
	return new ToolExecutionComponent(id, id, {}, {}, renderers, ui, "/project");
}

function lines(chat: ChatContainer) {
	return chat.render(80).map((line) => stripAnsi(line).trim());
}

describe("tool layouts", () => {
	beforeAll(() => initTheme("dark"));

	test("projects only consecutive calls with the same layout, without moving the actual components", () => {
		const chat = new ChatContainer(ui);
		const layout: ToolLayout = (items) => new Text(items.map((item) => item.toolName).join("+"), 0, 0);
		const a = row("a", { layout });
		const b = row("b", { layout });
		const c = row("c", { layout: (items) => new Text(`other ${items.length}`, 0, 0) });
		const empty = new AssistantMessageComponent();
		for (const child of [a, empty, b, c, new Text("notice", 0, 0), row("d", { layout })]) chat.addChild(child);
		expect(lines(chat)).toEqual(["a+b", "other 1", "notice", "d"]);
		expect(chat.children[1]).toBe(empty);
		expect(chat.children[2]).toBe(b);
		empty.updateContent(assistantMsg("hold"), true);
		expect(lines(chat).filter(Boolean)).toEqual(["a", "hold", "b", "other 1", "notice", "d"]);
		empty.updateContent({ ...assistantMsg(""), content: [{ type: "thinking", thinking: "checking" }] });
		empty.setHideThinkingBlock(true);
		expect(lines(chat)).toContain("Thinking...");
		empty.setHiddenThinkingLabel("");
		expect(lines(chat)[0]).toBe("a+b");
		empty.setHideThinkingBlock(false);
		expect(lines(chat).filter(Boolean).slice(0, 3)).toEqual(["a", "checking", "b"]);
		empty.updateContent({ ...assistantMsg(""), stopReason: "error", errorMessage: "oops" });
		expect(lines(chat)).toContain("Error: oops");
	});

	test("refreshes collapsed rows once per frame and keeps the native argument and result state", () => {
		const chat = new ChatContainer(ui);
		const renderCall = vi.fn(() => new Text("native", 0, 0));
		const layout = vi.fn<ToolLayout>(([item]) => (item.expanded ? item.component : new Text("collapsed", 0, 0)));
		const call = row("sample", { layout, renderCall });
		chat.addChild(call);
		const initial = chat.render(80);
		expect(chat.render(80)).toBe(initial);
		chat.render(32);
		expect(layout).toHaveBeenCalledTimes(1);
		call.updateArgs({ path: "s" });
		call.updateArgs({ path: "src" });
		expect(renderCall).toHaveBeenCalledTimes(1);
		expect(lines(chat)).toEqual(["collapsed"]);
		expect(renderCall).toHaveBeenCalledTimes(2);
		expect(layout.mock.calls.at(-1)?.[0][0]).toMatchObject({ args: { path: "src" }, argsComplete: false });
		call.setArgsComplete();
		call.updateResult(result, true);
		chat.render(80);
		expect(layout.mock.calls.at(-1)?.[0][0]).toMatchObject({ argsComplete: true, isPartial: true });
		call.updateResult(result);
		chat.render(80);
		const item = layout.mock.calls.at(-1)![0][0];
		expect(item.result).toBe(result);
		expect(item.isPartial).toBe(false);
		ui.requestRender.mockClear();
		item.setExpanded(true);
		expect(ui.requestRender).toHaveBeenCalledOnce();
		expect(lines(chat)).toEqual(["native", "done"]);
		const expanded = call.getLayoutItem();
		chat.invalidate();
		expect(call.getLayoutItem()).not.toBe(expanded);
		call.setOutputPad(0);
		chat.render(80);
		expect(layout.mock.calls.at(-1)?.[0][0].outputPad).toBe(0);
	});

	test("keeps the default and self-framed paths intact and falls back if the layout fails", () => {
		const chat = new ChatContainer(ui);
		const layout = vi.fn<ToolLayout>(() => {
			throw new Error("layout failed");
		});
		const native = row("default", {});
		const self = row("self", { layout, renderShell: "self" });
		chat.addChild(native);
		chat.addChild(self);
		const baseline = new Container();
		baseline.addChild(native);
		baseline.addChild(self);
		expect(chat.render(80)).toEqual(baseline.render(80));
		expect(layout).not.toHaveBeenCalled();
		const call = row("unboxed", { layout });
		call.updateResult(result);
		chat.addChild(call);
		expect(lines(chat).slice(-2)).toEqual(["unboxed", "done"]);
		expect(layout).toHaveBeenCalledOnce();
		chat.clear();
		expect(lines(chat)).toEqual([]);
	});
});
