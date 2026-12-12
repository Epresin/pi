// Exercise the built-in agent tree with an isolated SDK host and the suite's faux model.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import type { ExtensionContext, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { type CreateAgentSessionOptions, createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import codemode from "../../src/extensions/codemode/index.ts";
import { createMcpExtension } from "../../src/extensions/mcp/index.ts";
import { inChildSessionContext } from "../../src/extensions/subagents/child-context.ts";
import { registerSubagents } from "../../src/extensions/subagents/index.ts";
import { MAILBOX_MESSAGE_TYPE } from "../../src/extensions/subagents/mailbox.ts";
import { getSubagentConfigPath, saveSubagentTiersConfig } from "../../src/extensions/subagents/model-tiers.ts";
import { loadPersistedNodesFromBranch } from "../../src/extensions/subagents/persistence.ts";
import type { CodexSubagentRuntime } from "../../src/extensions/subagents/runtime.ts";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

let h: Harness;
let root: AgentSession;
let runtime: CodexSubagentRuntime;
let ctx: ExtensionContext;
const rootPath = "/root";
const worker = "/root/worker";

afterEach(async () => {
	if (root) {
		await root.abort();
		await emitSessionShutdownEvent(root.extensionRunner, { type: "session_shutdown", reason: "quit" });
		root.dispose();
	}
	h?.cleanup();
	vi.unstubAllEnvs();
});

type Options = Pick<CreateAgentSessionOptions, "tools" | "excludeTools" | "noTools"> & {
	storage?: "disk";
	models?: HarnessOptions["models"];
	extension?: ExtensionFactory;
	disabled?: string[];
	noExtensions?: boolean;
	mcp?: ExtensionFactory;
};

async function setup({ storage, models, extension, disabled, noExtensions, mcp, ...options }: Options = {}) {
	h = await createHarness({ models });
	const cwd = h.tempDir;
	vi.stubEnv(ENV_AGENT_DIR, cwd);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(cwd, "forbidden"));
	const controller: ExtensionFactory = (pi) => {
		if (inChildSessionContext()) return;
		runtime = registerSubagents(pi);
		pi.on("session_start", (_, c) => {
			ctx = c;
		});
	};
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: h.settingsManager,
		extensionFactories: [
			{ name: "codemode", factory: codemode, builtin: true },
			{ name: "subagents", factory: controller, builtin: true },
			...(extension ? [extension] : []),
			...(mcp ? [{ name: "mcp", factory: mcp, builtin: true }] : []),
		],
		noExtensions,
		additionalExtensionPaths: noExtensions ? ["builtin:subagents"] : undefined,
		disabledBuiltinExtensions: disabled,
	});
	await resourceLoader.reload();
	const manager =
		storage === "disk" ? SessionManager.create(cwd, join(cwd, "sessions")) : SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "root private history", timestamp: 1 });
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		settingsManager: h.settingsManager,
		modelRuntime: h.session.modelRuntime,
		model: h.getModel(),
		sessionManager: manager,
		resourceLoader,
		...options,
	});
	root = session;
	await root.bindExtensions({});
}

async function spawn(name = "worker", parent = ctx, caller = rootPath) {
	const result = await runtime.spawnAgent({
		callerPath: caller,
		callerCtx: parent,
		callerModel: parent.model,
		callerThinking: "off",
		taskNameSegment: name,
		message: `initial ${name}`,
	});
	return runtime.nodes.get(result.task_name)!;
}

function gate() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		started: started.promise,
		release: () => release.resolve(),
		reply: async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("released");
		},
	};
}

