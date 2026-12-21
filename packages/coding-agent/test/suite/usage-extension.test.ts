// Real command dispatch, persisted parent session, and in-memory child/UI. No network or live terminal.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Container, getKeybindings, setKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import * as usageData from "../../src/bundled/usage/data.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../src/config.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionUIContext, InlineExtension } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { createUsageExtension } from "../../src/index.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

const defaults = getKeybindings();
const builtin = builtInExtensions.filter((ext) => typeof ext !== "function" && ext.name === "usage");
let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "epi-usage-agent-"));
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	onTestFinished(() => {
		setKeybindings(defaults);
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		rmSync(agentDir, { recursive: true, force: true });
	});
});

async function startDashboard(sessionManager = SessionManager.create(agentDir), sessionDir?: string) {
	initTheme("dark");
	const h = await createHarness({
		sessionManager,
		extensionFactories: builtin,
		settings: { quietStartup: true, sessionDir },
	});
	const { session, settingsManager, tempDir } = h;
	const runtime = new AgentSessionRuntime(
		session,
		{
			cwd: tempDir,
			agentDir,
			settingsManager,
			resourceLoader: session.resourceLoader,
			modelRuntime: session.modelRuntime,
			diagnostics: [],
		},
		async () => {
			throw new Error("Unexpected session switch");
		},
	);
	const terminal = new VirtualTerminal(120, 32);
	const mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
	onTestFinished(() => {
		mode.stop("resume-hint");
		h.cleanup();
	});
	const view = mode as unknown as { editorContainer: Container; createExtensionUIContext(): ExtensionUIContext };
	await session.bindExtensions({ mode: "tui", uiContext: view.createExtensionUIContext() });
	const dialog = () => view.editorContainer.children[0];
	const text = (width = 120) => stripAnsi(dialog().render(width).join("\n"));
	const input = (...keys: string[]) => {
		for (const key of keys) dialog().handleInput!(key);
	};
	const command = session.prompt("/usage");
	return { h, terminal, dialog, text, input, command };
}

async function openDashboard(sessionManager?: SessionManager, sessionDir?: string) {
	const dashboard = await startDashboard(sessionManager, sessionDir);
	await vi.waitFor(() => expect(dashboard.text()).toContain("[Graphs]"));
	return dashboard;
}

function saveSession(cwd: string, provider: string, model: string, sessionsDir?: string) {
	const session = SessionManager.create(cwd, sessionsDir);
	session.appendMessage({ role: "user", content: "not part of the report", timestamp: Date.now() });
	session.appendUsage("subagent", provider, model, {
		input: 10,
		output: 2,
		cacheWrite: 0,
		cacheRead: 300,
		totalTokens: 312,
		cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5 },
	});
}

