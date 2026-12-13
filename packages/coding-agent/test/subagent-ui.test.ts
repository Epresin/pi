import { type Component, getKeybindings, setKeybindings, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { ExtensionUIContext, SessionPreviewOptions } from "../src/core/extensions/types.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { SubagentInfo, SubagentManager } from "../src/core/subagents/manager.ts";
import type { SubagentTiersConfig } from "../src/core/subagents/model-tiers.ts";
import subagents from "../src/extensions/subagents/index.ts";
import { openSubagentModelsSelector } from "../src/modes/interactive/components/agents-model.ts";
import { openAgentViewer } from "../src/modes/interactive/components/agents-selector.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, createTestUiContext, type Harness } from "./suite/harness.ts";
import { userMsg } from "./utilities.ts";

const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ESC = "\x1b";
const originalKeys = getKeybindings();
let h: Harness;

beforeAll(() => initTheme("dark"));
beforeEach(async () => {
	h = await createHarness({
		models: [{ id: "parent" }, { id: "reasoner", reasoning: true }],
		extensionFactories: [subagents],
	});
});
afterEach(() => {
	setKeybindings(originalKeys);
	vi.useRealTimers();
	h.cleanup();
});

function commandContext(run: (component: Component) => void, overrides: Partial<ExtensionUIContext> = {}) {
	const kb = new KeybindingsManager({ "app.agents.interrupt": "v" });
	setKeybindings(kb);
	const tui = new TuiMainScreen(new VirtualTerminal());
	vi.spyOn(tui, "requestRender").mockImplementation(() => {});
	const ui = createTestUiContext(overrides);
	ui.custom = async <T>(factory: Parameters<typeof ui.custom<T>>[0]) => {
		const { promise, resolve } = Promise.withResolvers<T>();
		const view = await factory(tui, theme, kb, resolve);
		try {
			run(view);
			return promise;
		} finally {
			view.dispose?.();
		}
	};
	h.session.extensionRunner.setUIContext(ui, "tui");
	return h.session.extensionRunner.createCommandContext();
}

function text(view: Component): string {
	return stripAnsi(view.render(160).join("\n"));
}

function agent(name: string, status: SubagentInfo["status"]): SubagentInfo {
	return {
		name,
		status,
		modelId: "faux/reasoner",
		reasoningEffort: "high",
		toolUses: 1,
		startedAt: Date.now(),
		updatedAt: Date.now(),
	};
}

describe("/agents", () => {
	it("keeps selection through live updates and native preview, and releases listeners and clocks", async () => {
		vi.useFakeTimers();
		const agents: SubagentInfo[] = [];
		let refresh!: () => void;
		const unsubscribe = vi.fn();
		const cancel = vi.fn(() => true);
		const preview: SessionPreviewOptions = {
			label: "writer",
			messages: [userMsg("Initial assignment")],
			isRunning: () => true,
			subscribe: () => unsubscribe,
		};
		const load = vi.fn(() => preview);
		const ctx = commandContext(
			(view) => {
				if (load.mock.calls.length) {
					expect(text(view)).toContain("Work finished");
					expect(text(view)).not.toContain("v interrupt");
					view.handleInput?.("v");
					expect(cancel).toHaveBeenCalledTimes(1);
					return view.handleInput?.(ESC);
				}
				expect(text(view)).toContain("No subagents");
				agents.push(agent("reader", "completed"), { ...agent("writer", "running"), currentTool: "edit" });
				refresh();
				view.handleInput?.(DOWN);
				agents.push(agent("audit", "interrupted"));
				refresh();
				vi.advanceTimersByTime(1000);
				expect(text(view)).toContain("reasoner · 1 tool · running · edit · 1.0s");
				expect(text(view)).toContain("v interrupt");
				expect(view.render(12).every((line) => visibleWidth(line) <= 12)).toBe(true);
				view.handleInput?.("x");
				expect(cancel).not.toHaveBeenCalled();
				view.handleInput?.("v");
				expect(cancel).toHaveBeenCalledWith("writer");
				view.handleInput?.(ENTER);
			},
			{
				async previewSession(options) {
					expect(unsubscribe).toHaveBeenCalledOnce();
					expect(vi.getTimerCount()).toBe(0);
					expect(options).toBe(preview);
					agents[1] = { ...agent("writer", "completed"), lastSummary: "Work\nfinished" };
				},
			},
		);
		await openAgentViewer(ctx, {
			list: () => agents,
			subscribe(listener) {
				refresh = listener;
				return unsubscribe;
			},
			cancel,
			preview: load,
		});
		expect(load).toHaveBeenCalledWith("writer");
		expect(unsubscribe).toHaveBeenCalledTimes(2);
	});

	it("returns to the same row when a saved transcript is missing", async () => {
		const agents = Array.from({ length: 12 }, (_, i) => agent(`reader-${String(i).padStart(2, "0")}`, "completed"));
		agents[10].lastSummary = "Result from page two";
		const notify = vi.fn();
		let opened = 0;
		const ctx = commandContext(
			(view) => {
				if (++opened === 1) {
					view.handleInput?.("\x1b[6~"); // Page down
					return view.handleInput?.(ENTER);
				}
				expect(text(view)).toContain("Result from page two");
				view.handleInput?.(ESC);
			},
			{ notify },
		);
		await openAgentViewer(ctx, {
			list: () => agents,
			subscribe: () => () => {},
			cancel: () => false,
			preview(name) {
				throw new Error(`Missing transcript: ${name}`);
			},
		});
		expect(notify).toHaveBeenCalledWith("Missing transcript: reader-10", "error");
	});
});

describe("/agents-model", () => {
	beforeEach(() => {
		vi.spyOn(h.session.modelRuntime, "refresh").mockResolvedValue({ aborted: false, errors: new Map() });
	});

	it("registers the model picker alongside /agents", () => {
		expect(h.session.extensionRunner.getCommand("agents")).toBeDefined();
		expect(h.session.extensionRunner.getCommand("agents-model")).toBeDefined();
	});

	it("saves only the final model and effort, reopens the selection and can unset the tier", async () => {
		const config: SubagentTiersConfig = { tiers: {} };
		const setTierModel = vi.fn<SubagentManager["setTierModel"]>((tier, model, effort) => {
			if (model) config.tiers[tier] = { model, effort };
			else delete config.tiers[tier];
			return config;
		});
		const { model, thinkingLevel } = h.session;
		const id = `${h.getModel().provider}/reasoner`;
		const ctx = commandContext((view) => {
			expect(text(view)).toMatch(/fast\s+\(not set\)/);
			view.handleInput?.(DOWN);
			view.handleInput?.(ENTER);
			expect(text(view)).toContain("Select model for tier: balanced");
			for (const char of "reasoner") view.handleInput?.(char);
			view.handleInput?.(ENTER);
			expect(text(view)).toContain("Use the parent effort");
			expect(setTierModel).not.toHaveBeenCalled();
			for (const char of "high") view.handleInput?.(char);
			view.handleInput?.(ENTER);
			expect(setTierModel).toHaveBeenCalledWith("balanced", id, "high");
			expect(text(view)).toContain(`${id} · high`);
			view.handleInput?.(ENTER);
			view.handleInput?.(ENTER);
			expect(text(view)).toContain("✓ high");
			for (const char of "inherit") view.handleInput?.(char);
			view.handleInput?.(ENTER);
			expect(setTierModel).toHaveBeenLastCalledWith("balanced", id, undefined);
			expect(text(view)).toContain(`${id} · inherit`);
			view.handleInput?.(ENTER);
			view.handleInput?.(ENTER);
			view.handleInput?.(ESC);
			view.handleInput?.(UP);
			view.handleInput?.(ENTER);
			expect(setTierModel).toHaveBeenLastCalledWith("balanced", undefined, undefined);
			expect(text(view)).toMatch(/balanced\s+\(not set\)/);
			view.handleInput?.(ESC);
		});
		const getTiersConfig = vi.fn(() => config);
		await openSubagentModelsSelector(ctx, h.session, { getTiersConfig, setTierModel });
		expect(getTiersConfig).toHaveBeenCalledOnce();
		expect(h.session.model).toBe(model);
		expect(h.session.thinkingLevel).toBe(thinkingLevel);
	});

	it("keeps the previous tier visible if saving fails", async () => {
		const notify = vi.fn();
		const ctx = commandContext(
			(view) => {
				view.handleInput?.(ENTER);
				view.handleInput?.(UP);
				view.handleInput?.(ENTER);
				expect(text(view)).toContain("parent · inherit");
				view.handleInput?.(ESC);
			},
			{ notify },
		);
		await openSubagentModelsSelector(ctx, h.session, {
			getTiersConfig: () => ({ tiers: { fast: { model: "parent" } } }),
			setTierModel() {
				throw new Error("Read-only file");
			},
		});
		expect(notify).toHaveBeenCalledWith("Could not save fast tier: Read-only file", "error");
	});
});