describe("subagent reasoning effort", () => {
	const models = [{ id: "reasoner", reasoning: true }, { id: "plain" }];
	const reasoner = "faux/reasoner";

	it("retains a custom note when setting or resetting effort, and removes an unset tier", async () => {
		await setup();
		saveSubagentTiersConfig(getSubagentConfigPath(h.tempDir), {
			tiers: { fast: { model: "old", note: "Quick tasks" } },
		});
		runtime.reloadTiersConfig();
		runtime.setTierModel("fast", reasoner, "off");
		expect(runtime.reloadTiersConfig().tiers.fast).toEqual({ model: reasoner, effort: "off", note: "Quick tasks" });
		runtime.setTierModel("fast", reasoner);
		expect(runtime.reloadTiersConfig().tiers.fast).toEqual({ model: reasoner, note: "Quick tasks" });
		runtime.setTierModel("fast", undefined);
		expect(runtime.reloadTiersConfig().tiers).toEqual({});
	});

	it.each([
		["fast", undefined, "low"],
		[undefined, undefined, "medium"],
		["super", undefined, "high"],
		["super", "off", "off"],
		["fast", "max", "high"],
		[reasoner, undefined, "minimal"],
		["faux/plain", "high", "off"],
	])("spawns with model %s and override %s at effective effort %s", async (model, override, expected) => {
		await setup({ models });
		root.setThinkingLevel("minimal");
		runtime.setTierModel("fast", reasoner, "low");
		runtime.setTierModel("balanced", reasoner, "medium");
		runtime.setTierModel("super", reasoner, "high");
		h.setResponses([(_, options) => fauxAssistantMessage(options?.reasoning ?? "off")]);
		const tool = root.agent.state.tools.find((item) => item.name === "spawn_agent")!;
		await tool.execute("spawn", { task_name: "worker", message: "go", model, reasoning_effort: override });
		const child = runtime.nodes.get(worker)!;
		await child.turn?.finished;
		expect(child.lastSummary).toBe(expected);
		expect(child.session!.thinkingLevel).toBe(expected);
		expect(loadPersistedNodesFromBranch(root.sessionManager).get(worker)?.reasoningEffort).toBe(expected);
		expect(runtime.listAgents(rootPath).telemetry[0].reasoning_effort).toBe(expected);
		expect(root.thinkingLevel).toBe("minimal");
	});

	it("rejects invalid overrides and passes max through when the model supports it", async () => {
		await setup({ models });
		h.getModel().thinkingLevelMap = { max: "max" };
		const tool = root.agent.state.tools.find((item) => item.name === "spawn_agent")!;
		const task = { task_name: "worker", message: "go" };
		await expect(tool.execute("bad", { ...task, reasoning_effort: "invalid" })).rejects.toThrow(
			/Invalid reasoning_effort .*max/,
		);
		h.setResponses([(_, options) => fauxAssistantMessage(options?.reasoning ?? "off")]);
		await tool.execute("spawn", { ...task, reasoning_effort: "max" });
		const child = runtime.nodes.get(worker)!;
		await child.turn?.finished;
		expect(child.lastSummary).toBe("max");
	});

	it("inherits the current parent level without tier effort and keeps it across followup and reload", async () => {
		await setup({ models, storage: "disk" });
		runtime.setTierModel("balanced", reasoner);
		root.setThinkingLevel("low");
		h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		const tool = root.agent.state.tools.find((item) => item.name === "spawn_agent")!;
		await tool.execute("spawn", { task_name: "worker", message: "go" });
		const child = runtime.nodes.get(worker)!;
		await child.turn?.finished;
		expect(child.session!.thinkingLevel).toBe("low");
		runtime.setTierModel("balanced", "faux/plain", "off");
		root.setThinkingLevel("high");
		await runtime.followupTask(rootPath, ctx, worker, "continue");
		await child.turn?.finished;
		expect(child.session!.thinkingLevel).toBe("low");
		await root.reload();
		expect(runtime.getTiersConfig().tiers.balanced).toEqual({ model: "faux/plain", effort: "off" });
		// A real reload resets the API registry, including the harness's faux provider.
		const reloaded = registerFauxProvider({ api: h.faux.api, models });
		try {
			reloaded.setResponses([(_, options) => fauxAssistantMessage(options?.reasoning ?? "off")]);
			await runtime.followupTask(rootPath, ctx, worker, "continue after reload");
			const resumed = runtime.nodes.get(worker)!;
			await resumed.turn?.finished;
			expect(resumed.lastSummary).toBe("low");
			expect(resumed.modelId).toBe(reasoner);
			expect(resumed.session!.thinkingLevel).toBe("low");
		} finally {
			reloaded.unregister();
		}
	});
});

