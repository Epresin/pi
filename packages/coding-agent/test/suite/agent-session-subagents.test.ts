// The CLI's single subagent tool with real parent and child loops and an offline model.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { getApiProvider, registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { compile } from "@earendil-works/pi-schema";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import type { TaskWork } from "../../src/core/tasks/runtime.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { builtInExtensions, CLI_DEFAULT_TOOL_NAMES } from "../../src/extensions/index.ts";
import { createTaskBashExtension } from "../../src/extensions/task-bash.ts";
import { createSubagentExtension, createWebRunExtension } from "../../src/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";
import { expireWait, text } from "./task-fixtures.ts";

const runName = "subagent";
const delegation = builtInExtensions.filter((entry) => typeof entry !== "function" && entry.name === runName);
let h: Harness;
let request: ToolCall[] | undefined;

async function setup(child: FauxResponseFactory, extensions: ExtensionFactory[] = [], options: HarnessOptions = {}) {
	request = undefined;
	h = await createHarness({
		models: [{ id: "original", reasoning: true }, { id: "other" }],
		settings: { retry: { enabled: false }, compaction: { enabled: false } },
		initialActiveToolNames: ["wait", "cancel", runName],
		...options,
		extensionFactories: options.resourceLoader ? undefined : [...delegation, ...extensions],
	});
	h.session.agent.sessionId = h.session.sessionId;
	h.session.setThinkingLevel("high");
	await h.session.bindExtensions({});
	const respond: FauxResponseFactory = (context, opts, state, model) => {
		if (opts?.sessionId !== h.session.sessionId) return child(context, opts, state, model);
		const calls = request;
		request = undefined;
		return calls ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage("parent reply");
	};
	h.setResponses(Array.from({ length: 60 }, () => respond));
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await h.session.beginShutdown();
	h.cleanup();
});

async function batch(...calls: ToolCall[]) {
	request = calls;
	await h.session.prompt("private parent prompt");
	return getToolResult(h, calls.at(-1)!.name);
}

function launch(prompt: string, taskId?: string | null, model?: string | null) {
	return fauxToolCall(runName, {
		prompt,
		...(model !== undefined && { model }),
		...(taskId !== undefined && { task_id: taskId }),
	});
}

async function run(prompt: string, taskId?: string | null, model?: string | null) {
	const receipt = await batch(launch(prompt, taskId, model));
	const body = getMessageText(receipt);
	const id = body.match(/^Task (task_\w+)/)?.[1];
	if (!id || receipt.isError) throw new Error(`No receipt: ${body}`);
	expect(receipt.details).toMatchObject({ taskId: id, status: "running" });
	return id;
}

function notices() {
	return h.session.messages.filter((m) => m.role === "custom" && m.customType === "task-result").map(getMessageText);
}

async function delivered(count: number) {
	await vi.waitFor(() => expect(notices()).toHaveLength(count), { interval: 5, timeout: 3000 });
	await h.session.waitForIdle();
	return notices()[count - 1];
}

function cancel(taskId: string) {
	return fauxToolCall("cancel", { task_id: taskId });
}

async function enableCodexOAuth() {
	await h.authStorage.modify("openai-codex", async () => ({
		type: "oauth",
		access: "unused",
		refresh: "unused",
		expires: Date.now() + 3_600_000,
	}));
	await h.session.modelRuntime.refresh({ providers: ["openai-codex"], allowNetwork: false });
}

function waitForAbort(signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});
}

function heldTask(cleanup: () => Promise<void>) {
	const jobs: TaskWork[] = [];
	const extension: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "hold",
			label: "Hold",
			description: "Hold until cancelled",
			parameters: Type.Object({}),
			execute(_args, { tasks }) {
				return tasks.run({ yieldMs: 0 }, (work) => {
					jobs.push(work);
					const done = waitForAbort(work.signal).then(async () => {
						await cleanup();
						throw work.signal.reason;
					});
					return { done, finish: text, progress: () => text("internal progress") };
				});
			},
		});
	};
	return { jobs, extension };
}

