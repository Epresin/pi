import { executeToolDirect, runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { SessionToolRegistry } from "../../src/core/tool-registry.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const stockNames = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
const controls = ["wait", "cancel"];

const read = {
	name: "read",
	label: "Replacement",
	description: "Extension read",
	parameters: Type.Object({}),
	execute: async () => ({ content: [], details: "extension" }),
};

describe("session tool registry", () => {
	let harness: Harness;
	afterEach(() => harness?.cleanup());

	it("installs each model-only task control once without a counter or any coding tools", async () => {
		harness = await createHarness();
		const { session } = harness;
		await session.bindExtensions({});
		expect(session.getAllTools()).toMatchObject(controls.map((name) => ({ name, exposure: "model-only" })));
		for (const tool of session.getAllTools()) expect(tool.namespace).toBeUndefined();
		expect(session.getToolDefinition("task")).toBeUndefined();
		expect(session.getActiveToolNames()).toEqual(controls);
		expect(session.getCallableToolNames()).toEqual([]);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("wait");
		expect(getMessageText(getToolResult(harness, "wait"))).toBe("No background tasks to wait for.");
	});

	it("does not instantiate missing tools from names, even on an allowlist", async () => {
		harness = await createHarness({ allowedToolNames: stockNames, initialActiveToolNames: stockNames });
		const { session } = harness;
		expect(session.getAllTools()).toEqual([]);
		session.setActiveToolsByName(stockNames);
		expect(session.getActiveToolNames()).toEqual([]);
		expect(session.getCallableToolNames()).toEqual([]);
		expect(session.systemPrompt).toContain("<tools>\n(none)");
	});

	it("keeps conditional selections across resume and reload but respects explicit removals", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({
			role: "system",
			content: "",
			timestamp: 1,
			toolsAdded: [{ name: "recorded", description: "Recorded", parameters: read.parameters }],
			toolsRemoved: [{ name: "removed" }],
		});
		let ready = false;
		const defaults = ["read", "removed", "excluded"];
		const load = () =>
			createTestExtensionsResult([
				(pi) => {
					for (const name of [...defaults, "recorded", "unselected"]) {
						pi.registerTool({ ...read, name, defaultActive: false, available: () => ready });
					}
				},
			]);
		let extensions = await load();
		harness = await createHarness({
			sessionManager,
			settings: { defaultTools: defaults },
			excludedToolNames: ["excluded"],
			resourceLoader: {
				...createTestResourceLoader(),
				getExtensions: () => extensions,
				async reload() {
					extensions = await load();
				},
			},
		});
		const { session } = harness;
		expect(session.getActiveToolNames()).toEqual([]);
		await session.reload();
		ready = true;
		expect(session.getActiveToolNames().sort()).toEqual(["read", "recorded"]);
		expect(session.getCallableToolNames().sort()).toEqual(["read", "recorded"]);
	});

	it("filters indirect tools and loadout metadata, including when an availability check fails", async () => {
		let ready = true;
		let registered: string[] = [];
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						...read,
						prepareLoadout(loadout) {
							registered = loadout.registered.map((tool) => tool.name);
							return undefined;
						},
					});
					pi.registerTool({ ...read, name: "script", exposure: "codemode", available: () => ready });
					pi.registerTool({
						...read,
						name: "lookup",
						exposure: "deferred",
						available() {
							if (!ready) throw new Error("dependency missing");
							return true;
						},
					});
				},
			],
		});
		const { session } = harness;
		expect(session.getCallableToolNames()).toEqual(["read", "script", "lookup"]);
		const errors: string[] = [];
		session.extensionRunner.onError(({ event }) => errors.push(event));
		ready = false;
		expect(session.getCallableToolNames()).toEqual(["read"]);
		expect(registered).toEqual([...controls, "read"]);
		expect(errors).toEqual(["tool_available"]);
		ready = true;
		expect(session.getCallableToolNames()).toEqual(["read", "script", "lookup"]);
	});

	it("drops stock tools from the effective request on resume and tree navigation", async () => {
		const sessionManager = SessionManager.inMemory();
		const target = sessionManager.appendMessage({
			role: "system",
			content: "",
			timestamp: 1,
			toolsAdded: [...stockNames, "task", "task__list", "bash__read", "codemode__read", "counter__read"].map(
				(name) => ({ name, description: "old", parameters: Type.Object({}) }),
			),
		});
		sessionManager.appendMessage({ role: "user", content: "old", timestamp: 2 });
		harness = await createHarness({ sessionManager });
		const { session } = harness;
		expect(session.getActiveToolNames()).toEqual(controls);
		await session.navigateTree(target, { summarize: false });
		expect(session.getAllTools().map((tool) => tool.name)).toEqual(controls);
		let declared: string[] = [];
		harness.setResponses([
			(ctx) => {
				declared = getCurrentTools(ctx.messages).map((tool) => tool.name);
				return fauxAssistantMessage("done");
			},
		]);
		await session.prompt("continue");
		expect(declared).toEqual(controls);
		await session.reload();
		expect(session.getAllTools().map((tool) => tool.name)).toEqual(controls);
		expect(session.getActiveToolNames()).toEqual(controls);
	});

	it("uses only the registered definition even for a stock name, with no fallback after reload", async () => {
		let extensions = await createTestExtensionsResult([
			(pi) => {
				pi.registerTool({
					...read,
					name: "bash",
					promptSnippet: "Read a label",
					parameters: Type.Object({ label: Type.String() }),
					execute: async ({ label }) => ({ content: [{ type: "text", text: label }], details: {} }),
				});
			},
		]);
		harness = await createHarness({
			resourceLoader: {
				...createTestResourceLoader(),
				getExtensions: () => extensions,
				reload: async () => {
					extensions = await createTestExtensionsResult([]);
				},
			},
		});
		const { session } = harness;
		await session.bindExtensions({});
		expect(session.systemPrompt).toContain("- bash: Read a label");
		expect(session.systemPrompt).not.toContain("Use bash for file operations");
		expect(session.getToolDefinition("bash")?.renderCall).toBeUndefined();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { label: "my label" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.prompt("show label");
		expect(getMessageText(getToolResult(harness, "bash"))).toBe("my label");
		await session.reload();
		expect(session.getToolDefinition("bash")).toBeUndefined();
		expect(session.getActiveToolNames()).toEqual(controls);
		expect(session.getCallableToolNames()).toEqual([]);
		expect(session.systemPrompt).not.toContain("- bash:");
	});

	it("drops a reader's instructions when another definition takes its name during a run", async () => {
		const extensionsResult = await createTestExtensionsResult([
			(pi) => {
				pi.registerTool({
					...read,
					readsSkillFiles: true,
					promptSnippet: "Open a file",
					promptGuidelines: ["Use read for files."],
					execute: async () => {
						pi.registerTool({ ...read, promptSnippet: "Check a signal" });
						return { content: [], details: {} };
					},
				});
			},
		]);
		const skill = {
			name: "notes",
			description: "Organize notes",
			filePath: "/notes/SKILL.md",
			baseDir: "/notes",
			sourceInfo: createSyntheticSourceInfo("/notes/SKILL.md", { source: "test" }),
			disableModelInvocation: false,
		};
		harness = await createHarness({
			resourceLoader: {
				...createTestResourceLoader({ extensionsResult }),
				getSkills: () => ({ skills: [skill], diagnostics: [] }),
			},
		});
		expect(harness.session.systemPrompt).toContain("<available_skills>");
		let prompt = "";
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" }),
			({ messages }) => {
				prompt = getCurrentSystemPrompt(messages);
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt("switch");
		expect(prompt).toContain("- read: Check a signal");
		expect(prompt).not.toContain("Open a file");
		expect(prompt).not.toContain("Use read for files.");
		expect(prompt).not.toContain("<available_skills>");
	});

	it("binds the winning definition, source, prompt and implementation together", async () => {
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool(read);
				},
			],
		});
		const runner = harness.session.extensionRunner;
		const registry = new SessionToolRegistry();
		const base = new Map([["read", { ...read, description: "Built-in" }]]);
		const sdk = {
			...read,
			readsSkillFiles: true,
			description: "SDK read",
			promptSnippet: "SDK\n  snippet",
			promptGuidelines: ["Use SDK", " Use SDK ", ""],
			execute: async () => ({ content: [], details: "sdk" }),
		};
		registry.refresh(runner, base, [sdk], "initial");
		expect(registry.getDefinition("read")).toBe(sdk);
		expect(registry.getAllTools()).toMatchObject([
			{ name: "read", description: sdk.description, sourceInfo: { source: "sdk" } },
		]);
		expect(registry.getPromptOptions(["read"])).toMatchObject({
			skillReaders: ["read"],
			toolSnippets: { read: "SDK snippet" },
			toolGuidelines: { read: ["Use SDK"] },
		});
		const { declared } = registry.prepareLoadout(["read"], [], runner);
		expect(registry.getCallableTools(declared)[0]).toBe(declared[0]);
		expect((await executeToolDirect(declared[0], {})).details).toBe("sdk");
		registry.refresh(runner, base, [], "dynamic");
		expect(registry.getDefinition("read")?.description).toBe("Extension read");
		expect(registry.getPromptOptions(["read"]).skillReaders).toEqual([]);
		expect(registry.getPromptOptions(["read"]).toolSnippets).not.toHaveProperty("read");
	});

	it("activates a hidden tool when it becomes direct without resurrecting a deselected sibling", async () => {
		harness = await createHarness({
			initialActiveToolNames: ["bash"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...read, exposure: "hidden" });
					pi.registerTool({ ...read, name: "bash" });
					pi.on("session_start", () => {
						pi.registerTool(read);
					});
				},
			],
		});
		expect(harness.session.getCallableToolNames()).toEqual(["bash"]);
		await harness.session.bindExtensions({});
		expect(harness.session.getActiveToolNames()).toEqual(["bash", "read"]);
		expect(harness.session.getCallableToolNames()).toEqual(["read", "bash"]);
	});

	it("keeps bare SDK calls sessionless and passes a real session to a re-registered built-in", async () => {
		const sessionIds: (string | undefined)[] = [];
		const bash = createBashTool(process.cwd(), {
			operations: {
				exec: async (_command, _cwd, { env }) => {
					sessionIds.push(env?.PI_SESSION_ID);
					return { exitCode: 0 };
				},
			},
		});
		const call = fauxToolCall("bash", { command: "example" });
		const plain = await runToolCall(call, {
			tools: [bash],
			assistantMessage: fauxAssistantMessage(call),
			context: { messages: [] },
		});
		expect(plain.isError).toBe(false);
		await executeToolDirect(bash, { command: "example" });
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...bash, name: "shell" });
				},
			],
		});
		await harness.session.bindExtensions({});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("shell", call.arguments), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(getToolResult(harness, "shell").isError).toBe(false);
		expect(sessionIds).toEqual([undefined, undefined, harness.session.sessionId]);
	});
});