describe("builtin:usage", () => {
	it("registers only a replaceable command, respecting resource selection", async () => {
		const load = async (
			extra: InlineExtension[] = [],
			noExtensions = false,
			additionalExtensionPaths: string[] = [],
		) => {
			const loader = new DefaultResourceLoader({
				cwd: agentDir,
				agentDir,
				extensionFactories: [...builtin, ...extra],
				noExtensions,
				additionalExtensionPaths,
			});
			await loader.reload();
			const result = loader.getExtensions();
			expect(result.errors).toEqual([]);
			return result.extensions.filter((ext) => ext.commands.has("usage"));
		};
		const extensions = await load();
		expect(extensions.map((ext) => ext.path)).toEqual(["builtin:usage"]);
		expect(extensions[0].tools.size).toBe(0);
		expect(extensions[0].handlers.size).toBe(0);
		expect(await load([], true)).toHaveLength(0);
		expect(await load([], true, ["builtin:usage"])).toHaveLength(1);
		const replaced = await load([(pi) => pi.registerCommand("usage", { handler: async () => {} })]);
		expect(replaced).toHaveLength(1);
		expect(replaced[0].path).not.toBe("builtin:usage");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:usage"] }));
		expect(await load()).toHaveLength(0);
		expect(existsSync(join(agentDir, "usage-extension-cache.json"))).toBe(false);
	});

	it("does not open a dialog, scan sessions, or prompt the model outside the terminal", async () => {
		const h = await createHarness({ extensionFactories: [createUsageExtension()] });
		onTestFinished(h.cleanup);
		const notify = vi.fn();
		const ui = createTestUiContext({ notify });
		const custom = vi.spyOn(ui, "custom");
		await h.session.bindExtensions({ mode: "rpc", uiContext: ui });
		await h.session.prompt("/usage");
		expect(notify).toHaveBeenCalledWith("/usage requires interactive mode.", "warning");
		expect(custom).not.toHaveBeenCalled();
		expect(h.faux.state.callCount).toBe(0);
		expect(h.sessionManager.getEntries()).toEqual([]);
	});

	it("stops the active scan when the dashboard is closed before loading finishes", async () => {
		const collect = vi
			.spyOn(usageData, "collectUsageData")
			.mockImplementationOnce(
				({ signal } = {}) =>
					new Promise((resolve) => signal?.addEventListener("abort", () => resolve(null), { once: true })),
			);
		const { h, input, command, text } = await startDashboard();
		await vi.waitFor(() => expect(text()).toContain("Loading usage"));
		input("\x1b");
		await command;
		expect(collect).toHaveBeenCalledOnce();
		expect(collect.mock.calls[0][0]?.signal?.aborted).toBe(true);
		expect(h.faux.state.callCount).toBe(0);
	});

	it("scans all default projects, filters and exports each view using the user's keybindings", async () => {
		const exportsDir = join(agentDir, "exports");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ "usage-extension": { exportDir: exportsDir } }));
		writeFileSync(join(agentDir, "keybindings.json"), JSON.stringify({ "app.usage.view": "z" }));
		saveSession(join(agentDir, "first"), "alpha", "worker");
		saveSession(join(agentDir, "second"), "beta", "parent");
		const { h, dialog, input, text, command } = await openDashboard();
		expect(text()).toContain("[All Time]");
		expect(text()).toContain("[z] view");
		expect(text()).toMatch(/alpha[\s\S]*beta/);
		input("v", "m", "g", "c");
		expect(text()).toContain("Per bucket tokens · by model");
		input("\x1b[B", "\r", "e");
		expect(text()).toContain("Saved ");
		input("a", "z", "\r");
		expect(text()).toContain("[Table]");
		expect(text()).toContain("worker");
		expect(text()).toMatch(/Total +2 +- +\$3\.00 +24/);
		input("/", ..."worker", "\r", "e");
		expect(text()).not.toContain("beta");
		expect(text()).toMatch(/Total +1 +- +\$1\.50 +12/);
		input("x");
		expect(text()).toContain("Nothing matches");
		input("a", "\t");
		expect(text()).toContain("[Today]");
		input("\x1b[D", "z", "e");
		expect(text()).toContain("[Insights]");
		expect(text()).toContain("recorded outside assistant messages");
		const files = readdirSync(exportsDir);
		expect(files).toHaveLength(3);
		const content = (prefix: string) =>
			readFileSync(join(exportsDir, files.find((file) => file.startsWith(prefix))!), "utf8");
		expect(content("usage-graph-").split("\n")[0]).toBe("bucket_start,Total,parent");
		expect(content("usage-table-allTime-filtered-")).toContain("alpha,worker,1,0,1.5,12,10,2,300,0");
		expect(JSON.parse(content("usage-insights-")).totals).toEqual({ costUsd: 3, messages: 0, sessions: 2 });
		for (let page = 0; page < 3; page++) {
			for (const width of [1, 12, 40, 80, 120]) {
				for (const line of dialog().render(width)) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					expect(line).not.toMatch(/[\r\n]/);
				}
			}
			input("z");
		}
		input("q");
		await command;
		expect(h.sessionManager.getEntries()).toEqual([]);
		expect(h.faux.state.callCount).toBe(0);
	});

	it("uses the resolved custom session directory and pages through large tables", async () => {
		const customDir = join(agentDir, "custom");
		mkdirSync(customDir);
		saveSession(agentDir, "elsewhere", "other");
		for (let i = 0; i < 25; i++) saveSession(agentDir, "custom-provider", `child-${i}`, customDir);
		const { terminal, input, text, command } = await openDashboard(SessionManager.create(agentDir, customDir));
		expect(text()).toContain("custom-provider");
		expect(text()).not.toContain("elsewhere");
		terminal.resize(120, 24);
		input("v", "\r");
		expect(text()).toContain("child-0");
		expect(text()).toContain("scroll");
		input("\x1b[6~");
		expect(text()).not.toContain("child-0");
		input("\x1b[6~");
		expect(text()).toMatch(/Total +25 +- +\$37\.5/);
		input("\x1b");
		await command;
	});

	it.each(["setting", "env", "flag"])(
		"honors a custom directory from %s even in --no-session mode",
		async (source) => {
			const savedArgs = process.argv;
			onTestFinished(() => {
				process.argv = savedArgs;
			});
			const dir = (name: string) => join(agentDir, name);
			for (const name of ["setting", "env", "flag"]) saveSession(agentDir, `from-${name}`, "model", dir(name));
			vi.stubEnv(ENV_SESSION_DIR, source === "setting" ? undefined : dir("env"));
			process.argv = [
				"node",
				"cli.js",
				"--no-session",
				...(source === "flag" ? ["--session-dir", dir("flag")] : []),
				"--",
				"--session-dir",
				dir("ignored"),
			];
			const { text, input, command } = await openDashboard(SessionManager.inMemory(agentDir), dir("setting"));
			expect(text().match(/from-\w+/g)).toEqual([`from-${source}`]);
			input("q");
			await command;
		},
	);

	// tmustier/pi-extensions#152: run our actual in-memory subagent and reconcile its parent JSONL with /session.
	it("counts a delegated run once under its own model after a fork", async () => {
		const sessionManager = SessionManager.create(agentDir);
		const h = await createHarness({
			sessionManager,
			models: [{ id: "main" }, { id: "worker" }],
			initialActiveToolNames: ["subagent"],
			extensionFactories: [
				...builtInExtensions.filter((ext) => typeof ext !== "function" && ["usage", "subagent"].includes(ext.name)),
				(pi) => {
					// Faux estimates tokens but charges zero. Give only the child a cost so a missing bill cannot pass.
					pi.on("message_end", ({ message }) => {
						if (message.role !== "assistant" || message.model !== "worker") return;
						const usage = { ...message.usage, cost: { ...message.usage.cost, output: 1.25, total: 1.25 } };
						return { message: { ...message, usage } };
					});
				},
			],
		});
		onTestFinished(async () => {
			await h.session.beginShutdown();
			h.cleanup();
		});
		h.session.agent.sessionId = h.session.sessionId;
		await h.session.bindExtensions({});
		const reply: FauxResponseFactory = (_ctx, _opts, state, model) => {
			if (model.id === "worker") return fauxAssistantMessage("child report");
			if (state.callCount === 1)
				return fauxAssistantMessage(fauxToolCall("subagent", { prompt: "check", model: "worker" }), {
					stopReason: "toolUse",
				});
			return fauxAssistantMessage("parent reply");
		};
		h.setResponses(Array.from({ length: 8 }, () => reply));
		await h.session.prompt("delegate");
		await vi.waitFor(() =>
			expect(h.session.messages.some((m) => m.role === "custom" && m.customType === "task-result")).toBe(true),
		);
		await h.session.waitForIdle();
		const records = sessionManager.getEntries().filter((entry) => entry.type === "usage");
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ kind: "subagent", model: "worker" });
		const before = h.session.getSessionStats();
		expect(before.cost).toBe(1.25);
		SessionManager.forkFrom(sessionManager.getSessionFile()!, agentDir);
		const data = await usageData.collectUsageData({ cachePath: null });
		expect(data?.allTime.totals.messages).toBe(before.assistantMessages);
		expect(data?.allTime.totals.cost).toBeCloseTo(before.cost);
		expect(data?.allTime.totals.tokens.total).toBe(before.tokens.total - before.tokens.cacheRead);
		const worker = data?.allTime.providers.get(records[0].provider)?.models.get("worker");
		expect(worker?.messages).toBe(0);
		expect(worker?.cost).toBe(1.25);
		expect(worker?.tokens.output).toBeGreaterThan(0);
		expect(worker?.tokens.output).toBe(records[0].usage.output);
	});
});
