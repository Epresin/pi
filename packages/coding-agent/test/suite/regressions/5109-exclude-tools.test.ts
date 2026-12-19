import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness } from "../harness.ts";

function toolNames(tools: Array<{ name: string }>): string[] {
	return tools.map((tool) => tool.name).sort();
}

describe("regression #5109: exclude tools", () => {
	const extensionFactories: ExtensionFactory[] = [
		(pi) => {
			pi.on("session_start", () => {
				pi.registerTool({
					name: "ask_question",
					label: "Ask Question",
					description: "Ask a question",
					promptSnippet: "Ask a question",
					parameters: Type.Object({}),
					execute: async () => ({
						content: [{ type: "text", text: "ok" }],
						details: {},
					}),
				});
				pi.registerTool({
					name: "dynamic_tool",
					label: "Dynamic Tool",
					description: "Dynamic test tool",
					promptSnippet: "Run dynamic test behavior",
					parameters: Type.Object({}),
					execute: async () => ({
						content: [{ type: "text", text: "ok" }],
						details: {},
					}),
				});
			});
		},
	];

	it("filters built-in and extension tools from available and active tools", async () => {
		const harness = await createHarness({
			excludedToolNames: ["wait", "cancel", "ask_question"],
			extensionFactories,
		});
		try {
			await harness.session.bindExtensions({});

			expect(toolNames(harness.session.getAllTools())).toEqual(["dynamic_tool"]);
			expect(harness.session.getActiveToolNames().sort()).toEqual(["dynamic_tool"]);
			expect(harness.session.systemPrompt).not.toMatch(/- (wait|cancel):/);
			expect(harness.session.systemPrompt).not.toContain("ask_question");
			expect(harness.session.systemPrompt).toContain("- dynamic_tool: Run dynamic test behavior");
		} finally {
			harness.cleanup();
		}
	});

	it("lets excluded tools override the allowlist", async () => {
		const harness = await createHarness({
			allowedToolNames: ["wait", "dynamic_tool", "ask_question"],
			excludedToolNames: ["wait", "ask_question"],
			initialActiveToolNames: ["wait", "dynamic_tool", "ask_question"],
			extensionFactories,
		});
		try {
			await harness.session.bindExtensions({});

			expect(toolNames(harness.session.getAllTools())).toEqual(["dynamic_tool"]);
			expect(harness.session.getActiveToolNames()).toEqual(["dynamic_tool"]);
			expect(harness.session.systemPrompt).toContain("- dynamic_tool:");
			expect(harness.session.systemPrompt).not.toMatch(/- (wait|cancel):/);
			expect(harness.session.systemPrompt).not.toContain("ask_question");
		} finally {
			harness.cleanup();
		}
	});

	it("matches allowlist and denylist patterns", async () => {
		const harness = await createHarness({
			allowedToolNames: ["*_tool", "ask_*", "wait", "cancel"],
			excludedToolNames: ["ask*"],
			initialActiveToolNames: ["*_tool", "ask_*", "wait", "cancel"],
			extensionFactories,
		});
		try {
			await harness.session.bindExtensions({});

			// Patterns that match a tool activate it like its name.
			const expected = ["cancel", "dynamic_tool", "wait"];
			expect(toolNames(harness.session.getAllTools())).toEqual(expected);
			expect(harness.session.getActiveToolNames().sort()).toEqual(expected);
		} finally {
			harness.cleanup();
		}
	});
});