describe("delegation policy", () => {
	it("keeps a restricted parent's tool list, clean context and in-memory storage through grandchildren", async () => {
		await setup({ tools: ["read", "spawn_agent"] });
		h.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		const child = await spawn();
		await child.turn?.finished;
		const grandchild = await spawn("second", child.session!.extensionRunner.createContext(), worker);
		await grandchild.turn?.finished;
		for (const node of [child, grandchild]) {
			expect(node.session!.getActiveToolNames().sort()).toEqual(["read", "spawn_agent"]);
			expect(node.session!.getCallableToolNames()).not.toContain("bash");
			expect(node.sessionFile).toBeUndefined();
			expect(node.session!.messages.map(getMessageText).join(" ")).not.toContain("root private history");
			expect(node.status).toBe("completed");
		}
		expect(existsSync(join(h.tempDir, "forbidden"))).toBe(false);
		expect(existsSync(join(h.tempDir, "sessions"))).toBe(false);
	});
	it("loads independent extension instances, preserves indirect exclusions and shuts down once", async () => {
		const stops: string[] = [];
		await setup({
			noTools: "builtin",
			excludeTools: ["mcp__private__*"],
			extension: (pi) => {
				for (const name of ["mcp__private__read", "mcp__public__read"])
					pi.registerTool({
						name,
						label: name,
						description: name,
						exposure: "codemode",
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					});
				pi.on("session_shutdown", (_, c) => {
					stops.push(c.sessionManager.getSessionId());
				});
			},
		});
		h.setResponses([fauxAssistantMessage("ok")]);
		const child = await spawn();
		await child.turn?.finished;
		const session = child.session!;
		expect(session.getActiveToolNames()).toContain("codemode");
		expect(session.getActiveToolNames()).not.toContain("bash");
		expect(session.getCallableToolNames()).toContain("mcp__public__read");
		expect(session.getCallableToolNames()).not.toContain("mcp__private__read");
		await runtime.disposeAll({ type: "session_shutdown", reason: "quit" });
		await runtime.disposeAll({ type: "session_shutdown", reason: "quit" });
		expect(stops).toEqual([session.sessionId]);
	});
	it("does not re-enable extension discovery with only builtin:subagents selected", async () => {
		await setup({ noExtensions: true });
		const dir = join(h.tempDir, "extensions");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "unexpected.ts"),
			'export default function () { throw new Error("unexpected extension"); }',
		);
		h.setResponses([fauxAssistantMessage("ok")]);
		const child = await spawn();
		await child.turn?.finished;
		expect(child.status).toBe("completed");
		expect(child.session!.getToolDefinition("codemode")).toBeUndefined();
		expect(child.session!.getActiveToolNames()).toContain("spawn_agent");
	});

	it.each([true, false])(
		"honors the MCP switch and releases the child's own transport (disabled=%s)",
		async (disabled) => {
			const clients: ReturnType<typeof createInMemoryTransportPair>["client"][] = [];
			const mcp = createMcpExtension({
				loadConfig: () => ({
					servers: [
						{ name: "docs", config: { url: "http://unused.invalid", exposure: "direct" }, source: "test" },
					],
					errors: [],
				}),
				createTransport: () => {
					const { server, client } = createInMemoryTransportPair();
					clients.push(client);
					server.onMessage((message) => {
						if (!("id" in message) || !("method" in message)) return;
						const result =
							message.method === "initialize"
								? {
										protocolVersion: LATEST_PROTOCOL_VERSION,
										capabilities: { tools: {} },
										serverInfo: { name: "docs", version: "1" },
									}
								: { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] };
						void server.send({ jsonrpc: "2.0", id: message.id, result });
					});
					void server.start();
					return client;
				},
			});
			await setup({ mcp, disabled: disabled ? ["mcp"] : [] });
			if (!disabled) await vi.waitFor(() => expect(root.getActiveToolNames()).toContain("mcp__docs__lookup"));
			h.setResponses([fauxAssistantMessage("ok")]);
			const child = await spawn();
			await child.turn?.finished;
			expect(child.session!.getActiveToolNames().includes("mcp__docs__lookup")).toBe(!disabled);
			expect(clients).toHaveLength(disabled ? 0 : 2);
			if (!disabled) {
				// Closing a transport also closes its peer; observe the actual close event.
				const parentClose = vi.fn();
				const childClose = vi.fn();
				clients[0].onClose(parentClose);
				clients[1].onClose(childClose);
				await runtime.disposeAll({ type: "session_shutdown", reason: "quit" });
				expect(childClose).toHaveBeenCalledOnce();
				expect(parentClose).not.toHaveBeenCalled();
			}
		},
	);

	it("keeps disabled extensions and runtime tool restrictions disabled", async () => {
		await setup({ disabled: ["codemode"] });
		root.setActiveToolsByName(["read", "spawn_agent"]);
		h.setResponses([fauxAssistantMessage("ok")]);
		const child = await spawn();
		await child.turn?.finished;
		expect(child.session!.getActiveToolNames().sort()).toEqual(["read", "spawn_agent"]);
		expect(child.session!.getToolDefinition("codemode")).toBeUndefined();
	});
});

