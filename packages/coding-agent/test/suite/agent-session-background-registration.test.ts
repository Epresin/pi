import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createMcpToolDefinition } from "../../src/extensions/mcp/tools.ts";
import { createHarness, getMessageText, getToolResult } from "./harness.ts";

async function setup() {
	let api: ExtensionAPI | undefined;
	const harness = await createHarness({
		initialActiveToolNames: [],
		extensionFactories: [
			(pi) => {
				api = pi;
			},
		],
	});
	onTestFinished(harness.cleanup);
	await harness.session.bindExtensions({});
	if (!api) throw new Error("No extension API");
	return { harness, pi: api };
}

describe("background tool registration", () => {
	it("keeps the previous tool and accepts later registrations after invalid dynamic declarations", async () => {
		const { harness, pi } = await setup();
		const tool = {
			name: "job",
			label: "Job",
			description: "Original tool",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "original" }], details: undefined }),
		};
		pi.registerTool(tool);
		const replacement = { ...tool, description: "Invalid replacement", background: { mode: "manual" } as const };
		expect(() => pi.registerTool({ ...replacement, executionMode: "sequential" })).toThrow("sequential");
		expect(() => pi.registerTool({ ...replacement, parameters: Type.String() })).toThrow("object parameter schema");
		expect(() =>
			pi.registerTool({ ...replacement, parameters: Type.Object({ yield_time_ms: Type.String() }) }),
		).toThrow("yield_time_ms");
		expect(() =>
			pi.registerTool({ ...tool, name: "bad", background: { mode: "auto", yieldMs: -1, allowOverride: true } }),
		).toThrow("yieldMs");

		pi.registerTool({ ...tool, name: "another", background: { mode: "manual" } });
		expect(pi.getActiveTools()).toEqual(["job", "another"]);
		const tools = pi.getAllTools();
		expect(tools.find((entry) => entry.name === "bad")).toBeUndefined();
		expect(tools.find((entry) => entry.name === "job")).toMatchObject({
			description: "Original tool",
			background: { mode: "disabled" },
		});
		expect(tools.find((entry) => entry.name === "another")?.background).toEqual({ mode: "manual" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("job", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run");
		expect(getMessageText(getToolResult(harness, "job"))).toBe("original");
	});

	it("passes through a disabled MCP tool's own yield_time_ms argument", async () => {
		const { harness, pi } = await setup();
		const name = "mcp__docs__search";
		let received: Record<string, unknown> | undefined;
		const tool = createMcpToolDefinition({
			name,
			server: "docs",
			namespace: { name: "mcp__docs" },
			tool: {
				name: "search",
				inputSchema: { properties: { yield_time_ms: { type: "string" } }, required: ["yield_time_ms"] },
			},
			timeoutMs: 1_000,
			exposure: "direct",
			getClient: async () => ({
				async callTool(_name, args) {
					received = args;
					return { content: [{ type: "text", text: "ok" }] };
				},
			}),
		});
		pi.registerTool(tool);
		const args = { yield_time_ms: "server value" };
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run");
		expect(received).toEqual(args);
		expect(harness.session.getBackgroundTasks()).toEqual([]);
	});
});
