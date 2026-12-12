// Exercise both entry points in the in-memory TUI with the real session, storage and selector stack.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import { type Container, getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import subagents from "../../src/extensions/subagents/index.ts";
import { getSubagentConfigPath, loadSubagentTiersConfig } from "../../src/extensions/subagents/model-tiers.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, type Harness } from "./harness.ts";

const bindings = getKeybindings();
const enter = "\r";
const esc = "\x1b";
const save = "\x13";
const down = "\x1b[B";
const up = "\x1b[A";
let agentDir: string;
let h: Harness;
let mode: InteractiveMode;
let view: {
	editorContainer: Container;
	handleModelCommand(searchTerm?: string): Promise<void>;
	showModelSelector(initialSearchInput?: string): void;
	createExtensionUIContext(): ExtensionUIContext;
};

beforeEach(async () => {
	agentDir = mkdtempSync(join(tmpdir(), "epi-picker-"));
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	initTheme("codex");
	h = await createHarness({
		models: [{ id: "first", reasoning: true }, { id: "second", reasoning: true }, { id: "plain" }],
		settings: { defaultThinkingLevel: "medium", modelThinkingLevels: { "faux/second": "low" } },
		extensionFactories: [subagents],
	});
	const { session, settingsManager, tempDir } = h;
	h.getModel("second")!.thinkingLevelMap = { off: null, minimal: null, xhigh: "xhigh", max: "max" };
	vi.spyOn(session.modelRuntime, "getAvailableSnapshot").mockReturnValue(h.models);
	vi.spyOn(session.modelRuntime, "refresh").mockResolvedValue({ aborted: false, errors: new Map() });
	const runtime = new AgentSessionRuntime(
		session,
		{
			cwd: tempDir,
			agentDir,
			modelRuntime: session.modelRuntime,
			settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("This test never replaces the session");
		},
	);
	mode = new InteractiveMode(runtime, { terminal: new VirtualTerminal(), tuiMode: "fullscreen" });
	view = mode as unknown as typeof view;
	await session.bindExtensions({ mode: "tui", uiContext: view.createExtensionUIContext() });
});