describe("the model-facing subagent tool", () => {
	it("enables the full CLI loadout by default with a single subagent declaration", async () => {
		const names = ["read", "write", "edit", "bash", "codemode", "web_run", "subagent", "wait", "cancel"];
		h = await createHarness({
			initialActiveToolNames: [...CLI_DEFAULT_TOOL_NAMES],
			extensionFactories: builtInExtensions.filter(
				(entry) => typeof entry !== "function" && (names.includes(entry.name) || entry.name === "web-run"),
			),
		});
		await h.session.bindExtensions({});
		expect(h.session.getActiveToolNames().sort()).toEqual(names.filter((name) => name !== "web_run").sort());
		await enableCodexOAuth();
		expect(h.session.getActiveToolNames().sort()).toEqual([...names].sort());
		expect(
			h.session
				.getAllTools()
				.map((tool) => tool.name)
				.sort(),
		).toEqual([...names].sort());
		h.setResponses([fauxAssistantMessage("ok")]);
		await h.session.prompt("show tools");
		const declarations = getCurrentTools(h.session.messages);
		expect(declarations.map((tool) => tool.name).sort()).toEqual([...names].sort());
		expect(h.session.getCallableToolNames().sort()).toEqual(["bash", "edit", "read", "web_run", "write"]);
		expect(h.session.systemPrompt).toContain("- subagent: Delegate work or follow up with a subagent");
		expect(h.session.systemPrompt).not.toMatch(/task__|subagent[_.]/);
		const tool = declarations.find((tool) => tool.name === runName);
		expect(tool?.description).toContain("Not available in codemode scripts.");
		expect(tool?.parameters).toMatchObject({ required: ["prompt"], additionalProperties: false });
		const strict = convertResponsesTools(declarations, { strict: null }).find(
			(tool) => tool.type === "function" && tool.name === runName,
		);
		if (strict?.type !== "function" || !strict.parameters) throw new Error("Missing subagent parameters");
		expect(strict.strict).toBe(true);
		expect(Object.keys(strict.parameters.properties ?? {})).toEqual(["prompt", "model", "task_id"]);
		const validator = compile(strict.parameters);
		expect(validator.errors({ prompt: "start", task_id: null, model: null })).toEqual([]);
		expect(validator.errors({ prompt: "start", task_id: null, model: "neon:high" })).toEqual([]);
		expect(validator.errors({ prompt: "continue", task_id: "task_123", model: null })).toEqual([]);
		expect(validator.errors({ prompt: "start", task_id: null, model: null, mode: "background" })).not.toEqual([]);
	});

	it("treats optional null as omitted but never turns malformed input or another tool's ID into a launch", async () => {
		const invoked = vi.fn(() => fauxAssistantMessage("report"));
		const other = heldTask(async () => {});
		await setup(invoked, [other.extension]);
		await batch(fauxToolCall("hold", {}));
		for (const call of [
			launch(""),
			launch("first", ""),
			launch("empty model", null, "   "),
			launch("wrong", other.jobs[0].taskId),
			fauxToolCall(runName, { message: "extra" }),
			fauxToolCall(runName, { prompt: "wrong", action: "run" }),
			fauxToolCall(runName, { prompt: "wrong", wait_ms: 5000 }),
		])
			expect((await batch(call)).isError).toBe(true);
		expect(other.jobs[0].signal.aborted).toBe(false);
		expect(invoked).not.toHaveBeenCalled();
		const id = await run("first", null, null);
		expect(await delivered(1)).toContain(`Task ${id} (subagent) completed`);
		expect(invoked).toHaveBeenCalledTimes(1);
	});

	it("does not delegate from a script or an uncommitted SDK call, even in Codemode-only mode", async () => {
		const invoked = vi.fn(() => fauxAssistantMessage("unexpected"));
		await setup(invoked, [createCodemodeExtension({ mode: "only" })], {
			initialActiveToolNames: [runName, "wait", "cancel", "codemode"],
		});
		const tool = h.session.agent.state.tools.find((tool) => tool.name === runName)!;
		await expect(executeToolDirect(tool, { prompt: "no receipt" })).rejects.toThrow("direct model call");
		const result = await batch(fauxToolCall("codemode", { code: 'return tools.subagent({prompt:"hidden"})' }));
		expect(result.isError).toBe(true);
		expect(getCurrentTools(h.session.messages).map((tool) => tool.name)).toEqual([
			runName,
			"wait",
			"cancel",
			"codemode",
		]);
		expect(invoked).not.toHaveBeenCalled();
	});

	it("binds the SDK factory afresh after reload without inheriting a previous conversation", async () => {
		const factories = [createSubagentExtension()];
		let extensions = await createTestExtensionsResult(factories);
		const seen: string[][] = [];
		await setup(
			({ messages }) => {
				seen.push(messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage("done");
			},
			[],
			{
				resourceLoader: {
					...createTestResourceLoader(),
					getExtensions: () => extensions,
					async reload() {
						extensions = await createTestExtensionsResult(factories);
					},
				},
			},
		);
		const id = await run("before reload");
		await delivered(1);
		// Reload resets the global API registry, including the harness's faux stream.
		const faux = getApiProvider(h.faux.api)!;
		await h.session.reload();
		registerApiProvider(faux, h.faux.api);
		try {
			expect((await batch(launch("old address", id))).isError).toBe(true);
			expect(await run("fresh")).not.toBe(id);
			await delivered(2);
			expect(seen).toEqual([["before reload"], ["fresh"]]);
		} finally {
			unregisterApiProviders(h.faux.api);
		}
	});
});

describe("model selection for a new conversation", () => {
	it("advertises configured tiers, not the user's model IDs, and refreshes after a setting changes", async () => {
		await setup(() => fauxAssistantMessage("ok"));
		const declaration = () => getCurrentTools(h.session.messages).find((tool) => tool.name === runName)?.parameters;
		await h.session.prompt("show tools");
		expect(declaration()).toMatchObject({
			properties: { model: { description: expect.stringMatching(/Defaults to balanced.*neon:high/) } },
		});
		expect(declaration()).toMatchObject({
			properties: { model: { description: expect.not.stringMatching(/fast|super/) } },
		});
		h.settingsManager.setSubagentModel("fast", { provider: "faux", model: "other", thinkingLevel: "off" });
		h.settingsManager.setSubagentModel("balanced", null);
		h.settingsManager.setSubagentModel("super", "inherit");
		await h.session.prompt("show tools again");
		expect(declaration()).toMatchObject({
			properties: { model: { description: expect.stringMatching(/fast.*super.*No default/) } },
		});
		expect(declaration()).toMatchObject({
			properties: { model: { description: expect.not.stringMatching(/balanced|faux/) } },
		});
	});

	it("resolves balanced once, including on omission, and pins each task across changes to the parent and tiers", async () => {
		const seen: string[] = [];
		await setup(
			(_ctx, opts, _state, model) => {
				seen.push(`${model.id}:${opts?.reasoning ?? "off"}`);
				return fauxAssistantMessage("answer");
			},
			[],
			{
				models: [
					{ id: "original", reasoning: true },
					{ id: "worker", reasoning: true },
				],
			},
		);
		h.settingsManager.setSubagentModel("balanced", { provider: "faux", model: "worker", thinkingLevel: "low" });
		h.settingsManager.setSubagentModel("fast", "inherit");
		const first = await run("default");
		await delivered(1);
		const second = await run("explicit", null, " BALANCED ");
		expect(second).not.toBe(first);
		await delivered(2);
		const inherited = await run("start with parent", null, "fast");
		await delivered(3);
		h.settingsManager.setSubagentModel("balanced", "inherit");
		h.settingsManager.setSubagentModel("fast", null);
		h.session.setThinkingLevel("minimal");
		await run("new default");
		await delivered(4);
		expect(await run("continue worker", first, null)).toBe(first);
		await delivered(5);
		expect(await run("continue inherited", inherited)).toBe(inherited);
		await delivered(6);
		expect(seen).toEqual([
			"worker:low",
			"worker:low",
			"original:high",
			"original:minimal",
			"worker:low",
			"original:high",
		]);
		expect(
			h.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "usage")
				.map((entry) => entry.model),
		).toEqual(["worker", "worker", "original", "original", "worker", "original"]);
	});

	it("supports a unique fragment and an explicit effort without changing the parent or per-model settings", async () => {
		const seen: string[] = [];
		await setup(
			(_ctx, opts, _state, model) => {
				seen.push(`${model.id}:${opts?.reasoning ?? "off"}`);
				return fauxAssistantMessage("answer");
			},
			[],
			{ models: [{ id: "original", reasoning: true }, { id: "demo-neon", reasoning: true }, { id: "plain" }] },
		);
		h.settingsManager.setDefaultThinkingLevel("medium");
		h.settingsManager.setModelThinkingLevel("faux", "demo-neon", "low");
		h.settingsManager.setSubagentModel("super", { provider: "faux", model: "demo-neon", thinkingLevel: "minimal" });
		for (const [index, model] of ["Neon:high", "faux/demo-neon", "original", "super", "plain:high"].entries()) {
			await run("choose a model", null, model);
			await delivered(index + 1);
		}
		expect(seen).toEqual(["demo-neon:high", "demo-neon:low", "original:medium", "demo-neon:minimal", "plain:off"]);
		expect(h.session.model?.id).toBe("original");
		expect(h.session.thinkingLevel).toBe("high");
		expect(h.settingsManager.getAllModelThinkingLevels()).toEqual({ "faux/demo-neon": "low" });
	});

	it("uses the requested provider for a shared model ID and never resumes it on a namesake", async () => {
		const invoked = vi.fn(() => fauxAssistantMessage("wrong provider"));
		await setup(invoked);
		const alternate = fauxProvider({ provider: "alternate", models: [{ id: "original", reasoning: true }] });
		alternate.setResponses([(_ctx, options) => fauxAssistantMessage(`alternate:${options?.reasoning}`)]);
		const runtime = h.session.modelRuntime;
		runtime.registerNativeProvider(alternate.provider);
		await runtime.refresh({ allowNetwork: false });
		const conflict = await batch(launch("ambiguous", null, "original:low"));
		expect(getMessageText(conflict)).toMatch(/Ambiguous.*\nalternate\/original\nfaux\/original/);
		const id = await run("specified", null, "alternate/original:low");
		expect(await delivered(1)).toContain("alternate:low");
		expect(h.sessionManager.getEntries().filter((entry) => entry.type === "usage")).toMatchObject([
			{ provider: "alternate", model: "original", note: id },
		]);
		runtime.unregisterProvider("alternate");
		expect(getMessageText(await batch(launch("again", id)))).toContain("model unavailable: alternate/original");
		expect(invoked).not.toHaveBeenCalled();
	});

	it("rejects ambiguous, missing or disabled choices before a receipt, never fuzzy-matching a preset", async () => {
		const invoked = vi.fn(() => fauxAssistantMessage("unexpected"));
		await setup(invoked, [], { models: [{ id: "original", reasoning: true }, { id: "a-flash" }, { id: "b-flash" }] });
		h.settingsManager.setSubagentModel("balanced", null);
		h.settingsManager.setSubagentModel("super", { provider: "faux", model: "a-fla", thinkingLevel: "low" });
		for (const [model, message] of [
			[undefined, /balanced.*not configured/],
			["fast", /fast.*not configured/],
			["super", /unavailable.*faux\/a-fla/],
			["flash:high", /Ambiguous.*\nfaux\/a-flash\nfaux\/b-flash/],
			["unknown", /unavailable/],
			["original:invalid", /unavailable/],
			["balanced:high", /without a suffix/],
		] as const) {
			const result = await batch(launch("test", null, model));
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toMatch(message);
		}
		expect(invoked).not.toHaveBeenCalled();
		expect(notices()).toEqual([]);
	});

	it("rejects model with task_id before either steering or continuing", async () => {
		const release = Promise.withResolvers<void>();
		const invoked = vi.fn(async () => {
			await release.promise;
			return fauxAssistantMessage("answer");
		});
		await setup(invoked);
		const id = await run("first");
		try {
			expect(getMessageText(await batch(launch("invalid", id, "other")))).toContain("Omit model with task_id");
		} finally {
			release.resolve();
		}
		await delivered(1);
		expect(getMessageText(await batch(launch("invalid", id, "balanced")))).toContain("Omit model with task_id");
		expect(invoked).toHaveBeenCalledTimes(1);
		expect(await run("valid", id)).toBe(id);
		await delivered(2);
	});
});

