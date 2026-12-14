import { executeToolDirect, runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { SessionToolRegistry } from "../../src/core/tool-registry.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createHarness, getToolResult, type Harness } from "./harness.ts";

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
			toolSnippets: { read: "SDK snippet" },
			toolGuidelines: { read: ["Use SDK"] },
		});
		const { declared } = registry.prepareLoadout(["read"], [], runner);
		expect(registry.getCallableTools(declared)[0]).toBe(declared[0]);
		expect((await executeToolDirect(declared[0], {})).details).toBe("sdk");
		registry.refresh(runner, base, [], "dynamic");
		expect(registry.getDefinition("read")?.description).toBe("Extension read");
		expect(registry.getPromptOptions(["read"]).toolSnippets).not.toHaveProperty("read");
	});

	it("activates a hidden tool when it becomes direct without resurrecting a deselected sibling", async () => {
		harness = await createHarness({
			initialActiveToolNames: ["bash"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({ ...read, exposure: "hidden" });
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
