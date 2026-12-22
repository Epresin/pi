// Exercise the bundled presentation with the same renderer lookup as live and replayed tool calls.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	Text,
	TuiMainScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { MarkdownTransformer } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { receiptHeading, type TaskReceipt } from "../../src/core/tasks/transcript.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { ChatContainer } from "../../src/modes/interactive/components/chat-container.ts";
import { CompactionSummaryMessageComponent } from "../../src/modes/interactive/components/compaction-summary-message.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./harness.ts";

const names = ["codex-ui", "read", "write", "edit", "bash", "codemode"];
const extensionFactories = builtInExtensions.filter((e) => typeof e !== "function" && names.includes(e.name));
const originalBindings = getKeybindings();
const ui = { requestRender: vi.fn(), mode: "fullscreen" as const, terminal: new VirtualTerminal() };
const ok = { content: [{ type: "text", text: "file contents" }], isError: false, durationMs: 4 };

describe("builtin:codex-ui", () => {
	let h: Harness;
	let chat: ChatContainer;
	beforeEach(async () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		h = await createHarness({ extensionFactories, settings: { quietStartup: true } });
		chat = new ChatContainer(ui);
	});
	afterEach(() => {
		vi.useRealTimers();
		resetCapabilitiesCache();
		setKeybindings(originalBindings);
		h.cleanup();
	});

	function add(name: string, args: Record<string, unknown>) {
		const tool = h.session.extensionRunner.resolveToolRenderers(name, () => h.session.getToolDefinition(name));
		const row = new ToolExecutionComponent(name, `call-${chat.children.length}`, args, {}, tool, ui, h.tempDir);
		chat.addChild(row);
		return row;
	}
	function lines(width = 74) {
		return chat.render(width).map((line) => stripAnsi(line).trimEnd());
	}
	function click(y: number) {
		const height = chat.render(74).length;
		expect(
			chat.handleMouse({
				type: "click",
				button: "left",
				x: 6,
				y,
				screenX: 6,
				screenY: y,
				width: 74,
				height,
				shift: false,
				ctrl: false,
				alt: false,
			})?.handled,
		).toBe(true);
	}

	it("keeps the exploration layout from the first read delta through out-of-order results", () => {
		const first = add("read", {});
		expect(lines()).toEqual(["", " • Exploring", "   └ Read …"]);
		first.updateArgs({ path: "src/main.ts" });
		expect(lines()).toEqual(["", " • Exploring", "   └ Read src/main.ts"]);
		first.setArgsComplete();
		expect(lines()).toEqual(["", " • Exploring", "   └ Read src/main.ts"]);
		const second = add("bash", { command: "rg -n" });
		expect(lines().slice(1, 4)).toEqual([" • Exploring", "   └ Read src/main.ts", " • $ rg -n"]);
		second.updateArgs({ command: 'rg -n "wait_ms" src' });
		second.markExecutionStarted();
		expect(lines()).toEqual(["", " • Exploring", "   └ Read src/main.ts", "     Search wait_ms in src"]);
		second.updateResult(ok);
		expect(lines()[1]).toContain("Exploring");
		first.updateResult(ok);
		expect(lines()[1]).toContain("Explored");
		click(2);
		expect(lines().join("\n")).toContain("file contents");
		expect(lines().join("\n")).toContain('$ rg -n "wait_ms" src');
		first.setExpanded(false);
		second.setExpanded(false);
		expect(lines()[1]).toContain("Explored");
	});

	it("merges only neighboring ranges of the same file and restores every original range on expansion", () => {
		const path = "/etc/os-release";
		for (const offset of [1, 3, 5, 7, 9]) {
			const row = add("read", { path, offset, limit: 2 });
			row.setArgsComplete();
			expect(lines()).toEqual(["", " • Exploring", `   └ Read ${path}:1-${offset + 1}`]);
			row.updateResult(ok);
			expect(lines()).toEqual(["", " • Explored", `   └ Read ${path}:1-${offset + 1}`]);
		}
		add("read", { path, offset: 12, limit: 2 }).updateResult(ok);
		add("read", { path: "x", limit: 2 }).updateResult(ok);
		add("read", { path, offset: 14, limit: 2 }).updateResult(ok);
		const summary = lines(120).join("\n");
		expect(summary).toContain(`Read ${path}:1-10, ${path}:12-13, x:1-2, ${path}:14-15`);
		click(2);
		const expanded = lines().join("\n");
		for (const offset of [1, 3, 5, 7, 9, 12, 14]) expect(expanded).toContain(`${path}:${offset}-${offset + 1}`);
		expect(expanded.match(/file contents/g)).toHaveLength(8);
	});

	it("deduplicates reads but preserves ranges, commas, order, commands and native edit diffs", () => {
		for (const path of ["a,b.ts", "x.ts", "a,b.ts"]) add("read", { path }).updateResult(ok);
		add("read", { path: "x.ts", offset: 5, limit: 2 }).updateResult(ok);
		add("edit", { path: "x.ts" }).updateResult({
			...ok,
			details: { diff: "-1 old\n+1 changed", firstChangedLine: 1 },
		});
		add("bash", { command: "npm run check" }).updateResult({ ...ok, content: [] });
		add("bash", { command: "ls -la src" }).updateResult(ok);
		add("bash", { command: "sed -n '1,4p' src/x.ts" }).updateResult(ok);
		const text = lines().join("\n");
		expect(text).toContain("Read a,b.ts, x.ts, x.ts:5-6\n • edit x.ts");
		expect(text).toContain("+1 changed\n • $ npm run check");
		expect(text).toContain("List src\n     Read src/x.ts");
		expect(text.match(/Explored/g)).toHaveLength(2);
		expect(chat.render(74).join("")).not.toContain("\x1b[48;");
	});

	it("does not describe chains, shell expansion, redirection or potentially mutating switches as reads", () => {
		const commands = [
			"cat a > b",
			"cat a && rm a",
			"find . -delete",
			"find . -exec whoami {} +",
			"fd -x echo",
			"rg --pre helper foo",
			'cat "$(touch a)"',
			"sed -n '1w out' a",
			"ls | sort -o x",
			"ls\ncat x",
		];
		add("read", { path: "a" }).updateResult(ok);
		for (const command of commands) add("bash", { command }).updateResult(ok);
		add("read", { path: "b" }).updateResult(ok);
		const text = lines().join("\n");
		expect(text.match(/Explored/g)).toHaveLength(2);
		expect(text).not.toContain("Read a, b");
		expect(text.match(/• \$/g)).toHaveLength(commands.length);
	});

	it("keeps errors, unsupported images and running receipts visible and outside exploration groups", () => {
		add("read", { path: "a" }).updateResult(ok);
		add("read", { path: "bad" }).updateResult({
			content: [{ type: "text", text: "permission denied" }],
			isError: true,
		});
		add("read", { path: "image.png" }).updateResult({ ...ok, details: { imageUnsupportedByModel: "test-model" } });
		const details: TaskReceipt = {
			kind: "task-receipt",
			tool: "bash",
			taskId: "t42",
			status: "running",
			elapsedMs: 30_000,
		};
		add("bash", { command: "cat log" }).updateResult({
			content: [
				{ type: "text", text: receiptHeading(details) },
				{ type: "text", text: "first\n2\n3\n4\n5\n6\n7" },
			],
			details,
			isError: false,
		});
		add("read", { path: "b" }).updateResult(ok);
		const text = lines().join("\n");
		expect(text.match(/Explored/g)).toHaveLength(2);
		expect(text).not.toContain("Read log");
		expect(text).toContain("permission denied");
		expect(text).toContain("test-model does not support images");
		expect(text).toContain("↗ $ cat log\n   background · t42");
		expect(text).not.toContain("first");
		expect(text).toContain("earlier lines");
		expect(chat.render(74).join("")).toContain(theme.fg("error", theme.bold("•")));
		click(lines().findIndex((line) => line.includes("t42")));
		expect(lines().join("\n")).toContain("first");
		expect(lines().join("\n")).not.toContain("Result will arrive automatically.");
	});

	it("shows Codemode actions instead of script and output until expanded, and prioritizes failures and edits", () => {
		const call = add("codemode", { code: 'return "script body";' });
		const read = { name: "read", args: '{"path":"a.ts"}', status: "ok" };
		call.updateResult({ ...ok, details: { calls: [{ ...read, status: "running" }] } }, true);
		expect(lines().join("\n")).toContain("1 running");
		const calls = [
			{ ...read, status: "error", error: "file missing" },
			{ ...read, name: "edit" },
			...Array(10).fill(read),
		];
		call.updateResult({ ...ok, details: { calls, fullOutputPath: "/tmp/results.txt" } });
		const text = lines().join("\n");
		expect(text).toContain("✗ read a.ts");
		expect(text).toContain("file missing");
		expect(text).toContain("edit a.ts");
		expect(text).toContain("12 calls · 1 failed · Took 4ms");
		expect(text).toContain("Full output: /tmp/results.txt");
		expect(text).not.toContain("script body");
		expect(text).not.toContain("file contents");
		click(1);
		expect(lines().join("\n")).toContain("script body");
		expect(lines().join("\n")).toContain("file contents");
		click(1);
		expect(lines().join("\n")).toEqual(text);
	});

	it("stays in bounds, strips control sequences in labels and follows theme changes", () => {
		add("read", { path: "a.ts" }).updateResult(ok);
		add("read", { path: "子目录/\x1b]0;untrusted\x07中文.ts" }).updateResult(ok);
		const first = chat.render(74);
		expect(chat.render(74)).toBe(first);
		expect(first.join("")).not.toContain("\x1b]0;");
		for (const width of [1, 2, 3, 4, 8, 18, 60]) {
			expect(
				chat
					.render(width)
					.filter((line) => visibleWidth(line) > width)
					.map(stripAnsi),
				`overflow at ${width} columns`,
			).toEqual([]);
		}
		initTheme("light");
		chat.invalidate();
		expect(chat.render(74)).not.toEqual(first);
		expect(lines().join("\n")).toContain("子目录/中文.ts");
	});

	it("retains native image placement and does not fold images into adjacent file names", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		add("read", { path: "a.ts" }).updateResult(ok);
		const image = add("read", { path: "graph.png" });
		image.updateResult({ content: [{ type: "image", data, mimeType: "image/png" }], isError: false });
		add("read", { path: "b.ts" }).updateResult(ok);
		const before = chat.render(74).find((line) => line.includes("\x1b_G"));
		expect(before).toBeDefined();
		expect(
			lines()
				.join("\n")
				.match(/Explored/g),
		).toHaveLength(2);
		expect(lines().join("\n")).not.toContain("Read a.ts, b.ts");
		image.setExpanded(true);
		expect(chat.render(74).find((line) => line.includes("\x1b_G"))).toBe(before);
		image.setShowImages(false);
		expect(chat.render(74).join("")).not.toContain("\x1b_G");
		expect(lines().join("\n")).toContain("image/png");
	});

	it("does not recolor an offscreen header and clear the regular terminal on settlement", () => {
		const screen = new TuiMainScreen(new VirtualTerminal(74, 8));
		chat = new ChatContainer(screen);
		screen.addChild(chat);
		const longCommand = Array.from({ length: 20 }, (_, i) => `echo line-${i}`).join("\n");
		const call = add("bash", { command: longCommand });
		screen.start();
		try {
			screen.renderNow();
			const before = screen.fullRedraws;
			call.updateResult(ok);
			screen.renderNow();
			expect(screen.fullRedraws).toBe(before);
		} finally {
			screen.stop();
		}
	});

	it("shows a script exception even after a long print and uses the configured expansion hint", () => {
		setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+r" }));
		const call = add("codemode", { code: "throw new Error('broken')" });
		call.updateResult({
			content: [{ type: "text", text: `${"printed\n".repeat(15)}Script error:\nError: broken\n    at script` }],
			isError: true,
			details: { calls: [] },
		});
		const shown = lines().join("\n");
		expect(shown).toContain("Error: broken");
		expect(shown).toContain("ctrl+r to expand");
		expect(shown).not.toContain("printed");
		click(1);
		expect(lines().join("\n")).toContain("printed");
	});

	it("does not replace another extension's self-framed tools or existing layout", () => {
		const self = { renderShell: "self" as const, renderCall: () => new Text("custom") };
		const layout = { layout: () => new Text("other") };
		expect(h.session.extensionRunner.resolveToolRenderers("edit", () => self)).toBe(self);
		expect(h.session.extensionRunner.resolveToolRenderers("bash", () => layout)).toBe(layout);
	});

	it("runs a single title animation in TUI mode and releases it on settlement and shutdown", async () => {
		const setTitle = vi.fn();
		const uiContext = createTestUiContext({ setTitle });
		const runner = h.session.extensionRunner;
		await h.session.bindExtensions({ uiContext, mode: "rpc" });
		await runner.emit({ type: "agent_start" });
		expect(setTitle).not.toHaveBeenCalled();
		await h.session.bindExtensions({ uiContext, mode: "tui" });
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		await runner.emit({ type: "agent_start" });
		await runner.emit({ type: "agent_start" });
		expect(vi.getTimerCount()).toBe(baseline + 1);
		const read = add("read", { path: "a" });
		const before = lines();
		vi.advanceTimersByTime(500);
		expect(lines()).not.toEqual(before);
		read.updateResult(ok);
		await runner.emit({ type: "agent_end", messages: [] });
		expect(vi.getTimerCount()).toBe(baseline);
		await runner.emit({ type: "agent_start" });
		await runner.emit({ type: "session_shutdown", reason: "reload" });
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it("can be disabled independently through builtin resource selection", async () => {
		const agentDir = join(h.tempDir, "agent");
		mkdirSync(agentDir);
		const load = async () => {
			const loader = new DefaultResourceLoader({ cwd: h.tempDir, agentDir, extensionFactories });
			await loader.reload();
			return loader;
		};
		expect((await load()).getExtensions().extensions).toContainEqual(
			expect.objectContaining({ path: "builtin:codex-ui" }),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:codex-ui"] }));
		const native = await createHarness({ resourceLoader: await load(), settings: { quietStartup: true } });
		const mode = createMode(native);
		try {
			const paths = native.session.extensionRunner.getExtensionPaths();
			expect(paths).not.toContain("builtin:codex-ui");
			expect(paths).toContain("builtin:bash");
			const id = native.sessionManager.appendCompaction("history", null, 123);
			native.sessionManager.branchWithSummary(id, "branch");
			await mode.init();
			chat = Reflect.get(mode, "chatContainer") as ChatContainer;
			expect(lines()).toContain(" [compaction]");
			expect(lines()).toContain(" [branch]");
			expect(lines().join("\n")).toContain("Compacted from 123 tokens");
		} finally {
			mode.stop();
			native.cleanup();
		}
	});

	it("keeps a compact summary on one line and expands only its transformed Markdown", () => {
		const tokensBefore = 396_271;
		const transform = vi.fn<MarkdownTransformer>((markdown) => markdown.replace("before", "after"));
		const row = new CompactionSummaryMessageComponent(
			{ role: "compactionSummary", summary: "**before**", tokensBefore, timestamp: 0 },
			undefined,
			1,
			[transform],
			"entry-1",
			new Date(0).toISOString(),
			h.session.extensionRunner.getSummaryRenderer(),
		);
		chat.addChild(row);
		const title = `• Context compacted · ${tokensBefore.toLocaleString()} tokens`;
		expect(lines()).toEqual([` ${title} (ctrl+o to expand)`]);
		expect(lines(40)).toEqual([` ${title}`]);
		expect(lines(24)).toEqual([" • Context compacted"]);
		expect(chat.render(74).join("")).not.toContain("\x1b[48;");
		for (const width of [1, 2, 3, 4, 18]) {
			expect(lines(width)).toHaveLength(1);
			expect(visibleWidth(chat.render(width)[0])).toBeLessThanOrEqual(width);
		}
		expect(transform).not.toHaveBeenCalled();
		click(0);
		expect(lines()).toEqual([` ${title}`, "   after"]);
		expect(transform).toHaveBeenCalledWith(
			"**before**",
			expect.objectContaining({
				messageType: "summary",
				messageId: "entry-1",
				timestamp: new Date(0).toISOString(),
				availableWidth: 71,
			}),
		);
		expect(chat.render(74).join("")).not.toContain("\x1b[48;");
		row.setOutputPad(0);
		expect(lines()).toEqual([title, "  after"]);
		click(1);
		setKeybindings(new KeybindingsManager({ "app.tools.expand": [] }));
		chat.invalidate();
		expect(lines()).toEqual([title]);
	});

	function createMode(harness = h) {
		vi.stubEnv("PI_CODING_AGENT_DIR", harness.tempDir);
		const runtime = new AgentSessionRuntime(
			harness.session,
			{
				cwd: harness.tempDir,
				agentDir: harness.tempDir,
				modelRuntime: harness.session.modelRuntime,
				settingsManager: harness.settingsManager,
				resourceLoader: harness.session.resourceLoader,
				diagnostics: [],
			},
			async () => {
				throw new Error("session replacement not expected");
			},
		);
		return new InteractiveMode(runtime, { terminal: new VirtualTerminal(80, 32), tuiMode: "fullscreen" });
	}

	it("uses the same summary renderer for live compaction, replay and branch summaries", async () => {
		const mode = createMode();
		try {
			await mode.init();
			chat = Reflect.get(mode, "chatContainer") as ChatContainer;
			setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+r" }));
			h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			h.sessionManager.appendMessage({ role: "user", content: "summarize this history", timestamp: 1 });
			h.sessionManager.appendMessage({ role: "user", content: "keep this entry", timestamp: 2 });
			h.setResponses([fauxAssistantMessage("**Compaction details**")]);
			const result = await h.session.compact();
			const header = ` • Context compacted · ${result.tokensBefore.toLocaleString()} tokens (ctrl+r to expand)`;
			const notice = " • Earlier messages compacted · /tree for full history";
			expect(lines().filter(Boolean)[0]).toBe(notice);
			expect(lines().filter((line) => line.includes("Earlier messages"))).toEqual([notice]);
			expect(lines(40).filter(Boolean)[0]).toBe(" • Earlier messages compacted · /tree");
			expect(chat.render(74)[lines().indexOf(notice)]).not.toContain("\x1b[48;");
			expect(lines().at(-1)).toBe(header);
			h.sessionManager.branchWithSummary(h.sessionManager.getLeafId(), "**Branch details**");
			chat.clear();
			mode.renderInitialMessages();
			expect(lines().filter((line) => line.includes("•"))).toEqual([header, " • Branch summary (ctrl+r to expand)"]);
			expect(lines().join("\n")).not.toMatch(/\[compaction\]|\[branch\]|details|Earlier messages compacted/);
			const uiContext = h.session.extensionRunner.getUIContext();
			uiContext.setToolsExpanded(true);
			expect(lines()).toContain("   Compaction details");
			expect(lines()).toContain("   Branch details");
			uiContext.setToolsExpanded(false);
			click(lines().indexOf(" • Branch summary (ctrl+r to expand)"));
			expect(lines()).toContain("   Branch details");
			expect(lines()).toContain(header);
		} finally {
			mode.stop();
		}
	});

	it("displays the same group on a live run and a session replay without altering the underlying calls", async () => {
		const mode = createMode();
		try {
			await mode.init();
			chat = Reflect.get(mode, "chatContainer") as ChatContainer;
			h.session.setActiveToolsByName(["read"]);
			for (const name of ["a.txt", "b.txt"]) writeFileSync(join(h.tempDir, name), name);
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("read", { path: "a.txt" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("read", { path: "b.txt" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("read both");
			const live = lines();
			expect(live.join("\n")).toContain("Read a.txt, b.txt");
			expect(h.session.messages.filter((m) => m.role === "toolResult")).toHaveLength(2);
			expect(getToolResult(h, "read").isError).toBe(false);
			chat.clear();
			mode.renderInitialMessages();
			expect(lines()).toEqual(live);
		} finally {
			mode.stop();
		}
	});
});