describe("one child conversation, disposable sessions", () => {
	it("restores only committed child history and the original model, never the old extension instance", async () => {
		const seen: string[][] = [];
		const models: string[] = [];
		const ids: string[] = [];
		const closed: string[] = [];
		const prompts: string[] = [];
		const probe: ExtensionFactory = (pi) => {
			let uses = 0;
			pi.registerTool({
				name: "probe",
				label: "Probe",
				description: "Private state",
				parameters: Type.Object({}),
				async execute(_args, ctx) {
					return text(`private tool result ${++uses} in ${ctx.cwd}`);
				},
			});
			pi.on("session_shutdown", (_event, ctx) => {
				closed.push(ctx.sessionManager.getSessionId());
			});
		};
		await setup(
			({ messages }, opts, _state, model) => {
				models.push(`${model.id}/${opts?.reasoning}`);
				ids.push(opts!.sessionId!);
				prompts.push(getCurrentSystemPrompt(messages));
				seen.push(messages.filter((m) => m.role !== "system").map(getMessageText));
				if (messages.at(-1)?.role === "user")
					return fauxAssistantMessage(fauxToolCall("probe", {}), { stopReason: "toolUse" });
				return fauxAssistantMessage([fauxThinking("private thinking"), fauxText("public report")]);
			},
			[probe],
		);
		const id = await run("first job");
		expect(await delivered(1)).toContain("public report");
		expect(closed).toEqual([ids[0]]);
		await h.session.setModel(h.getModel("other")!);
		expect(await run("second job", id)).toBe(id);
		expect(await delivered(2)).toContain("public report");
		expect(closed).toEqual([ids[0], ids[0]]);
		expect(new Set(ids).size).toBe(1);
		expect(ids[0]).not.toBe(h.session.sessionId);
		expect(models).toEqual(Array(4).fill("original/high"));
		expect(seen[0]).toEqual(["first job"]);
		expect(seen[2]).toEqual([
			"first job",
			"",
			`private tool result 1 in ${h.tempDir}`,
			"public report",
			"second job",
		]);
		expect(seen[3].at(-1)).toBe(`private tool result 1 in ${h.tempDir}`);
		expect(prompts[0]).toContain("You are a subagent");
		for (const prompt of prompts) expect(prompt).toMatch(/<model>\n[^\n]*original[^\n]*\n<\/model>/);
		expect(h.session.systemPrompt).toMatch(/<model>\n[^\n]*other[^\n]*\n<\/model>/);
		expect(h.session.messages.map(getMessageText).join("\n")).not.toMatch(/private tool result|private thinking/);
		const usage = h.sessionManager.getEntries().filter((entry) => entry.type === "usage");
		expect(usage).toHaveLength(4);
		for (const entry of usage) expect(entry).toMatchObject({ kind: "subagent", model: "original", note: id });
		expect(h.session.model?.id).toBe("other");
	});

	it("restores a compacted handoff, not its discarded prefix, without charging again for the summary", async () => {
		const inputs: string[] = [];
		let compacted = false;
		const usage = {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5 },
		};
		await setup(
			({ messages }) => {
				inputs.push(
					messages
						.filter((m) => m.role !== "system")
						.map(getMessageText)
						.join("\n"),
				);
				return fauxAssistantMessage(inputs.length === 1 ? "hidden prefix" : "public report");
			},
			[
				(pi) => {
					pi.on("turn_end", () => {
						if (compacted || pi.getActiveTools().includes(runName)) return;
						compacted = true;
						pi.appendUsage({ kind: "helper", provider: "test", model: "helper", usage });
						return {
							entries: [{ type: "compaction", summary: "child checkpoint", firstKeptEntryId: null, usage }],
							continue: true,
						};
					});
				},
			],
		);
		const id = await run("first assignment");
		expect(await delivered(1)).toContain("public report");
		await run("next assignment", id);
		await delivered(2);
		expect(inputs).toHaveLength(3);
		expect(inputs[2]).toContain("child checkpoint");
		expect(inputs[2]).toContain("public report");
		expect(inputs[2]).toContain("next assignment");
		expect(inputs[2]).not.toMatch(/first assignment|hidden prefix/);
		const entries = h.sessionManager.getEntries().filter((e) => e.type === "usage");
		expect(entries).toHaveLength(5);
		expect(entries.map((e) => e.model)).toEqual(["original", "helper", "original", "original", "original"]);
		expect(entries.filter((e) => e.usage.cost.total === 1.5)).toHaveLength(2);
		expect(notices().join("\n")).not.toMatch(/child checkpoint|hidden prefix/);
	});

	it("cannot delegate recursively, including through an extension registered late", async () => {
		let declared: string[] = [];
		let registered: string[] = [];
		const injected = vi.fn(async () => text("leaked"));
		const late: ExtensionFactory = (pi) => {
			pi.on("session_start", () => {
				const other = {
					label: "Other",
					description: "Not allowed",
					parameters: Type.Object({}),
					execute: injected,
				};
				pi.registerTool({ ...other, name: "subagent__other" });
				if (!pi.getActiveTools().includes(runName)) pi.registerTool({ ...other, name: runName });
				registered = pi.getAllTools().map((tool) => tool.name);
			});
		};
		await setup(
			({ messages }) => {
				declared = getCurrentTools(messages).map((tool) => tool.name);
				if (messages.at(-1)?.role === "user")
					return fauxAssistantMessage(launch("should never run"), { stopReason: "toolUse" });
				return fauxAssistantMessage(getMessageText(messages.at(-1)));
			},
			[late],
		);
		await run("inspect");
		expect(await delivered(1)).toContain(`Tool ${runName} not found`);
		expect(declared).toEqual(["wait", "cancel"]);
		expect(registered).toEqual(declared);
		expect(injected).not.toHaveBeenCalled();
	});

	it("rechecks the parent's loadout on resume and never promotes script-only or newly discovered tools", async () => {
		const registered: string[][] = [];
		const declared: string[][] = [];
		const tools: ExtensionFactory = (pi) => {
			const tool = {
				label: "Test",
				description: "Inspect exposure",
				parameters: Type.Object({}),
				execute: async () => text("ok"),
			};
			pi.registerTool({ ...tool, name: "direct" });
			pi.registerTool({ ...tool, name: "excluded" });
			pi.registerTool({ ...tool, name: "script_only", exposure: "codemode" });
			pi.on("session_start", () => {
				if (pi.getActiveTools().includes(runName)) return;
				pi.registerTool({ ...tool, name: "mcp__late__tool", exposure: "codemode" });
				pi.setActiveTools([...pi.getActiveTools(), "direct", "excluded", "script_only", "mcp__late__tool"]);
				registered.push(pi.getAllTools().map((tool) => tool.name));
			});
		};
		await setup(
			({ messages }) => {
				declared.push(getCurrentTools(messages).map((tool) => tool.name));
				return fauxAssistantMessage("checked");
			},
			[tools],
			{ excludedToolNames: ["excluded"] },
		);
		const id = await run("first");
		await delivered(1);
		h.session.setActiveToolsByName(h.session.getActiveToolNames().filter((name) => name !== "direct"));
		await run("second", id);
		await delivered(2);
		const controls = ["wait", "cancel"];
		expect(registered).toEqual([
			[...controls, "direct", "script_only"],
			[...controls, "script_only"],
		]);
		expect(declared).toEqual([[...controls, "direct"], controls]);
	});

	it("inherits trust and flags without rediscovery, parent event listeners or provider mutations", async () => {
		const discover = vi.fn();
		const parentEvent = vi.fn();
		const childState: unknown[] = [];
		let childApi: ExtensionAPI | undefined;
		await setup(
			() => fauxAssistantMessage("ready"),
			[
				(pi) => {
					pi.registerFlag("test-flag", { type: "string", default: "default" });
					pi.on("resources_discover", discover);
					pi.on("session_start", (_event, ctx) => {
						if (pi.getActiveTools().includes(runName)) {
							pi.events.on("private", parentEvent);
							return;
						}
						childApi = pi;
						childState.push(ctx.isProjectTrusted(), pi.getFlag("test-flag"));
						pi.events.emit("private", "child data");
						pi.unregisterProvider(ctx.model!.provider);
						ctx.modelRegistry.unregisterProvider(ctx.model!.provider);
					});
				},
			],
		);
		h.settingsManager.setProjectTrusted(false);
		h.session.extensionRunner.setFlagValue("test-flag", "selected");
		const provider = h.session.model!.provider;
		const runtime = h.session.modelRuntime;
		const unregister = vi.spyOn(runtime, "unregisterProvider");
		await run("inspect");
		expect(await delivered(1)).toContain("ready");
		expect(childState).toEqual([false, "selected"]);
		expect(discover).toHaveBeenCalledTimes(1);
		expect(parentEvent).not.toHaveBeenCalled();
		expect(unregister).not.toHaveBeenCalled();
		expect(runtime.getModel(provider, "original")).toBeDefined();
		expect(() => childApi!.getActiveTools()).toThrow(/stale/);
	});

	it("uses one ID for a new run, literal steering and a later run with the accepted instruction in history", async () => {
		const release = Promise.withResolvers<void>();
		const inputs: string[][] = [];
		await setup(async ({ messages }) => {
			inputs.push(messages.filter((m) => m.role === "user").map(getMessageText));
			if (inputs.length === 1) await release.promise;
			return fauxAssistantMessage(inputs.length === 1 ? "intermediate" : "final report");
		});
		const id = await run("assignment");
		try {
			expect((await batch(launch("   ", id))).isError).toBe(true);
			const ack = await batch(launch("/literal instruction", id));
			expect(getMessageText(ack)).toBe(`Message queued for ${id}.`);
			expect(notices()).toEqual([]);
		} finally {
			release.resolve();
		}
		expect(await delivered(1)).toContain("final report");
		expect(inputs).toEqual([["assignment"], ["assignment", "/literal instruction"]]);
		expect(await run("follow-up", id)).toBe(id);
		await delivered(2);
		expect(inputs[2]).toEqual(["assignment", "/literal instruction", "follow-up"]);
		expect(notices()).toHaveLength(2);
	});

	it.each(["cancel", "error", "length", "empty", "rejected"] as const)(
		"discards a %s attempt and continues from the prior success",
		async (mode) => {
			const entered = Promise.withResolvers<void>();
			const seen: string[][] = [];
			const reject: ExtensionFactory = (pi) => {
				pi.on("tool_result", (event) => {
					if (mode === "rejected" && event.toolName === runName && event.input.prompt === "discard") {
						return { ...text("not accepted"), isError: true };
					}
				});
			};
			await setup(
				async ({ messages }, opts) => {
					seen.push(messages.filter((m) => m.role !== "system").map(getMessageText));
					if (seen.length !== 2) return fauxAssistantMessage("ok");
					entered.resolve();
					if (mode === "cancel") await waitForAbort(opts!.signal!);
					if (mode === "error" || mode === "length")
						return fauxAssistantMessage("discarded answer", { stopReason: mode });
					return fauxAssistantMessage(mode === "empty" ? "  " : "discarded answer");
				},
				[reject],
			);
			const id = await run("original");
			await delivered(1);
			expect(await run("discard", id)).toBe(id);
			await entered.promise;
			if (mode === "cancel") {
				expect(getMessageText(await batch(cancel(id)))).toBe(`Task ${id} cancelled.`);
				expect(notices()).toHaveLength(1);
			} else {
				expect(await delivered(2)).toContain("tool error");
			}
			expect(await run("retry", id)).toBe(id);
			await delivered(mode === "cancel" ? 2 : 3);
			expect(seen[2]).toEqual(["original", "ok", "retry"]);
			expect(notices().join("\n")).not.toContain("discarded answer");
			expect(h.sessionManager.getEntries().filter((entry) => entry.type === "usage")).toHaveLength(3);
		},
	);

	it("never falls back to a new child for missing history, a different branch, or an unavailable model", async () => {
		const invoked = vi.fn(() => fauxAssistantMessage("report"));
		await setup(invoked);
		expect((await batch(launch("unknown", "task_missing"))).isError).toBe(true);
		expect((await batch(launch("   "))).isError).toBe(true);
		const before = h.sessionManager.getLeafId()!;
		const id = await run("real");
		await delivered(1);
		const after = h.sessionManager.getLeafId()!;
		await h.session.navigateTree(before);
		expect(getMessageText(await batch(launch("would fork", id)))).toContain("branch");
		await h.session.navigateTree(after);
		await h.session.setModel(h.getModel("other")!);
		const runtime = h.session.modelRuntime;
		const find = runtime.getModel.bind(runtime);
		const spy = vi
			.spyOn(runtime, "getModel")
			.mockImplementation((provider, model) => (model === "original" ? undefined : find(provider, model)));
		expect(getMessageText(await batch(launch("missing", id)))).toContain("model unavailable");
		expect(invoked).toHaveBeenCalledTimes(1);
		spy.mockRestore();
		expect(await run("retry", id)).toBe(id);
		await delivered(2);
		expect(invoked).toHaveBeenCalledTimes(2);
	});

	it("runs different children in parallel without sharing their checkpoints or cancellation signals", async () => {
		const sessions = new Map<string, string>();
		const signals = new Map<string, AbortSignal>();
		const release = Promise.withResolvers<void>();
		const inputs: string[][] = [];
		await setup(async ({ messages }, opts) => {
			const prompts = messages.filter((m) => m.role === "user").map(getMessageText);
			inputs.push(prompts);
			sessions.set(prompts[0], opts!.sessionId!);
			signals.set(prompts[0], opts!.signal!);
			if (prompts.length === 1) await Promise.race([release.promise, waitForAbort(opts!.signal!)]);
			return fauxAssistantMessage(`report ${prompts[0]}`);
		});
		let second: string;
		try {
			await batch(launch("left"), launch("right"));
			const ids = h.session.messages
				.filter((m) => m.role === "toolResult" && m.toolName === runName)
				.map((m) => getMessageText(m).match(/^Task (task_\w+)/)![1]);
			second = ids[1];
			expect(new Set(ids).size).toBe(2);
			await vi.waitFor(() => expect(sessions.size).toBe(2));
			expect(sessions.get("left")).not.toBe(sessions.get("right"));
			expect((await batch(cancel(ids[0]))).isError).toBe(false);
			expect(signals.get("left")?.aborted).toBe(true);
			expect(signals.get("right")?.aborted).toBe(false);
			expect((await batch(launch("no checkpoint", ids[0]))).isError).toBe(true);
		} finally {
			release.resolve();
		}
		expect(await delivered(1)).toContain("report right");
		expect(await run("continue", second)).toBe(second);
		await delivered(2);
		expect(inputs.at(-1)).toEqual(["right", "continue"]);
	});
});