describe("child ownership and delivery", () => {
	it.each(["memory", "disk"] as const)(
		"restores pending notes exactly once before a followup (%s)",
		async (storage) => {
			await setup({
				storage: storage === "disk" ? storage : undefined,
				tools: ["read", "spawn_agent", "followup_task"],
			});
			h.setResponses([
				fauxAssistantMessage("first result"),
				fauxAssistantMessage("second result"),
				fauxAssistantMessage("third result"),
			]);
			const child = await spawn();
			await child.turn?.finished;
			const id = child.session!.sessionId;
			if (storage === "disk") expect(readFileSync(child.sessionFile!, "utf8")).toContain("initial worker");
			await runtime.sendMessage(rootPath, worker, "note for later");
			expect(child.status).toBe("completed");
			expect(h.getPendingResponseCount()).toBe(2);
			for (const message of ["continue here", "and again"]) {
				await runtime.rebindRootContext(ctx);
				await runtime.followupTask(rootPath, ctx, worker, message);
				const resumed = runtime.nodes.get(worker)!;
				await resumed.turn?.finished;
				expect(resumed.session!.sessionId).toBe(id);
				expect(resumed.session!.getActiveToolNames()).not.toContain("bash");
				const history = resumed.session!.messages.map(getMessageText).join("\n");
				expect(history).toContain("initial worker");
				expect(history.match(/note for later/g)).toHaveLength(1);
				expect(history.indexOf("note for later")).toBeLessThan(history.indexOf("continue here"));
			}
		},
	);
	it("preserves in-memory transcripts and unconsumed root reports across a real reload", async () => {
		await setup();
		h.setResponses([fauxAssistantMessage("completed before reload")]);
		const node = await spawn();
		await node.turn?.finished;
		await root.reload();
		const restored = runtime.nodes.get(worker)!;
		expect(restored.session).toBeUndefined();
		expect(runtime.history(restored).map(getMessageText)).toContain("completed before reload");
		expect(runtime.delivery?.mailbox.messages.map((n) => n.senderPath)).toEqual([worker]);
		expect(existsSync(join(h.tempDir, "forbidden"))).toBe(false);
	});

	it.each(["memory", "disk"] as const)(
		"reads the uncompacted pinned child history after reload (%s)",
		async (storage) => {
			await setup({ storage: storage === "disk" ? storage : undefined });
			h.setResponses([fauxAssistantMessage("first result")]);
			const node = await spawn();
			await node.turn?.finished;
			const session = node.session!;
			const manager = session.sessionManager;
			const previous = manager.getLeafId()!;
			const kept = manager.appendMessage(userMsg("kept context"));
			manager.appendCompaction("older work summarized", kept, 500);
			manager.appendMessage(assistantMsg("after compaction"));
			session.refreshContext();
			expect(session.messages.map(getMessageText)).not.toContain("first result");
			const history = runtime.history(node);
			expect(history.map(getMessageText)).toContain("first result");
			expect(history.find((message) => message.role === "compactionSummary")?.summary).toBe("older work summarized");

			// Save the child checkpoint, then append to another branch of the same child session.
			await runtime.sendMessage(rootPath, worker, "checkpoint this branch");
			manager.branch(previous);
			const sibling = manager.appendMessage(userMsg("sibling content must not appear"));
			await root.reload();
			const restored = runtime.nodes.get(worker)!;
			expect(restored.session).toBeUndefined();
			expect(runtime.history(restored)).toEqual(history);
			expect(manager.getLeafId()).toBe(sibling);
		},
	);

	it("does not launch a turn interrupted during startup and permits later reuse", async () => {
		const starting = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		await setup({
			storage: "disk",
			extension: (pi) => {
				if (inChildSessionContext())
					pi.on("session_start", async () => {
						starting.resolve();
						await ready.promise;
					});
			},
		});
		h.setResponses([fauxAssistantMessage("resumed")]);
		const pending = spawn();
		await starting.promise;
		const stop = runtime.interruptAgent(rootPath, worker);
		await expect(runtime.followupTask(rootPath, ctx, worker, "race")).rejects.toThrow("busy");
		ready.resolve();
		const node = await pending;
		expect((await stop).previous_status).toBe("pending_init");
		expect(node.status).toBe("interrupted");
		expect(h.getPendingResponseCount()).toBe(1);
		await runtime.rebindRootContext(ctx);
		await runtime.followupTask(rootPath, ctx, worker, "retry");
		const resumed = runtime.nodes.get(worker)!;
		await resumed.turn?.finished;
		expect(resumed.lastSummary).toBe("resumed");
	});

	it("pins the interrupted turn's actual leaf before reload", async () => {
		await setup({ storage: "disk" });
		const slow = gate();
		h.setResponses([slow.reply, fauxAssistantMessage("resumed")]);
		await spawn();
		await slow.started;
		const rebind = runtime.rebindRootContext(ctx);
		slow.release();
		await rebind;
		const restored = runtime.nodes.get(worker)!;
		expect(restored.status).toBe("interrupted");
		await runtime.followupTask(rootPath, ctx, worker, "continue interrupted");
		await restored.turn?.finished;
		const history = runtime.history(restored).map(getMessageText).join("\n");
		expect(history).toContain("initial worker");
		expect(history).toContain("continue interrupted");
	});
	it("does not return old notifications after the committed root message or rebind", async () => {
		await setup();
		h.setResponses([
			fauxAssistantMessage("child answer"),
			fauxAssistantMessage("root answer"),
			fauxAssistantMessage("done"),
		]);
		const node = await spawn();
		await node.turn?.finished;
		expect((await runtime.waitAgent(rootPath)).senders).toEqual([worker]);
		await root.prompt("retrieve");
		expect(root.messages.filter((m) => m.role === "custom" && m.customType === MAILBOX_MESSAGE_TYPE)).toHaveLength(1);
		await runtime.rebindRootContext(ctx);
		const abort = new AbortController();
		const waiting = runtime.waitAgent(rootPath, 10000, abort.signal);
		abort.abort();
		expect((await waiting).status).toBe("interrupted");
	});
	it("routes late grandchild results to its direct parent without waking it", async () => {
		await setup();
		const slow = gate();
		const later = gate();
		h.setResponses([slow.reply, later.reply, fauxAssistantMessage("read report")]);
		const parent = await spawn();
		await slow.started;
		const child = await spawn("nested", parent.session!.extensionRunner.createContext(), worker);
		await later.started;
		slow.release();
		await parent.turn?.finished;
		later.release();
		await child.turn?.finished;
		expect(parent.status).toBe("completed");
		expect(parent.mailbox.messages.map((m) => m.senderPath)).toEqual([child.taskName]);
		expect(runtime.delivery!.mailbox.messages.map((m) => m.senderPath)).toEqual([worker]);
		await runtime.followupTask(rootPath, ctx, worker, "read");
		await parent.turn?.finished;
		expect(parent.mailbox.messages).toHaveLength(0);
	});
	it("delivers notes and followups once while a child is running", async () => {
		await setup();
		const slow = gate();
		h.setResponses([slow.reply, fauxAssistantMessage("updated")]);
		const child = await spawn();
		await slow.started;
		const update = runtime.waitAgent(worker);
		await runtime.sendMessage(rootPath, worker, "note 1");
		expect((await update).senders).toEqual([rootPath]);
		await runtime.followupTask(rootPath, ctx, worker, "task 2");
		slow.release();
		await child.turn?.finished;
		expect(child.status).toBe("completed");
		expect(child.lastSummary).toBe("updated");
		expect(child.mailbox.messages).toHaveLength(0);
		const history = child.session!.messages.map(getMessageText).join("\n");
		expect(history.match(/note 1/g)).toHaveLength(1);
		expect(history.match(/task 2/g)).toHaveLength(1);
		expect(history.indexOf("note 1")).toBeLessThan(history.indexOf("task 2"));
	});
	it("keeps a completed report out of a new branch while a tree summary is being prepared", async () => {
		const summary = Promise.withResolvers<void>();
		const releaseSummary = Promise.withResolvers<void>();
		await setup({
			storage: "disk",
			extension: (pi) => {
				pi.on("session_before_tree", async () => {
					summary.resolve();
					await releaseSummary.promise;
					return { summary: { summary: "prior branch" } };
				});
			},
		});
		const before = root.sessionManager.getLeafId()!;
		const slow = gate();
		h.setResponses([slow.reply, fauxAssistantMessage("must not wake")]);
		const child = await spawn();
		await slow.started;
		const switching = root.navigateTree(before, { summarize: true });
		await summary.promise;
		slow.release();
		await child.turn?.finished;
		await new Promise((resolve) => setTimeout(resolve, 250));
		releaseSummary.resolve();
		await switching;
		expect(h.getPendingResponseCount()).toBe(1);
		expect(runtime.nodes.size).toBe(0);
		expect(runtime.delivery!.mailbox.messages).toHaveLength(0);
		expect(root.messages.map(getMessageText).join("\n")).not.toContain("released");
	});

	it("stops branch-bound work before moving the leaf and drops stale wakeups", async () => {
		await setup({ storage: "disk" });
		const before = root.sessionManager.getLeafId()!;
		const slow = gate();
		h.setResponses([slow.reply]);
		await spawn();
		await slow.started;
		const switching = root.navigateTree(before);
		slow.release();
		await switching;
		expect(runtime.nodes.size).toBe(0);
		expect(root.sessionManager.getLeafId()).toBe(before);
		expect(runtime.delivery!.mailbox.messages).toHaveLength(0);
	});
	it("reserves names and concurrency synchronously, then frees the interrupted slot", async () => {
		await setup();
		const gates = Array.from({ length: 4 }, () => gate());
		h.setResponses(gates.map((g) => g.reply));
		const starting = gates.map((_, index) => spawn(`a${index}`));
		await expect(spawn("a0")).rejects.toThrow("already exists");
		await expect(spawn("overflow")).rejects.toThrow("limit reached");
		const nodes = await Promise.all(starting);
		await Promise.all(gates.map((g) => g.started));
		const interrupted = runtime.interruptAgent(rootPath, "a0");
		await expect(runtime.followupTask(rootPath, ctx, "a0", "busy")).rejects.toThrow("busy");
		for (const g of gates) g.release();
		await interrupted;
		await Promise.all(nodes.map((n) => n.turn?.finished));
		expect(nodes[0].status).toBe("interrupted");
		h.appendResponses([fauxAssistantMessage("ok")]);
		const next = await spawn("next");
		await next.turn?.finished;
		expect(next.status).toBe("completed");
	});
});
