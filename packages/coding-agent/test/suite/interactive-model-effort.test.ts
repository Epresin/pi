// Exercise model and effort selection in the in-memory TUI with the real session and storage.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelsRefreshResult } from "@earendil-works/pi-ai";
import { type Container, getKeybindings, setKeybindings, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { createSubagentExtension, ModelEffortSelector } from "../../src/index.ts";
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
	ui: TUI;
	editorContainer: Container;
	handleModelCommand(searchTerm?: string): Promise<void>;
	showModelSelector(initialSearchInput?: string): void;
	createExtensionUIContext(): ExtensionUIContext;
};

beforeEach(async () => {
	agentDir = mkdtempSync(join(tmpdir(), "epi-picker-"));
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	initTheme("dark");
	h = await createHarness({
		models: [{ id: "first", reasoning: true }, { id: "second", reasoning: true }, { id: "plain" }],
		settings: { defaultThinkingLevel: "medium", modelThinkingLevels: { "faux/second": "low" } },
		extensionFactories: [createSubagentExtension()],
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

describe("/subagent-model", () => {
	it("configures a tier through both pages without changing the parent session or its defaults", async () => {
		const command = h.session.prompt("/subagent-model");
		await vi.waitFor(() => expect(text()).toContain("Subagent models"));
		expect(text()).toMatch(/fast +Not configured[\s\S]*balanced +Inherit parent[\s\S]*super +Not configured/);
		input(down, enter);
		expect(text()).toContain("Subagent model · balanced");
		expect(text()).toContain("→ ✓ Inherit parent");
		expect(text()).not.toContain("set as default");
		input(..."second", enter);
		expect(text()).toContain("Thinking Level for second");
		expect(text()).toContain("→   low");
		input(..."max", esc);
		expect(text()).toContain("→   second");
		expect(text()).not.toContain("Inherit parent");
		input(esc);
		expect(h.settingsManager.getSubagentModel("balanced")).toBe("inherit");
		input(enter, ..."sec", enter, ..."max", enter);
		expect(text()).toMatch(/balanced +faux\/second · max/);
		input(enter);
		expect(text()).toContain("→ ✓ second");
		input(enter);
		expect(text()).toContain("→ ✓ max");
		input(esc, esc, esc);
		await command;
		await h.settingsManager.reload();
		expect(h.settingsManager.getSubagentModel("balanced")).toEqual({
			provider: "faux",
			model: "second",
			thinkingLevel: "max",
		});
		expect(h.settingsManager.getAllModelThinkingLevels()).toEqual({ "faux/second": "low" });
		expect(h.settingsManager.getDefaultModel()).toBeUndefined();
		expect(h.session.model?.id).toBe("first");
		expect(h.session.thinkingLevel).toBe("off");
		expect(h.sessionManager.getEntries()).toEqual([]);
		await view.handleModelCommand();
		expect(text()).not.toMatch(/Inherit parent|Not configured/);
		input(esc);
	});

	it("saves inheritance, explicit disabling and a one-level model immediately, even across catalog refresh", async () => {
		const command = h.session.prompt("/subagent-model");
		await vi.waitFor(() => expect(text()).toContain("Subagent models"));
		input(enter);
		expect(text()).toContain("→ ✓ Not configured");
		input(up);
		await vi.waitFor(() => expect(text()).toContain("Model catalogs refreshed"));
		expect(text()).toContain("→   Inherit parent");
		input(enter);
		expect(text()).toMatch(/fast +Inherit parent/);
		input(down, enter, down, enter);
		expect(text()).toMatch(/balanced +Not configured/);
		input(down, enter, ..."plain", enter);
		expect(text()).toMatch(/super +faux\/plain · off/);
		input(esc);
		await command;
		await h.settingsManager.reload();
		expect(h.settingsManager.getSubagentModel("fast")).toBe("inherit");
		expect(h.settingsManager.getSubagentModel("balanced")).toBeNull();
		expect(h.settingsManager.getSubagentModel("super")).toEqual({
			provider: "faux",
			model: "plain",
			thinkingLevel: "off",
		});
	});

	it("shows an unavailable preset and allows clearing it without an available catalog", async () => {
		vi.mocked(h.session.modelRuntime.getAvailableSnapshot).mockReturnValue([]);
		h.settingsManager.setSubagentModel("fast", { provider: "old", model: "retired", thinkingLevel: "low" });
		const command = h.session.prompt("/subagent-model");
		await vi.waitFor(() => expect(text()).toContain("old/retired · low [unavailable]"));
		input(enter, esc);
		expect(text()).toContain("old/retired · low [unavailable]");
		input(enter, down, enter, esc);
		await command;
		expect(h.settingsManager.getSubagentModel("fast")).toBeNull();
	});
});

describe("model and effort selection", () => {
	it("returns the selection without requiring a session or a save action", () => {
		const onSelect = vi.fn();
		const picker = new ModelEffortSelector(view.ui, {
			modelRuntime: h.session.modelRuntime,
			initialSearchInput: "second",
			getInitialLevel: () => "high",
			onSelect,
			onCancel: vi.fn(),
		});
		try {
			picker.focused = true;
			picker.handleInput(enter);
			expect(picker.focused).toBe(true);
			const page = stripAnsi(picker.render(105).join("\n"));
			expect(page).toContain("→   high");
			expect(page).not.toContain("set as default");
			expect(onSelect).not.toHaveBeenCalled();
			picker.handleInput(enter);
			expect(onSelect).toHaveBeenCalledExactlyOnceWith({ model: h.getModel("second"), thinkingLevel: "high" });
			expect(h.sessionManager.getEntries()).toEqual([]);
		} finally {
			picker.dispose();
		}
	});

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

	it.each(["removed", "changed", "scoped removal"])(
		"does not save a stale effort when a model is %s during refresh",
		async (change) => {
			const refresh = Promise.withResolvers<ModelsRefreshResult>();
			vi.mocked(h.session.modelRuntime.refresh).mockReturnValue(refresh.promise);
			if (change === "scoped removal") h.session.setScopedModels([{ model: h.getModel("second")! }]);
			view.showModelSelector("sec");
			input(enter, ..."max");
			const replacement = { ...h.getModel("second")!, thinkingLevelMap: { max: null } };
			vi.mocked(h.session.modelRuntime.getAvailableSnapshot).mockReturnValue(
				change === "changed" ? [replacement] : [h.getModel()],
			);
			refresh.resolve({ aborted: false, errors: new Map() });
			await new Promise<void>((resolve) => setImmediate(resolve));
			input(save);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(h.session.model?.id).toBe("first");
			expect(h.settingsManager.getDefaultModel()).toBeUndefined();
			expect(text()).toContain("Model catalog changed");
			if (change === "scoped removal") {
				expect(text()).not.toContain("second [faux]");
				input("\t");
				expect(text()).toContain("Scope: all");
			}
			if (change === "changed") {
				input(enter);
				expect(text()).not.toContain("max");
				input(esc);
			}
			input(esc);
		},
	);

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
