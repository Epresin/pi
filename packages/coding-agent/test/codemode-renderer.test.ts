import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	type Component,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createToolHtmlRenderer } from "../src/core/export-html/tool-renderer.ts";
import type { ToolRenderContext } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { withBuiltInRenderers } from "../src/core/tools/renderers/index.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import type { CodemodeNestedCall, CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";
import { keyHint, keyText } from "../src/modes/interactive/components/keybinding-hints.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

function render(
	result: AgentToolResult<CodemodeToolDetails | undefined>,
	isError = false,
	expanded = true,
	width = 200,
): string {
	const context = {
		args: { code: "" },
		toolCallId: "call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: false,
		isError,
		durationMs: undefined,
		outputPad: 1,
		keyText,
		keyHint,
	} satisfies ToolRenderContext;
	const component = codemodeRenderers.renderResult?.(
		result,
		{ expanded, isPartial: false },
		theme,
		context,
	) as Component;
	return stripVTControlCharacters(component.render(width).join("\n"))
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
}

function nested(name: string, args: string, overrides: Partial<CodemodeNestedCall> = {}): CodemodeNestedCall {
	return { id: "call/1", name, args, status: "ok", ...overrides };
}

const originalKeys = getKeybindings();

describe("codemode renderer", () => {
	beforeAll(() => initTheme("dark"));
	afterEach(() => {
		vi.useRealTimers();
		resetCapabilitiesCache();
		setKeybindings(originalKeys);
	});

	it("hides the script header and shows the output", () => {
		const text = render({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "hello" },
			],
			details: { calls: [{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 5 }] },
		});
		expect(text).toBe('✓ read {"path":"a"} 5ms\n\nhello');
	});

	it("shows the cost of model calls and their total", () => {
		const call = { name: "models.classify", args: "scorer/judge", status: "ok" as const, durationMs: 5 };
		const text = render({
			content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
			details: {
				calls: [
					{ ...call, id: "call/models.classify/1", cost: 0.000012936 },
					{ ...call, id: "call/models.classify/2", cost: 0.02 },
					{ ...call, id: "call/models.classify/3" },
				],
			},
		});
		expect(text).toBe(
			[
				"✓ models.classify scorer/judge 5ms $0.000013",
				"✓ models.classify scorer/judge 5ms $0.02",
				"✓ models.classify scorer/judge 5ms",
				"Model calls: $0.02",
			].join("\n"),
		);
	});

	it("shows results without a header, such as rejected options", () => {
		const text = render(
			{
				content: [{ type: "text", text: "The @options line must be followed by JavaScript source" }],
				details: undefined,
			},
			true,
		);
		expect(text).toBe("The @options line must be followed by JavaScript source");
	});

	it("hides large successful results even for pure scripts, retaining the full output path", () => {
		const result: AgentToolResult<CodemodeToolDetails> = {
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "x".repeat(1000) },
			],
			details: { calls: [], fullOutputPath: "/tmp/out.txt" },
		};
		const lines = render(result, false, false, 50).split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^JavaScript/);
		expect(lines[1].trim()).toBe("Full output: /tmp/out.txt");
		expect(render(result, false, true, 50).split("\n")).toEqual(Array(20).fill("x".repeat(50)));
	});

	it("shows actions and live progress, and expands to the full script, calls and output exactly once", () => {
		vi.useFakeTimers();
		const code = Array.from({ length: 12 }, (_, i) => `const item${i} = ${i};`).join("\n");
		const calls = Array.from({ length: 10 }, (_, i) => ({
			id: `batch/${i}`,
			name: "read",
			args: JSON.stringify({ path: `file-${i}.ts` }),
			status: "ok" as const,
			durationMs: 5,
		}));
		const ui = { requestRender: vi.fn() } as unknown as TUI;
		const row = new ToolExecutionComponent("codemode", "batch", { code }, {}, codemodeRenderers, ui, "/");
		const display = () =>
			row
				.render(100)
				.map((line) => stripVTControlCharacters(line).trimEnd())
				.join("\n");
		row.markExecutionStarted();
		row.updateResult({ content: [], details: { calls: [{ ...calls[0], status: "running" }] }, isError: false }, true);
		const live = display();
		expect(live).toContain("• codemode");
		expect(live).toContain("└ … read file-0.ts");
		expect(live).toContain("1 running");
		expect(live).not.toContain("const item");
		expect(live).toContain("Elapsed 0.0s");

		row.updateResult({
			content: [
				{ type: "text", text: "Script completed\nWall time 1.2 seconds\nOutput:\n" },
				{ type: "text", text: Array.from({ length: 7 }, (_, i) => `output-${i}`).join("\n") },
			],
			details: { calls },
			isError: false,
			durationMs: 1200,
		});
		const preview = display();
		expect(preview.match(/• codemode/g)).toHaveLength(1);
		expect(preview).not.toContain("const item");
		expect(preview).toContain("2 more calls");
		expect(preview).not.toContain("read file-1.ts");
		expect(preview).toContain("└ read file-2.ts");
		expect(preview).toContain("read file-9.ts");
		expect(preview).toContain("10 calls");
		expect(preview).not.toContain("output-");
		expect(preview).not.toContain("Script completed");
		expect(preview).toContain("Took 1.2s");
		expect(vi.getTimerCount()).toBe(0);

		row.setExpanded(true);
		const expanded = display();
		expect(expanded).toContain("const item11 = 11;");
		expect(expanded.match(/const item0 = 0;/g)).toHaveLength(1);
		expect(expanded).toContain('✓ read {"path":"file-0.ts"} 5ms');
		expect(expanded).toContain('✓ read {"path":"file-9.ts"} 5ms');
		expect(expanded).toContain("output-6");
		expect(expanded).not.toContain("to expand");
		row.setExpanded(false);
		expect(display()).toBe(preview);
	});

	it.each([
		["read", { path: "src/test.ts", offset: "25", limit: "13" }, "read src/test.ts:25-37"],
		["read", { file_path: "notes.txt", offset: null, limit: null }, "read notes.txt"],
		["write", { path: "src/out.ts", content: "hidden file content" }, "write src/out.ts"],
		["edit", { path: "src/edit.ts", edits: [{ oldText: "old", newText: "new" }] }, "edit src/edit.ts"],
		["bash", { command: "npm run check", timeout: 90 }, "$ npm run check (timeout 90s)"],
		["powershell", { command: "Get-Date" }, "PS> Get-Date"],
		["grep", { pattern: "needle", path: "src", glob: "*.ts" }, "grep /needle/ in src (*.ts)"],
		["find", { pattern: "*.ts", path: "src", limit: 5 }, "find *.ts in src (limit 5)"],
		["ls", { path: "src" }, "ls src"],
	] as const)(
		"uses the standalone %s title, styles and links without starting a second tool row",
		(name, args, expected) => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const ui = { requestRender() {} } as unknown as TUI;
			const direct = new ToolExecutionComponent(
				name,
				"direct",
				args,
				{},
				withBuiltInRenderers(name, undefined),
				ui,
				"/work",
			);
			const batch = new ToolExecutionComponent(
				"codemode",
				"call",
				{ code: "return 42;" },
				{},
				codemodeRenderers,
				ui,
				"/work",
			);
			direct.updateResult({ content: [], isError: false });
			batch.updateResult({ content: [], isError: false, details: { calls: [nested(name, JSON.stringify(args))] } });
			const line = batch.render(120)[2];
			expect(stripVTControlCharacters(line).trim()).toBe(`└ ${expected}`);
			const standalone = direct.render(120)[1].split("•")[1];
			// The shell resets styling after its bullet. Compare from the native title onwards.
			const title = standalone.slice(standalone.indexOf(" ") + 1).trimEnd();
			expect(line).toContain(title);
		},
	);

	it("uses bounded argument previews from saved sessions, including truncated edits and commands", () => {
		const calls = [
			nested("edit", '{"path":"file.ts","edits":[{"oldText":"secret...'),
			nested("write", '{"path":"output.ts","content":"secret...'),
			nested("bash", '{"command":"check-something...'),
			nested("mcp__docs__search", '{"query":"api"}'),
			nested("third_party", '{"query":"first\\nsecond"}'),
			nested("models.classify", "provider/model", { cost: 0.016 }),
		];
		const preview = render({ content: [], details: { calls } }, false, false);
		expect(preview).toContain("edit file.ts");
		expect(preview).toContain("write output.ts");
		expect(preview).not.toContain("secret");
		expect(preview).toContain("$ check-something...");
		expect(preview).toContain('docs/search query="api"');
		expect(preview).toContain('third_party query="first second"');
		expect(preview).toContain("models.classify provider/model");
		expect(preview).toContain("$0.02");
	});

	it("keeps failures, cancellations, running calls and writes ahead of a long tail of reads", () => {
		const calls = [
			nested("edit", '{"path":"config.ts"}'),
			nested("bash", '{"command":"test"}', { status: "error", error: "command failed\nnext line" }),
			nested("bash", '{"command":"cancel"}', { status: "cancelled" }),
			nested("bash", '{"command":"build"}', { status: "running" }),
			...Array.from({ length: 10 }, (_, i) => nested("read", JSON.stringify({ path: `${i}.ts` }))),
		];
		const preview = render({ content: [], details: { calls } }, false, false);
		expect(preview).toMatch(/edit config.ts.*✗ \$ test.*command failed.*⊘ \$ cancel.*… \$ build.*read 9.ts/s);
		expect(preview).not.toContain("read 0.ts");
		expect(preview).toContain("6 more calls");
		expect(preview).toContain("14 calls · 1 failed · 1 cancelled · 1 running");
	});

	it("shows a script failure even after a large print, and restores the output on expansion", () => {
		const result = {
			content: [
				{ type: "text" as const, text: "Script failed\nWall time 1.1 seconds\nOutput:\n" },
				{
					type: "text" as const,
					text: `${"noise".repeat(1000)}\nScript error:\nError: failed assertion\nstack trace`,
				},
			],
			details: { calls: [nested("read", '{"path":"test.ts"}')] },
		};
		const preview = render(result, true, false, 40);
		expect(preview).toContain("Error: failed assertion");
		expect(preview).not.toContain("noise");
		expect(preview).not.toContain("Script failed");
		expect(render(result, true)).toContain("noise");
		expect(render(result, true)).toContain("stack trace");
	});

	it("keeps each action on one line across resizes and uses the configured expand binding", () => {
		setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+e" }));
		const ui = { requestRender() {} } as unknown as TUI;
		const row = new ToolExecutionComponent(
			"codemode",
			"call",
			{ code: "hidden code" },
			{ leadingSpacer: false },
			codemodeRenderers,
			ui,
			"/",
		);
		const command = `${"a".repeat(50)}\n\x1b[31munstyled\x1b[0m`;
		row.updateResult({
			content: [],
			details: { calls: [nested("bash", JSON.stringify({ command }))] },
			durationMs: 50,
			isError: false,
		});
		const narrow = row.render(28);
		expect(narrow).toHaveLength(3);
		expect(narrow.every((line) => visibleWidth(line) <= 28)).toBe(true);
		expect(narrow[1]).toContain("…");
		expect(row.render(28)).toBe(narrow);
		const wide = row.render(120);
		expect(wide).toHaveLength(3);
		expect(wide[1]).not.toContain("\x1b[31m");
		expect(stripVTControlCharacters(wide[1])).toContain("a unstyled");
		expect(stripVTControlCharacters(wide[2])).toContain("1 call · Took 50ms · ctrl+e to expand");
	});

	it("keeps image placeholders without exposing output and isolates malformed file URLs", () => {
		setCapabilities({ images: null, hyperlinks: true, trueColor: true });
		const calls = [nested("read", '{"path":"file://%"}'), nested("bash", '{"command":"pwd"}')];
		const preview = render(
			{
				content: [
					{ type: "text", text: "not visible" },
					{ type: "image", mimeType: "image/png", data: "" },
				],
				details: { calls },
			},
			false,
			false,
		);
		expect(preview).toContain("read");
		expect(preview).toContain("$ pwd");
		expect(preview).toContain("image/png");
		expect(preview).not.toContain("not visible");
	});

	it("keeps script and output in the HTML expansion even though the call is rendered only once", () => {
		const html = createToolHtmlRenderer({ getToolRenderers: () => codemodeRenderers, theme, cwd: "/" });
		const header = html.renderCall("id", "codemode", { code: "return hiddenScript;" });
		const result = html.renderResult(
			"id",
			"codemode",
			[{ type: "text", text: "hiddenOutput" }],
			{ calls: [nested("read", '{"path":"test.ts"}')] },
			false,
		);
		expect(header).not.toContain("hiddenScript");
		expect(result?.collapsed).toContain("test.ts");
		expect(result?.collapsed).not.toContain("hiddenOutput");
		expect(result?.expanded).toContain("hiddenScript");
		expect(result?.expanded).toContain("hiddenOutput");
	});

	it("stops live elapsed-time updates when a transcript preview is disposed", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();
		const component = new ToolExecutionComponent(
			"codemode",
			"preview",
			{ code: "return 1" },
			{},
			codemodeRenderers,
			{ requestRender } as unknown as TUI,
			"/",
		);
		component.setExpanded(true);
		component.markExecutionStarted();
		component.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
		component.render(100);
		expect(vi.getTimerCount()).toBe(2);
		component.dispose();
		requestRender.mockClear();
		vi.advanceTimersByTime(2000);
		expect(requestRender).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	// #10708
	it("shows the elapsed time while the script runs and the total once it finished", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const tui = { requestRender: () => {} } as unknown as TUI;
		const component = new ToolExecutionComponent(
			"codemode",
			"call",
			{ code: "const x = 1;\nprint(x);" },
			{},
			codemodeRenderers,
			tui,
			"/",
		);
		const text = () => stripVTControlCharacters(component.render(120).join("\n"));
		component.markExecutionStarted();
		component.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
		vi.advanceTimersByTime(2_000);
		expect(text().trim()).toMatch(/^• codemode\s+JavaScript · Elapsed 2\.0s/);
		expect(text()).not.toContain("print(x);");
		component.setExpanded(true);
		vi.advanceTimersByTime(1_000);
		expect(text()).toContain("const x = 1;");
		expect(text()).toContain("print(x);");
		expect(text()).toContain("Elapsed 3.0s");

		component.updateResult({ content: [], details: { calls: [] }, isError: false, durationMs: 5_100 }, false);
		expect(text()).toContain("Took 5.1s");
		expect(text()).not.toContain("Elapsed");
	});
});
