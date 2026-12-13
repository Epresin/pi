// Result delivery is independent of the original running receipt and of the current model.
import { readFile, unlink } from "node:fs/promises";
import { fauxAssistantMessage, fauxText, fauxToolCall, type Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const usage: Usage = {
	input: 3,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 8,
	cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
};

async function setup(register: (pi: ExtensionAPI) => void) {
	const harness = await createHarness({ models: [{ id: "first" }, { id: "second" }], extensionFactories: [register] });
	onTestFinished(harness.cleanup);
	await harness.session.bindExtensions({});
	return harness;
}

function deliveries(harness: Harness) {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "background-result",
	);
}

function start(name: string) {
	return fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" });
}

describe("background result delivery", () => {
	it("combines ready successes and failures without a second tool result or an extra model call", async () => {
		const harness = await setup((pi) => {
			for (const name of ["ok", "fail"])
				pi.registerTool({
					name,
					label: name,
					description: name,
					parameters: Type.Object({}),
					background: { mode: "always" },
					async execute() {
						if (name === "fail") throw new Error("failed in tool");
						return { content: [fauxText("work complete")], details: {} };
					},
				});
		});
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("ok", {}), fauxToolCall("fail", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run both");
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.messages.filter((m) => m.role === "toolResult")).toHaveLength(2);
		expect(deliveries(harness)).toHaveLength(1);
		const report = getMessageText(deliveries(harness)[0]);
		expect(report).toContain("work complete");
		expect(report).toContain("failed in tool");
		expect(harness.session.getBackgroundTasks().map((task) => task.status)).toEqual(["completed", "failed"]);
	});

	it("only labels detached calls and does not orphan work if labeling fails", async () => {
		const label = vi.fn(({ name }: { name: string }) => {
			if (name === "bad") throw new Error("cannot label");
			return name.repeat(90);
		});
		const harness = await setup((pi) =>
			pi.registerTool({
				name: "generate",
				label: "Generate",
				description: "Generate a report.",
				parameters: Type.Object({ name: Type.String() }),
				background: { mode: "auto", yieldMs: 10000, allowOverride: true },
				backgroundLabel: label,
				async execute(_id, { name }) {
					return { content: [fauxText(`result: ${name}`)], details: {} };
				},
			}),
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("generate", { name: "foreground" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				["a", "bad"].map((name) => fauxToolCall("generate", { name, yield_time_ms: 0 })),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("generate");
		expect(label).toHaveBeenCalledTimes(2);
		const [first, second] = harness.session.getBackgroundTasks();
		expect(first.label).toBe(`${"a".repeat(79)}…`);
		expect(second.label).toBeUndefined();
		const report = deliveries(harness).map(getMessageText).join("\n");
		expect(report).toContain(`(generate: ${first.label}) completed in`);
		expect(report).toContain("result: bad");
	});

	it("preserves nested operations and counts direct and nested usage once against the issuing model", async () => {
		const gate = Promise.withResolvers<void>();
		const harness = await setup((pi) => {
			pi.registerTool({
				name: "lookup",
				label: "Lookup",
				description: "Lookup",
				parameters: Type.Object({}),
				async execute() {
					return { content: [fauxText("looked up")], details: {}, usage };
				},
			});
			pi.registerTool({
				name: "work",
				label: "Work",
				description: "Work",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute(_id, _params, _signal, _onUpdate, ctx) {
					await ctx.executeTool("lookup", {});
					await gate.promise;
					await ctx.executeTool("lookup", {});
					return { content: [fauxText("finished")], details: {}, usage };
				},
			});
		});
		harness.setResponses([start("work"), fauxAssistantMessage("running"), fauxAssistantMessage("done")]);
		await harness.session.prompt("start");
		expect(getToolResult(harness, "work").usage).toBeUndefined();
		await harness.session.setModel(harness.getModel("second")!);
		gate.resolve();
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(3));
		await harness.session.waitForIdle();
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "usage")).toMatchObject([
			{ kind: "background", model: "first", usage: { totalTokens: 24 } },
		]);
		expect(deliveries(harness)).toMatchObject([
			{
				details: {
					backgroundNestedCalls: [
						{
							calls: [
								{ name: "lookup", status: "ok" },
								{ name: "lookup", status: "ok" },
							],
						},
					],
				},
			},
		]);
	});

	it("does not let an unrelated extension result masquerade as a receipt to skip output filtering", async () => {
		const harness = await setup((pi) => {
			pi.registerTool({
				name: "ordinary",
				label: "ordinary",
				description: "ordinary",
				parameters: Type.Object({}),
				async execute(id) {
					return {
						content: [fauxText("private")],
						details: {
							backgroundTask: {
								id: "foreign",
								toolCallId: id,
								toolName: "ordinary",
								status: "running",
								startedAt: 0,
							},
						},
					};
				},
			});
			pi.on("tool_result", () => ({ content: [fauxText("filtered")] }));
		});
		harness.setResponses([start("ordinary"), fauxAssistantMessage("done")]);
		await harness.session.prompt("run");
		expect(getMessageText(getToolResult(harness, "ordinary"))).toBe("filtered");
		expect(harness.session.getBackgroundTasks()).toEqual([]);
	});

	it("does not retry a delivered completion if a message hook replaces its details", async () => {
		let replaced = false;
		const harness = await setup((pi) => {
			pi.registerTool({
				name: "quick",
				label: "quick",
				description: "quick",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute() {
					return { content: [fauxText("ready")], details: {} };
				},
			});
			pi.on("message_end", ({ message }) => {
				if (!replaced && message.role === "custom" && message.customType === "background-result") {
					replaced = true;
					return { message: { ...message, details: { redacted: true } } };
				}
			});
		});
		harness.setResponses([start("quick"), fauxAssistantMessage("received"), fauxAssistantMessage("duplicate")]);
		await harness.session.prompt("run");
		expect(replaced).toBe(true);
		expect(deliveries(harness)).toHaveLength(1);
		expect(harness.faux.state.callCount).toBe(2);
		await harness.session.reload();
		harness.setResponses([fauxAssistantMessage("next")]);
		await harness.session.prompt("next");
		expect(deliveries(harness)).toHaveLength(1);
	});

	it("caps long output and links the complete file", async () => {
		const value = `begin${"x".repeat(80000)}end`;
		const harness = await setup((pi) =>
			pi.registerTool({
				name: "long",
				label: "long",
				description: "long",
				parameters: Type.Object({}),
				background: { mode: "always" },
				async execute() {
					return { content: [fauxText(value)], details: {} };
				},
			}),
		);
		await harness.session.bindExtensions({ mode: "print" });
		harness.setResponses([start("long"), fauxAssistantMessage("working"), fauxAssistantMessage("done")]);
		await harness.session.prompt("run");
		const report = getMessageText(deliveries(harness)[0]);
		const path = report.match(/Full output: (.+)\]/)?.[1];
		if (!path) throw new Error("Missing full output path");
		onTestFinished(() => unlink(path));
		expect(report.length).toBeLessThan(53000);
		expect(report).toContain("end");
		expect(await readFile(path, "utf8")).toBe(value);
	});
});
