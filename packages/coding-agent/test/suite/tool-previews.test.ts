// Exercise the same built-in renderers with Pi boxes and the optional Codex layout, without executing commands.
import { getKeybindings, setKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { createToolHtmlRenderer } from "../../src/core/export-html/tool-renderer.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { receiptHeading, type TaskReceipt, type WaitSection, waitHeading } from "../../src/core/tasks/transcript.ts";
import { generateDiffString } from "../../src/core/tools/edit-diff.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { ChatContainer } from "../../src/modes/interactive/components/chat-container.ts";
import { createTaskNoticeComponent } from "../../src/modes/interactive/components/task-notice.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, type Harness } from "./harness.ts";

const keys = getKeybindings();
const ui = { mode: "regular" as const, terminal: new VirtualTerminal(80, 32), requestRender() {} };
const taskId = "task_1122334455667788";
const query = { search_query: [{ q: "release notes" }, { q: "migration" }], open: [{ ref_id: "turn1search2" }] };
const command = `python - <<'PY'\n${"print(0)\n".repeat(30)}print(42)\nPY`;
const code = `${"// comment\n".repeat(12)}return 42`;
const scriptHeader = "Script completed\nWall time 0.5 seconds\nOutput:\n";
const content = (...lines: string[]) => lines.map((text) => ({ type: "text" as const, text }));
const output = (text: string, details?: unknown) => ({ content: content(text), details, isError: false });

describe.each(["native", "compact"] as const)("%s tool previews", (style) => {
	let h: Harness;
	let chat: ChatContainer;
	beforeEach(async () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+r" }));
		const names = ["web-run", "write", "edit", "bash", "codemode", "subagent"];
		if (style === "compact") names.push("codex-ui");
		h = await createHarness({
			extensionFactories: builtInExtensions.filter(
				(item) => typeof item !== "function" && names.includes(item.name),
			),
		});
		chat = new ChatContainer(ui);
	});
	afterEach(() => {
		h.cleanup();
		setKeybindings(keys);
	});

	function tool(name: string) {
		return h.session.extensionRunner.resolveToolRenderers(name, () => h.session.getToolDefinition(name));
	}

	function row(name: string, args: unknown) {
		chat.clear();
		const component = new ToolExecutionComponent(
			name,
			"id",
			args,
			{
				getTaskRenderer: (toolName) => tool(toolName)?.renderTaskNotice,
			},
			tool(name),
			ui,
			h.tempDir,
		);
		chat.addChild(component);
		return component;
	}

	function shown(width = 80) {
		const lines = chat.render(width);
		expect(lines.filter((line) => visibleWidth(line) > width)).toEqual([]);
		return lines
			.map((line) => stripAnsi(line).trimEnd())
			.join("\n")
			.trim();
	}

	it("keeps batched web operations on one line and expands the exact arguments and result", () => {
		const call = row("web_run", {});
		call.updateArgs({ search_query: [null] });
		expect(shown()).toContain("web_run");
		call.updateArgs(query);
		const result = output(`${"long result ".repeat(500)}last-word`);
		call.updateResult(result);
		expect(shown()).toMatch(/web_run search "release notes" \(\+2\)$/);
		expect(shown(20).split("\n")).toHaveLength(1);
		call.setExpanded(true);
		expect(shown()).toContain("migration");
		expect(shown()).toContain("turn1search2");
		expect(shown()).toContain("last-word");
		call.setExpanded(false);
		call.updateResult({ ...output(`HTTP 429\n${"noisy details\n".repeat(40)}`), isError: true });
		expect(shown()).toContain("HTTP 429");
		expect(shown().split("\n").length).toBeLessThanOrEqual(5);
	});

	it("labels each web action even with control sequences, mixed-width text, and zero indices", () => {
		for (const [args, summary] of [
			[{ image_query: [{ q: "风景" }] }, 'images "风景"'],
			[{ open: [{ ref_id: "page", lineno: 0 }] }, "open page:0"],
			[{ find: [{ ref_id: "page", pattern: "标题" }] }, 'find "标题" in page'],
			[{ click: [{ ref_id: "page", id: 0 }] }, "click 0 in page"],
			[{ screenshot: [{ ref_id: "page", pageno: 0 }] }, "screenshot page · page 1"],
		] as const) {
			row("web_run", args).updateResult(output("hidden"));
			expect(shown()).toContain(summary);
		}
		row("web_run", { search_query: [{ q: `\x1b[2J\n${"中".repeat(100)}` }] }).updateResult(output("hidden"));
		expect(chat.render(32).join("")).not.toContain("\x1b[2J");
		expect(shown(32).split("\n")).toHaveLength(1);
	});

	it("bounds shell input, keeps the tail, and strips only the generated success line in a preview", () => {
		const call = row("bash", { command });
		const status = "Command exited with code 0";
		const result = output(`first\n${"line\n".repeat(12)}last\n${status}\n${status}`, { from: 0, to: 123 });
		call.updateResult(result);
		const preview = shown();
		expect(preview).toContain("python -");
		expect(preview).toContain("last");
		expect(preview).not.toMatch(/first|print\(42\)/);
		expect(preview.match(/ctrl\+r to expand/g)).toHaveLength(1);
		expect(preview.split(status)).toHaveLength(2);
		expect(preview.split("\n").length).toBeLessThanOrEqual(10);
		call.setExpanded(true);
		expect(shown()).toContain("print(42)");
		expect(shown().split(status)).toHaveLength(3);
		call.setExpanded(false);
		expect(shown()).toBe(preview);
		call.updateResult({
			...output("error\n[Full output: /tmp/log]\nCommand exited with code 7", { from: 0, to: 5 }),
			isError: true,
		});
		expect(shown()).toMatch(/Full output: \/tmp\/log[\s\S]*exited with code 7/);
	});

	it("shows the requested subagent model in both views without treating it as terminal markup", () => {
		const call = row("subagent", { prompt: "review this", model: "\x1b[2Jneon:high" });
		expect(shown()).toContain("subagent neon:high");
		expect(chat.render(80).join("")).not.toContain("\x1b[2J");
		call.setExpanded(true);
		expect(shown()).toMatch(/subagent neon:high\s+review this/);
	});

	it("keeps a single task ID on steering and folds a subagent's answer independently", () => {
		row("subagent", { prompt: "check the tests", task_id: taskId }).updateResult(
			output(`Message queued for ${taskId}.`),
		);
		expect(shown().split(taskId)).toHaveLength(2);
		chat.clear();
		const notice = createTaskNoticeComponent(
			{
				kind: "result",
				tool: "subagent",
				taskId,
				toolCallId: "id",
				elapsedMs: 12000,
				isError: false,
				output: output(`first\n${"line\n".repeat(15)}last`),
			},
			tool("subagent"),
			{},
			ui,
			h.tempDir,
		);
		chat.addChild(notice);
		expect(shown()).toContain("first");
		expect(shown()).not.toContain("last");
		expect(shown().split("\n")).toHaveLength(6);
		notice.setExpanded(true);
		expect(shown()).toContain("last");
	});

	it("keeps a single long write bounded after wrapping, including streamed arguments and resize", () => {
		const call = row("write", { path: "data.json" });
		const args = { path: "data.json", content: JSON.stringify({ data: `${"x".repeat(4000)}tail` }) };
		call.updateArgs(args);
		const preview = shown();
		expect(preview).toContain("data.json");
		expect(preview).toContain("3.9KB");
		expect(preview).not.toContain("tail");
		expect(shown(50).split("\n").length).toBeLessThanOrEqual(5);
		call.setArgsComplete();
		call.updateResult(output("Wrote data.json"));
		expect(shown()).toBe(preview);
		call.setExpanded(true);
		expect(shown()).toContain("tail");
	});

	it("previews the first and last edits with exact counts, but leaves small diffs intact", () => {
		const lines = (prefix: string) => Array.from({ length: 20 }, (_, i) => `${prefix}-${i}`).join("\n");
		const call = row("edit", { path: "file.ts" });
		call.updateResult(output("Edited file.ts", generateDiffString(lines("before"), lines("after"))));
		const preview = shown();
		expect(preview).toContain("(+20 -20)");
		expect(preview).toContain("before-0");
		expect(preview).toContain("after-19");
		expect(preview).not.toContain("after-11");
		expect(preview.split("\n").length).toBeLessThanOrEqual(10);
		call.setExpanded(true);
		expect(shown()).toContain("after-11");
		call.setExpanded(false);
		call.updateResult(output("Edited file.ts", generateDiffString("before\ncontext", "after\ncontext")));
		expect(shown()).toContain("context");
		call.updateResult(output("Edited file.ts", generateDiffString("a".repeat(400), "b".repeat(400))));
		expect(shown(40).split("\n").length).toBeLessThanOrEqual(5);
	});

	it("renders pure Codemode values and keeps the script behind expansion on a receipt", () => {
		const call = row("codemode", { code });
		call.updateResult({ content: content(scriptHeader, "42"), details: { calls: [] }, isError: false });
		expect(shown()).toContain("42");
		expect(shown()).not.toContain("return 42");
		const details: TaskReceipt = {
			kind: "task-receipt",
			taskId,
			tool: "codemode",
			status: "running",
			elapsedMs: 30000,
		};
		call.updateResult({
			content: content(receiptHeading(details), "Running calls:\n  read (30s)"),
			details,
			isError: false,
		});
		expect(shown()).toContain(`background · ${taskId}`);
		expect(shown()).not.toContain("comment");
		call.setExpanded(true);
		expect(shown()).toContain("return 42");
	});

	it("uses the same action preview in a saved task notice and a foreground script", () => {
		const calls = [
			{ name: "web_run", args: JSON.stringify(query), status: "ok" },
			{ name: "edit", args: '{"path":"target.ts"}', status: "ok" },
			{ name: "read", args: '{"path":"src"}', status: "ok" },
		];
		const result = { content: content(scriptHeader, "line1\nline2"), details: { calls }, isError: false };
		row("codemode", { code }).updateResult(result);
		expect(shown()).toContain('web_run search "release notes" (+2)');
		chat.clear();
		const notice = createTaskNoticeComponent(
			{
				kind: "result",
				tool: "codemode",
				toolCallId: "id",
				taskId,
				elapsedMs: 45000,
				isError: false,
				output: result,
			},
			tool("codemode"),
			{},
			ui,
			h.tempDir,
		);
		chat.addChild(notice);
		expect(shown()).toContain('web_run search "release notes" (+2)');
		expect(shown()).toContain("edit target.ts");
		expect(shown()).not.toMatch(/line2|search_query|Took/);
		notice.setExpanded(true);
		expect(shown()).toContain("search_query");
		expect(shown()).toContain("line2");
	});

	it("uses one row per running task in a multi-wait but never cuts off an input request", () => {
		const call = row("wait", { wait_ms: 30000 });
		const blocks = content(waitHeading(30000, 4, 0));
		const sections: WaitSection[] = [];
		for (let i = 0; i < 4; i++) {
			const id = `task_${String(i).repeat(16)}`;
			const heading = `Task ${id} (bash) running; elapsed 1m 0s`;
			sections.push({
				index: blocks.length,
				heading,
				tool: "bash",
				taskId: id,
				status: "running",
				elapsedMs: 60000,
				needsInput: false,
			});
			blocks.push(...content(heading, `hidden-first\n${"step\n".repeat(8)}end-${i}`));
		}
		const result = {
			content: blocks,
			details: { kind: "task-progress", reason: "timeout", waitMs: 30000, running: 4, finishing: 0, sections },
			isError: false,
		};
		call.updateResult(result);
		expect(shown().split("\n")).toHaveLength(style === "compact" ? 5 : 6);
		expect(shown()).toContain("end-3");
		expect(shown()).not.toContain("hidden-first");
		call.setExpanded(true);
		expect(shown().match(/hidden-first/g)).toHaveLength(4);
		call.setExpanded(false);
		sections[2].needsInput = true;
		blocks[sections[2].index + 1].text = "Please choose a branch:\nContinue?";
		call.updateResult(result);
		expect(shown()).toMatch(/needs input[\s\S]*Please choose a branch:[\s\S]*Continue\?/);
	});

	it("keeps full arguments and hidden web results reachable in HTML", () => {
		const html = createToolHtmlRenderer({ getToolRenderers: tool, theme, cwd: h.tempDir });
		const search = html.renderCall("web", "web_run", query);
		expect(search).toContain("<summary>");
		expect(search).toContain("migration");
		const result = html.renderResult("web", "web_run", content("<script>external</script>"), undefined, false);
		expect(result?.collapsed).toContain("Show output");
		expect(result?.expanded).toContain("&lt;script&gt;");
		expect(html.renderCall("cmd", "bash", { command })).toContain("print(42)");
		expect(html.renderCall("code", "codemode", { code })?.replace(/<[^>]+>/g, "")).toContain("return 42");
	});
});
