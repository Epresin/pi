import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { SessionToolRegistry } from "../../src/core/tool-registry.ts";
import { createHarness, type Harness } from "./harness.ts";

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
		expect((await declared[0].execute("read-call", {})).details).toBe("sdk");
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
});