afterEach(() => {
	mode.stop("resume-hint");
	h.cleanup();
	vi.restoreAllMocks();
	setKeybindings(bindings);
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

function input(...keys: string[]) {
	for (const key of keys) view.editorContainer.children[0].handleInput!(key);
}

function text() {
	return stripAnsi(view.editorContainer.render(105).join("\n"));
}

describe("model and effort selection", () => {
	it("keeps query, scope and selection on back, including a refresh on the effort page", async () => {
		const refresh = Promise.withResolvers<ModelsRefreshResult>();
		vi.mocked(h.session.modelRuntime.refresh).mockReturnValue(refresh.promise);
		h.session.setScopedModels([{ model: h.getModel() }]);
		await view.handleModelCommand();
		input("\t", ..."sec", enter);
		expect(text()).toContain("Thinking Level for second [faux]");
		expect(text()).toMatch(/→ {3}low.*default/);
		expect(text()).not.toMatch(/minimal|✓|No reasoning/);
		expect(text()).toContain("max");
		refresh.resolve({ aborted: false, errors: new Map() });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(text()).toContain("Thinking Level for second");
		input(down, esc);
		await vi.waitFor(() => expect(text()).toContain("Model catalogs refreshed"));
		expect(text()).toContain("sec");
		expect(text()).toContain("→   second");
		expect(text()).not.toContain("first [faux]");
		input(esc);
		expect(h.session.model?.id).toBe("first");
		expect(h.sessionManager.getEntries()).toEqual([]);
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect(h.session.modelRuntime.refresh).toHaveBeenCalledOnce();
	});

	it("prefers an exact high search over the highlighted xhigh", async () => {
		h.settingsManager.setModelThinkingLevel("faux", "second", "xhigh");
		await view.handleModelCommand("sec");
		input(enter);
		expect(text()).toContain("→   xhigh");
		input(..."high");
		expect(text()).toContain("→   high");
		input(enter);
		await vi.waitFor(() => expect(h.session.thinkingLevel).toBe("high"));
	});

	it.each(["removed", "changed"])("does not save a stale effort when a model is %s during refresh", async (change) => {
		const refresh = Promise.withResolvers<ModelsRefreshResult>();
		vi.mocked(h.session.modelRuntime.refresh).mockReturnValue(refresh.promise);
		view.showModelSelector("sec");
		input(enter, ..."max");
		const replacement = { ...h.getModel("second")!, thinkingLevelMap: { max: null } };
		vi.mocked(h.session.modelRuntime.getAvailableSnapshot).mockReturnValue(
			change === "removed" ? [h.getModel()] : [replacement],
		);
		refresh.resolve({ aborted: false, errors: new Map() });
		await new Promise<void>((resolve) => setImmediate(resolve));
		input(save);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(h.session.model?.id).toBe("first");
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect(text()).toContain("Model catalog changed");
		if (change === "changed") {
			input(enter);
			expect(text()).not.toContain("max");
			input(esc);
		}
		input(esc);
	});

	it("edits the current model's live effort without changing defaults or recording the same model", async () => {
		h.session.setThinkingLevel("low");
		await view.handleModelCommand();
		input(enter);
		expect(text()).toMatch(/→ ✓ low/);
		expect(text()).toMatch(/medium.*default/);
		input(down, enter);
		await vi.waitFor(() => expect(h.session.thinkingLevel).toBe("medium"));
		expect(h.sessionManager.getEntries().map((entry) => entry.type)).toEqual([
			"thinking_level_change",
			"thinking_level_change",
		]);
		expect(h.settingsManager.getModelThinkingLevel("faux", "first")).toBeUndefined();
	});

	it("selects the pair just once for this session on Enter", async () => {
		await view.handleModelCommand("sec");
		input(enter, up);
		expect(h.session.model?.id).toBe("first");
		input(enter, enter);
		await vi.waitFor(() => expect(h.session.thinkingLevel).toBe("max"));
		expect(h.session.model?.id).toBe("second");
		expect(h.eventsOfType("thinking_level_changed")).toHaveLength(1);
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect(h.settingsManager.getModelThinkingLevel("faux", "second")).toBe("low");
	});

	it.each([
		[save, enter],
		[enter, save],
	])("defers saving the default until the final choice (%j then %j)", async (first, last) => {
		await view.handleModelCommand("sec");
		input(first, ..."max");
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect(h.sessionManager.getEntries()).toEqual([]);
		input(last);
		await vi.waitFor(() => expect(h.settingsManager.getDefaultModel()).toBe("second"));
		expect(h.settingsManager.getModelThinkingLevel("faux", "second")).toBe("max");
		expect(h.settingsManager.getDefaultThinkingLevel()).toBe("medium");
	});

	it("uses the configured save bindings and forgets the save intent on back", async () => {
		setKeybindings(new KeybindingsManager({ "app.models.save": "ctrl+r", "app.thinking.save": "ctrl+y" }));
		await view.handleModelCommand("sec");
		input("\x12");
		expect(text()).toContain("Enter to set as default");
		input(esc, enter);
		expect(text()).toContain("Ctrl+Y to set as default");
		input(enter);
		await vi.waitFor(() => expect(h.session.model?.id).toBe("second"));
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
	});

	it("skips a one-level model and leaves exact /model commands direct", async () => {
		await view.handleModelCommand("plai");
		input(enter);
		await vi.waitFor(() => expect(h.session.model?.id).toBe("plain"));
		expect(h.session.thinkingLevel).toBe("off");
		await view.handleModelCommand("faux/second");
		expect(h.session.model?.id).toBe("second");
		expect(h.session.thinkingLevel).toBe("low");
	});
});

describe("/subagent-models", () => {
	it("stores independent efforts for the same model, supports inherit and clearing, and never changes the root", async () => {
		const path = getSubagentConfigPath(agentDir);
		const command = h.session.prompt("/subagent-models");
		await vi.waitFor(() => expect(text()).toContain("Subagent Model Tiers"));
		input(down, enter, ..."sec", enter);
		expect(text()).toContain("Thinking Level for second [faux] · balanced");
		expect(text()).toContain("inherit");
		expect(text()).not.toContain("set as default");
		input(esc);
		expect(text()).toContain("→   second");
		expect(existsSync(path)).toBe(false);
		input(enter, ..."xhigh", enter);
		expect(text()).toMatch(/balanced +faux\/second · xhigh/);
		input(down, enter, ..."sec", enter, ..."max", enter);
		expect(loadSubagentTiersConfig(path).tiers).toEqual({
			balanced: { model: "faux/second", effort: "xhigh" },
			super: { model: "faux/second", effort: "max" },
		});
		input(enter, enter);
		expect(text()).toContain("→ ✓ max");
		input(..."inherit", enter);
		expect(loadSubagentTiersConfig(path).tiers.super).toEqual({ model: "faux/second" });
		input(enter, up, enter);
		expect(loadSubagentTiersConfig(path).tiers.super).toBeUndefined();
		input(esc);
		await command;
		expect(h.session.model?.id).toBe("first");
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect(h.settingsManager.getAllModelThinkingLevels()).toEqual({ "faux/second": "low" });
	});
});