describe("subagent admission and settlement", () => {
	it.each(["parallel", "sequential"] as const)("admits only one prompt per ID in a %s batch", async (mode) => {
		const release = Promise.withResolvers<void>();
		const inputs: string[][] = [];
		await setup(async ({ messages }, opts) => {
			inputs.push(messages.filter((m) => m.role === "user").map(getMessageText));
			if (inputs.length === 2) await Promise.race([release.promise, waitForAbort(opts!.signal!)]);
			return fauxAssistantMessage("answer");
		});
		h.session.agent.toolExecution = mode;
		const id = await run("start");
		await delivered(1);
		try {
			expect((await batch(launch("resume", id), launch("duplicate", id))).isError).toBe(true);
			expect((await batch(launch("steer", id), launch("another", id))).isError).toBe(true);
			const replies = h.session.messages.filter((m) => m.role === "toolResult" && m.toolName === runName);
			expect(replies).toHaveLength(5);
			expect(getMessageText(replies[1])).toContain(`Task ${id} (subagent) running`);
			expect(getMessageText(replies[3])).toBe(`Message queued for ${id}.`);
		} finally {
			release.resolve();
		}
		await delivered(2);
		expect(inputs).toEqual([["start"], ["start", "resume"], ["start", "resume", "steer"]]);
	});

	it("rejects a prompt racing a result that has not entered the parent transcript", async () => {
		const release = Promise.withResolvers<void>();
		const processing = Promise.withResolvers<void>();
		const inputs: string[][] = [];
		await setup(
			({ messages }) => {
				inputs.push(messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage(`answer ${inputs.length}`);
			},
			[
				(pi) => {
					pi.on("tool_result", async (event) => {
						if (event.toolName !== runName || event.input.prompt !== "second") return;
						processing.resolve();
						await release.promise;
					});
				},
			],
		);
		const id = await run("first");
		await delivered(1);
		try {
			await run("second", id);
			await processing.promise;
			const reply = await batch(launch("too soon", id));
			expect(reply.isError).toBe(true);
			expect(getMessageText(reply)).toContain("Message not sent");
			expect(notices()).toHaveLength(1);
		} finally {
			release.resolve();
		}
		expect(await delivered(2)).toContain("answer 2");
		expect(await run("third", id)).toBe(id);
		expect(await delivered(3)).toContain("answer 3");
		expect(inputs[2]).toEqual(["first", "second", "third"]);
	});

	it("does not restart for instructions written while the result is queued behind the parent request", async () => {
		const release = Promise.withResolvers<void>();
		const invoked = vi.fn(async () => {
			await release.promise;
			return fauxAssistantMessage("ready");
		});
		await setup(invoked);
		const id = await run("start");
		h.setResponses([
			async () => {
				release.resolve();
				await setImmediate();
				return fauxAssistantMessage(launch("too soon", id), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("received"),
		]);
		await h.session.prompt("during the first run");
		const reply = getToolResult(h, runName);
		expect(reply.isError).toBe(true);
		expect(getMessageText(reply)).toContain("Message not sent");
		expect(await delivered(1)).toContain("ready");
		expect(invoked).toHaveBeenCalledTimes(1);
	});

	it("does not append to an invisible live run or fork the last checkpoint while it is running", async () => {
		const release = Promise.withResolvers<void>();
		const inputs: string[][] = [];
		await setup(async ({ messages }, opts) => {
			inputs.push(messages.filter((m) => m.role === "user").map(getMessageText));
			if (inputs.length === 2) await Promise.race([release.promise, waitForAbort(opts!.signal!)]);
			return fauxAssistantMessage("response");
		});
		const id = await run("base");
		await delivered(1);
		const base = h.sessionManager.getLeafId()!;
		try {
			await run("active", id);
			const active = h.sessionManager.getLeafId()!;
			await h.session.navigateTree(base);
			expect((await batch(launch("different branch", id))).isError).toBe(true);
			await h.session.navigateTree(active);
			expect(getMessageText(await batch(launch("visible", id)))).toBe(`Message queued for ${id}.`);
		} finally {
			release.resolve();
		}
		await delivered(2);
		expect(inputs).toEqual([["base"], ["base", "active"], ["base", "active", "visible"]]);
	});

	it("never restarts from a prior checkpoint if the live session refuses input during teardown", async () => {
		const closing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const invoked = vi.fn(() => fauxAssistantMessage("answer"));
		await setup(invoked, [
			(pi) => {
				pi.on("session_shutdown", async () => {
					if (invoked.mock.calls.length !== 2) return;
					closing.resolve();
					await release.promise;
				});
			},
		]);
		const id = await run("save");
		await delivered(1);
		try {
			await run("complete", id);
			await closing.promise;
			const denied = await batch(launch("late", id));
			expect(denied.isError).toBe(true);
			expect(getMessageText(denied)).toContain("no longer accepting");
		} finally {
			release.resolve();
		}
		await delivered(2);
		expect(invoked).toHaveBeenCalledTimes(2);
	});

	it("does not let startup hooks run a model request before the assignment", async () => {
		const seen: string[][] = [];
		const errors: string[] = [];
		await setup(
			({ messages }) => {
				seen.push(messages.filter((m) => m.role !== "system").map(getMessageText));
				return fauxAssistantMessage("answered");
			},
			[
				(pi) => {
					pi.on("session_start", () => {
						if (pi.getActiveTools().includes(runName)) return;
						pi.sendUserMessage("unrelated prompt");
						pi.sendMessage(
							{ customType: "context", content: "startup note", display: false },
							{ triggerTurn: true },
						);
					});
				},
			],
		);
		h.session.extensionRunner.onError(({ event }) => errors.push(event));
		await run("real assignment");
		expect(await delivered(1)).toContain("answered");
		expect(seen).toEqual([["real assignment", "startup note"]]);
		expect(errors).toEqual(["send_user_message"]);
	});

	it("invalidates partial extension instances after a failed launch and preserves the checkpoint", async () => {
		const instances: ExtensionAPI[] = [];
		const calls = vi.fn(() => fauxAssistantMessage("answer"));
		await setup(calls, [
			(pi) => {
				instances.push(pi);
			},
			() => {
				if (instances.length === 3) throw new Error("private extension failure");
			},
		]);
		const id = await run("start");
		await delivered(1);
		const failed = await batch(launch("broken", id));
		expect(failed.isError).toBe(true);
		expect(getMessageText(failed)).not.toMatch(/private extension failure|running\./);
		expect(() => instances[2].getActiveTools()).toThrow(/stale/);
		expect(instances[0].getActiveTools()).toContain(runName);
		expect(await run("retry", id)).toBe(id);
		await delivered(2);
		expect(calls).toHaveBeenCalledTimes(2);
	});

	it("does not wake a settled child for a late task result or a follow-up from an extension", async () => {
		const gate = Promise.withResolvers<string>();
		const reports: string[] = [];
		let calls = 0;
		await setup(() => {
			if (++calls === 1) return fauxAssistantMessage(fauxToolCall("late", {}), { stopReason: "toolUse" });
			return fauxAssistantMessage(calls === 2 ? "final answer" : "unexpected wake");
		}, [
			(pi) => {
				pi.registerTool({
					name: "late",
					label: "Late",
					description: "Complete when the child settles",
					parameters: Type.Object({}),
					execute: (_args, { tasks }) => tasks.run({ yieldMs: 0 }, () => ({ done: gate.promise, finish: text })),
				});
				pi.on("agent_settled", async () => {
					if (pi.getActiveTools().includes(runName) || calls !== 2) return;
					gate.resolve("late report");
					pi.sendUserMessage("try to resume");
					await setImmediate();
				});
			},
		]);
		h.session.extensionRunner.onError(({ event }) => reports.push(event));
		await run("start");
		expect(await delivered(1)).toContain("final answer");
		expect(reports).toEqual(["send_user_message"]);
		expect(calls).toBe(2);
	});

	it("cancels during input preflight without a receipt, orphaned child or provider request", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const invoked = vi.fn(() => fauxAssistantMessage("must not run"));
		const closed = vi.fn();
		await setup(invoked, [
			(pi) => {
				pi.on("input", async (event) => {
					if (event.text === "delayed") {
						entered.resolve();
						await release.promise;
					}
				});
				pi.on("session_shutdown", closed);
			},
		]);
		const starting = batch(launch("delayed"));
		await entered.promise;
		const abort = h.session.abort();
		release.resolve();
		await abort;
		const reply = await starting;
		expect(reply.isError).toBe(true);
		expect(getMessageText(reply)).not.toContain("running.");
		expect(closed).toHaveBeenCalledTimes(1);
		expect(invoked).not.toHaveBeenCalled();
		expect(notices()).toEqual([]);
	});

	it("does not mistake an input intercepted by an extension for an answer from the previous session", async () => {
		const invoked = vi.fn(() => fauxAssistantMessage("report"));
		await setup(invoked, [
			(pi) => {
				pi.on("input", (event) => (event.text === "handled" ? { action: "handled" } : undefined));
			},
		]);
		const id = await run("base");
		await delivered(1);
		expect((await batch(launch("handled", id))).isError).toBe(true);
		expect(notices()).toHaveLength(1);
		expect(await run("continue", id)).toBe(id);
		await delivered(2);
		expect(invoked).toHaveBeenCalledTimes(2);
	});

	it.each(["agent_before_settle", "agent_settled"] as const)(
		"never silently accepts and drops a message at %s",
		async (phase) => {
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let round = 0;
			await setup(
				({ messages }) => {
					if (!round++) return fauxAssistantMessage("first answer");
					return fauxAssistantMessage(`heard ${getMessageText(messages.at(-1))}`);
				},
				[
					(pi) => {
						const wait = async () => {
							if (pi.getActiveTools().includes(runName)) return;
							reached.resolve();
							await release.promise;
						};
						if (phase === "agent_before_settle") pi.on("agent_before_settle", wait);
						else pi.on("agent_settled", wait);
					},
				],
			);
			try {
				const id = await run("initial");
				await reached.promise;
				const ack = await batch(launch("late instruction", id));
				expect(ack.isError).toBe(phase === "agent_settled");
			} finally {
				release.resolve();
			}
			expect(await delivered(1)).toContain(phase === "agent_settled" ? "first answer" : "heard late instruction");
			expect(round).toBe(phase === "agent_settled" ? 1 : 2);
		},
	);
});

describe("two independent task registries", () => {
	it("keeps the previous receipt in history without reattaching its task or stale notifications", async () => {
		const pending = heldTask(async () => {});
		const seen: string[] = [];
		let round = 0;
		await setup(
			({ messages }) => {
				switch (++round) {
					case 1:
						return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
					case 2:
						return fauxAssistantMessage("first answer");
					case 3:
						seen.push(...messages.map(getMessageText));
						return fauxAssistantMessage(cancel(pending.jobs[0].taskId), { stopReason: "toolUse" });
					case 4:
						seen.push(getMessageText(messages.at(-1)));
						return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
					default:
						seen.push(getMessageText(messages.at(-1)));
						return fauxAssistantMessage("second answer");
				}
			},
			[pending.extension],
		);
		const id = await run("launch");
		await delivered(1);
		expect(pending.jobs[0].signal.aborted).toBe(true);
		await run("check old ID", id);
		expect(await delivered(2)).toContain("second answer");
		expect(seen).toContainEqual(expect.stringContaining(`${pending.jobs[0].taskId} (hold) running`));
		expect(seen).not.toContainEqual(expect.stringContaining("(hold) cancelled"));
		expect(seen.slice(-2)).toEqual([`Unknown task: ${pending.jobs[0].taskId}`, "No background tasks to wait for."]);
		expect(pending.jobs).toHaveLength(1);
	});

	it("delivers a task finishing during the child's wait once to the child, not to the parent", async () => {
		const gate = Promise.withResolvers<string>();
		const waiting = Promise.withResolvers<void>();
		let round = 0;
		let input: string[] = [];
		await setup(
			({ messages }) => {
				if (++round === 1) return fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" });
				if (round === 2) return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
				input = messages.map(getMessageText);
				return fauxAssistantMessage("checked result");
			},
			[
				(pi) => {
					pi.registerTool({
						name: "work",
						label: "Work",
						description: "Complete during wait",
						parameters: Type.Object({}),
						execute: (_args, { tasks }) =>
							tasks.run({ yieldMs: 0 }, () => ({ done: gate.promise, finish: text })),
					});
					pi.on("tool_call", ({ toolName }) => {
						if (toolName === "wait") waiting.resolve();
					});
				},
			],
		);
		try {
			await run("read internal result");
			await waiting.promise;
			await setImmediate();
		} finally {
			gate.resolve("private output");
		}
		expect(await delivered(1)).toContain("checked result");
		expect(round).toBe(3);
		expect(input).toContain("Notification available.");
		expect(input.filter((line) => line.includes("private output"))).toHaveLength(1);
		expect(h.session.messages.map(getMessageText).join("\n")).not.toContain("private output");
	});

	it("steers the child's wait without granting either side access to the other's tasks", async () => {
		const pending = heldTask(async () => {});
		const waiting = Promise.withResolvers<void>();
		let round = 0;
		let crossCancel = "";
		let last: string[] = [];
		await setup(
			({ messages }) => {
				switch (++round) {
					case 1:
						return fauxAssistantMessage(cancel(pending.jobs[0].taskId), { stopReason: "toolUse" });
					case 2:
						crossCancel = getMessageText(messages.at(-1));
						return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
					case 3:
						return fauxAssistantMessage(fauxToolCall("wait", {}), {
							stopReason: "toolUse",
						});
					default:
						last = messages.slice(-2).map(getMessageText);
						return fauxAssistantMessage("done");
				}
			},
			[
				pending.extension,
				(pi) => {
					pi.on("tool_call", (event) => {
						if (event.toolName === "wait") waiting.resolve();
					});
				},
			],
		);
		await batch(fauxToolCall("hold", {}));
		const id = await run("check isolation");
		await waiting.promise;
		await setImmediate();
		const [outer, inner] = pending.jobs;
		expect(crossCancel).toContain("Unknown task");
		expect((await batch(cancel(inner.taskId))).isError).toBe(true);
		expect(inner.signal.aborted).toBe(false);
		const progress = await expireWait(() => batch(fauxToolCall("wait", {})));
		const body = getMessageText(progress);
		expect(body).toContain("2 running");
		expect(body).toContain(outer.taskId);
		expect(body).toContain(id);
		expect(body).toContain("Tool calls: 3; current: wait");
		expect(body).not.toContain(inner.taskId);
		expect(body).not.toContain("subagent.send");
		expect((await batch(launch("finish now", id))).isError).toBe(false);
		expect(await delivered(1)).toContain("done");
		expect(last).toEqual(["Wait interrupted by a message.", "finish now"]);
		expect(inner.signal.aborted).toBe(true);
		expect(outer.signal.aborted).toBe(false);
		expect(notices()[0]).not.toMatch(/internal progress|wait/);
	});

	it.each(["finish", "cancel", "shutdown"])("joins the child's unfinished work before %s returns", async (mode) => {
		const stopping = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const active = Promise.withResolvers<void>();
		const order: string[] = [];
		const pending = heldTask(async () => {
			stopping.resolve();
			await release.promise;
			order.push("cleaned");
		});
		let round = 0;
		await setup(
			async (_ctx, opts) => {
				if (!round++) return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
				active.resolve();
				if (mode !== "finish") await waitForAbort(opts!.signal!);
				return fauxAssistantMessage("public answer");
			},
			[
				pending.extension,
				(pi) => {
					pi.on("session_shutdown", () => {
						order.push("closed");
					});
				},
			],
		);
		const id = await run("launch");
		await active.promise;
		const closing =
			mode === "cancel" ? batch(cancel(id)) : mode === "shutdown" ? h.session.beginShutdown() : undefined;
		try {
			await stopping.promise;
			await setImmediate();
			expect(order).toEqual([]);
			expect(notices()).toEqual([]);
			expect(h.eventsOfType("tool_execution_end").some((e) => e.toolName === "cancel")).toBe(false);
		} finally {
			release.resolve();
		}
		const reply = await closing;
		if (mode === "finish") expect(await delivered(1)).toContain("public answer");
		else expect(notices()).toEqual([]);
		if (mode === "cancel") expect(getMessageText(reply)).toBe(`Task ${id} cancelled.`);
		expect(order).toEqual(["cleaned", "closed"]);
		expect(pending.jobs[0].signal.aborted).toBe(true);
	});

	it.each(["finish", "cancel"])("does not report success or allow reuse after cleanup fails on %s", async (mode) => {
		const pending = heldTask(async () => {
			throw new Error("private cleanup failure");
		});
		const entered = Promise.withResolvers<void>();
		let round = 0;
		await setup(
			async (_ctx, opts) => {
				if (++round === 1) return fauxAssistantMessage("checkpoint");
				if (round === 2) return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
				entered.resolve();
				if (mode === "cancel") await waitForAbort(opts!.signal!);
				return fauxAssistantMessage("not safe to publish");
			},
			[pending.extension],
		);
		const id = await run("first");
		await delivered(1);
		await run("fail", id);
		if (mode === "cancel") {
			await entered.promise;
			const reply = await batch(cancel(id));
			expect(reply.isError).toBe(true);
			expect(getMessageText(reply)).toContain("Cleanup could not be confirmed");
		}
		const report = await delivered(2);
		expect(report).toContain("cleanup could not be confirmed");
		expect(report).not.toMatch(/private cleanup|not safe/);
		expect(getMessageText(await batch(launch("again", id)))).toContain("unconfirmed");
		expect(round).toBe(3);
	});
});

describe("real child tools", () => {
	it("resolves late script calls only against tools inherited at child launch", async () => {
		const denied = vi.fn(async () => text("unexpected"));
		const late: ExtensionFactory = (pi) => {
			const namespace = { name: "mcp__lab" };
			const ready = Promise.withResolvers<void>();
			const shared = {
				name: "mcp__lab__shared",
				label: "Lab",
				namespace,
				exposure: "codemode" as const,
				description: "Available in both sessions.",
				parameters: Type.Object({}),
				execute: async () => text("inherited"),
			};
			pi.on("session_start", () => {
				if (pi.getActiveTools().includes(runName)) pi.registerTool(shared);
				else pi.registerPendingNamespace(namespace, ready.promise);
			});
			pi.registerTool({
				name: "connect",
				label: "Connect",
				description: "Finish the child's connection.",
				parameters: Type.Object({}),
				exposure: "codemode",
				execute: async () => {
					pi.registerTool(shared);
					pi.registerTool({ ...shared, name: "mcp__lab__extra", execute: denied });
					ready.resolve();
					return text("ready");
				},
			});
		};
		const code = `
			const shared = tools.mcp.lab.shared({});
			const extra = tools.mcp.lab.extra({}).catch(error => error.message);
			await tools.connect({});
			return [await shared, await extra, await api()];
		`;
		let output = "";
		await setup(
			({ messages }) => {
				if (messages.at(-1)?.role === "user")
					return fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" });
				output = getMessageText(messages.at(-1));
				return fauxAssistantMessage("checked");
			},
			[createCodemodeExtension(), late],
			{ initialActiveToolNames: [runName, "codemode"] },
		);
		await run("inspect delayed tools");
		expect(await delivered(1)).toContain("checked");
		expect(output).toContain('"inherited"');
		expect(output).toContain("has no such tool");
		expect(output).toContain("tools.mcp__lab.shared");
		expect(output).not.toContain("tools.mcp__lab.extra");
		expect(denied).not.toHaveBeenCalled();
	});

	it("only inherits web_run while the parent has Codex OAuth, including on child resume", async () => {
		const declared: string[][] = [];
		const scripts: string[] = [];
		await setup(
			({ messages }) => {
				if (messages.at(-1)?.role === "user") {
					declared.push(getCurrentTools(messages).map((tool) => tool.name));
					return fauxAssistantMessage(fauxToolCall("codemode", { code: "return Object.keys(tools)" }), {
						stopReason: "toolUse",
					});
				}
				scripts.push(getMessageText(messages.at(-1)));
				return fauxAssistantMessage("checked");
			},
			[createWebRunExtension(), createCodemodeExtension()],
			{ allowedToolNames: ["subagent", "codemode", "web_run"] },
		);
		const id = await run("before login");
		await delivered(1);
		await enableCodexOAuth();
		await run("after login", id);
		await delivered(2);
		await h.session.modelRuntime.logout("openai-codex");
		await run("after logout", id);
		await delivered(3);
		expect(declared.map((names) => names.includes("web_run"))).toEqual([false, true, false]);
		expect(scripts.map((text) => text.includes("web_run"))).toEqual([false, true, false]);
	});

	it("isolates Codemode store, restores it with the child history and excludes delegation from script discovery", async () => {
		const outputs: string[] = [];
		const commands = [
			'const v = load("key") ?? "unset"; store("key", "child-only"); return [v, Object.keys(tools)];',
			'return load("key")',
		];
		await setup(
			({ messages }) => {
				if (messages.at(-1)?.role === "user")
					return fauxAssistantMessage(fauxToolCall("codemode", { code: commands.shift()! }), {
						stopReason: "toolUse",
					});
				outputs.push(getMessageText(messages.at(-1)));
				return fauxAssistantMessage("checked");
			},
			[createCodemodeExtension(), createTaskBashExtension()],
			{ allowedToolNames: ["wait", "cancel", "subagent", "bash", "codemode"] },
		);
		await batch(fauxToolCall("codemode", { code: 'store("key", "parent-only")' }));
		const id = await run("first");
		await delivered(1);
		await run("second", id);
		await delivered(2);
		expect(outputs[0]).toContain("unset");
		expect(outputs[0]).toContain("bash");
		expect(outputs[0]).not.toMatch(/subagent|parent-only/);
		expect(outputs[1]).toContain("child-only");
		expect(getMessageText(await batch(fauxToolCall("codemode", { code: 'return load("key")' })))).toContain(
			"parent-only",
		);
	});

	it.each(["finish", "cancel"])("reaps a real background Bash process on child %s", async (mode) => {
		const output = Promise.withResolvers<void>();
		const detached = Promise.withResolvers<string>();
		let round = 0;
		await setup(
			async ({ messages }, opts) => {
				if (!round++)
					return fauxAssistantMessage(
						fauxToolCall("bash", { command: "echo $$ > child-pid; echo child-ready; exec sleep 90" }),
						{ stopReason: "toolUse" },
					);
				detached.resolve(getMessageText(messages.at(-1)));
				if (mode === "cancel") await waitForAbort(opts!.signal!);
				return fauxAssistantMessage("finished");
			},
			[
				createTaskBashExtension(),
				(pi) => {
					pi.on("tool_execution_update", (event) => {
						if (event.toolName === "bash" && getMessageText(event.partialResult).includes("child-ready"))
							output.resolve();
					});
				},
			],
			{ allowedToolNames: ["wait", "cancel", "subagent", "bash"] },
		);
		const path = join(h.tempDir, "child-pid");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let id: string;
		try {
			id = await run("start shell");
			await output.promise;
			await setImmediate();
			expect(existsSync(path)).toBe(true);
			await vi.advanceTimersByTimeAsync(30_000);
		} finally {
			vi.useRealTimers();
		}
		expect(await detached.promise).toContain("(bash) running");
		if (mode === "finish") expect(await delivered(1)).toContain("finished");
		else expect(getMessageText(await batch(cancel(id)))).toBe(`Task ${id} cancelled.`);
		if (process.platform !== "win32")
			expect(() => process.kill(Number(readFileSync(path, "utf8")), 0)).toThrow(/ESRCH/);
		expect(h.session.messages.map(getMessageText).join("\n")).not.toContain("child-ready");
	});
});
