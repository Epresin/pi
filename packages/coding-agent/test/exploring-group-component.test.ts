import { resolve } from "node:path";
import {
	resetCapabilitiesCache,
	setCapabilities,
	type TUI,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createShellRenderers } from "../src/core/tools/renderers/bash.ts";
import { ExploringGroupComponent } from "../src/modes/interactive/components/exploring-group.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createUi() {
	const requestRender = vi.fn();
	return { ui: { requestRender } as unknown as TUI, requestRender };
}

function createRead(ui: TUI, path: string, result?: string): ToolExecutionComponent {
	const cwd = process.cwd();
	const tool = new ToolExecutionComponent("read", path, { path: resolve(cwd, path) }, {}, undefined, ui, cwd);
	if (result !== undefined) tool.updateResult({ content: [{ type: "text", text: result }], isError: false });
	return tool;
}

function renderText(group: ExploringGroupComponent): string {
	return stripAnsi(group.render(120).join("\n"));
}

function click(y: number, width: number, height: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 2,
		y,
		screenX: 2,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	};
}

beforeEach(() => initTheme("dark"));
afterEach(() => {
	resetCapabilitiesCache();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("ExploringGroupComponent", () => {
	test("reuses completed rows without inspecting tools across long transcript renders", () => {
		const { ui } = createUi();
		const groups = Array.from({ length: 500 }, (_, index) => {
			const group = new ExploringGroupComponent(createRead(ui, `src/${index}/first.ts`, "first"), ui);
			group.addItem(createRead(ui, `src/${index}/second.ts`, "second"));
			group.addItem(createRead(ui, `src/${index}/third.ts`, "third"));
			return group;
		});
		const snapshots = vi.spyOn(ToolExecutionComponent.prototype, "getExploringSnapshot");
		const firstFrame = groups.map((group) => group.render(120));
		expect(snapshots).toHaveBeenCalledTimes(1_500);
		expect(stripAnsi(firstFrame[0]!.join("\n"))).toContain("Read src/0/first.ts, src/0/second.ts, src/0/third.ts");
		snapshots.mockClear();

		for (let frame = 0; frame < 5; frame++) {
			const nextFrame = groups.map((group) => group.render(120));
			expect(nextFrame.every((lines, index) => lines === firstFrame[index])).toBe(true);
		}
		expect(snapshots).not.toHaveBeenCalled();
		for (const group of groups) group.dispose();
	});

	test("streams arguments and status, then caches the final result until it changes", () => {
		vi.useFakeTimers();
		const { ui, requestRender } = createUi();
		const first = createRead(ui, "streaming.ts");
		const other = createRead(ui, "other.ts");
		const group = new ExploringGroupComponent(first, ui);
		group.addItem(other);
		expect(renderText(group)).toContain("• Exploring");
		expect(renderText(group)).toContain("Read streaming.ts, other.ts");
		requestRender.mockClear();
		vi.advanceTimersByTime(500);
		expect(requestRender).toHaveBeenCalled();
		expect(renderText(group)).toContain("◦ Exploring");

		first.updateArgs({ file_path: "final.ts" });
		first.setArgsComplete();
		first.markExecutionStarted();
		first.updateResult({ content: [{ type: "text", text: "partial result" }], isError: false }, true);
		expect(renderText(group)).toContain("Read final.ts, other.ts");
		expect(renderText(group)).not.toContain("partial result");

		first.updateResult({ content: [{ type: "text", text: "cannot read\nmore detail" }], isError: true });
		expect(renderText(group)).toContain("Exploring");
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		other.updateResult({ content: [{ type: "text", text: "done" }], isError: false });
		// Completion stops the timer even if a trimmed group never renders again.
		expect(vi.getTimerCount()).toBe(0);
		const failed = group.render(120);
		const failureText = stripAnsi(failed.join("\n"));
		expect(failureText).toContain("• Explored");
		expect(failureText).toContain("Read final.ts — cannot read");
		expect(failureText).not.toContain("more detail");
		expect(group.render(120)).toBe(failed);

		first.updateResult({ content: [{ type: "text", text: "now readable" }], isError: false });
		const succeeded = group.render(120);
		expect(succeeded).not.toBe(failed);
		expect(renderText(group)).toContain("Read final.ts, other.ts");
		first.updateArgs({ path: "other.ts" });
		expect(renderText(group)).not.toContain("final.ts");
		expect(renderText(group)).not.toContain("other.ts, other.ts");
		other.updateResult({ content: [], isError: false }, true);
		expect(renderText(group)).toContain("• Exploring");
		group.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("keeps background receipts visible in collapsed reads and stops the partial shell clock", () => {
		vi.useFakeTimers();
		const { ui } = createUi();
		const group = new ExploringGroupComponent(createRead(ui, "first.ts", "done"), ui);
		const shell = new ToolExecutionComponent(
			"bash",
			"call-1",
			{ command: "tail -f log.txt" },
			{},
			createShellRenderers("$"),
			ui,
			process.cwd(),
		);
		group.addItem(shell);
		shell.markExecutionStarted();
		shell.updateResult({ content: [{ type: "text", text: "partial" }], isError: false }, true);
		const backgroundTask = { id: "task-1", toolName: "bash", toolCallId: "call-1", status: "running", startedAt: 1 };
		shell.updateResult({
			content: [{ type: "text", text: "Started task-1" }],
			details: { backgroundTask },
			isError: false,
		});
		expect(vi.getTimerCount()).toBe(0);
		expect(renderText(group)).toContain("Read log.txt — Started task-1");
		group.setExpanded(true);
		expect(renderText(group)).toContain("tail -f log.txt");
		expect(renderText(group)).toContain("Started task-1");
		expect(renderText(group)).not.toContain("partial");
		group.dispose();
	});

	test("delegates single tools and invalidates completed rows when a pending tool is appended", () => {
		vi.useFakeTimers();
		const { ui } = createUi();
		const first = createRead(ui, "first.ts", "done");
		const group = new ExploringGroupComponent(first, ui);
		expect(group.render(120)).toEqual(first.render(120));
		group.addItem(createRead(ui, "second.ts", "done"));
		const completed = group.render(120);
		const pending = createRead(ui, "third.ts");
		group.addItem(pending);
		expect(group.render(120)).not.toBe(completed);
		expect(renderText(group)).toContain("Exploring");
		expect(renderText(group)).toContain("Read first.ts, second.ts, third.ts");
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		group.setExpanded(true);
		expect(vi.getTimerCount()).toBe(0);
		group.setExpanded(false);
		group.render(120);
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		group.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("reflows changed widths and padding, and reapplies the theme after invalidation", () => {
		const { ui } = createUi();
		const group = new ExploringGroupComponent(createRead(ui, "src/one-long-name.ts", "done"), ui, {
			leadingSpacer: false,
		});
		group.addItem(createRead(ui, "src/another-long-name.ts", "done"));
		const wide = group.render(120);
		const narrow = group.render(25);
		expect(narrow.length).toBeGreaterThan(wide.length);
		expect(narrow.every((line) => visibleWidth(line) <= 25)).toBe(true);
		expect(group.render(25)).toBe(narrow);

		group.setOutputPad(3);
		const padded = group.render(25);
		expect(padded).not.toBe(narrow);
		expect(stripAnsi(padded[0]!)).toMatch(/^ {3}• Explored/);

		initTheme("light");
		group.invalidate();
		const recolored = group.render(25);
		expect(recolored).not.toEqual(padded);
		expect(recolored.map(stripAnsi)).toEqual(padded.map(stripAnsi));
		group.invalidate();
		expect(group.render(25)).not.toBe(recolored);
		group.dispose();
	});

	test("expands on the last rendered row of a cached block, not on the leading spacer", () => {
		const { ui, requestRender } = createUi();
		const group = new ExploringGroupComponent(createRead(ui, "first.ts", "first file content"), ui);
		group.addItem(createRead(ui, "second.ts", "second file content"));
		const lines = group.render(120);
		expect(group.render(120)).toBe(lines);
		requestRender.mockClear();
		expect(group.handleMouse(click(0, 120, lines.length))).toBeUndefined();
		expect(group.handleMouse(click(lines.length, 120, lines.length))).toBeUndefined();
		expect(group.handleMouse(click(lines.length - 1, 120, lines.length))?.handled).toBe(true);
		expect(requestRender).toHaveBeenCalledOnce();
		const expanded = renderText(group);
		expect(expanded).toContain("first file content");
		expect(expanded).toContain("second file content");

		group.setExpanded(false);
		expect(group.render(120)).toEqual(lines);
		expect(renderText(group)).not.toContain("file content");
		group.dispose();
	});

	test("refreshes image fallback text in a completed error when image output is disabled", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const { ui } = createUi();
		const first = createRead(ui, "image.png");
		first.updateResult({ content: [{ type: "image", mimeType: "image/png" }], isError: true });
		const group = new ExploringGroupComponent(first, ui);
		group.addItem(createRead(ui, "other.ts", "done"));
		expect(renderText(group)).toContain("image.png — failed");
		group.setShowImages(false);
		expect(renderText(group)).toContain("image.png — [Image: [image/png]]");
		group.dispose();
	});
});
