// End-to-end contract of the opt-in counter, including the caller that must keep the child's full value.
import { setImmediate } from "node:timers/promises";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { compile } from "@earendil-works/pi-schema";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import taskCounter from "../../src/extensions/task-counter.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

function id(text: string): string {
	const match = text.match(/task_[a-f0-9-]+/);
	if (!match) throw new Error(`Missing task ID in: ${text}`);
	return match[0];
}

function notifications(h: Harness, kind = "task-result") {
	return h.session.messages.filter((m) => m.role === "custom" && m.customType === kind).map(getMessageText);
}

function previews(h: Harness) {
	return h.eventsOfType("tool_execution_update").map((event) => getMessageText(event.partialResult));
}

const controls = ["task__wait", "task__cancel"];
const functions = ["counter__run", "counter__send"];
let h: Harness;
let counterApi: ExtensionAPI;
async function setup(options?: HarnessOptions) {
	h = await createHarness({
		...options,
		extensionFactories: [
			(pi) => {
				counterApi = pi;
				taskCounter(pi);
			},
			...(options?.extensionFactories ?? []),
		],
	});
	await h.session.bindExtensions({});
}

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await h.session.beginShutdown();
	h.cleanup();
});

async function call(name: string, args: ToolCall["arguments"]) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("received"),
	]);
	await h.session.prompt(name);
	return getToolResult(h, name);
}

async function startAndYield(name: string, args: ToolCall["arguments"]) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const pending = call(name, args);
	await setImmediate();
	await vi.advanceTimersByTimeAsync(10_000);
	return pending;
}

async function paused(name = "counter__run") {
	const message = await startAndYield(name, { interval_ms: 0, pause_at: 2 });
	const root = id(getMessageText(message));
	const prompt = notifications(h, "task-input");
	expect(prompt).toHaveLength(1);
	const child = id(prompt[0]);
	expect(prompt[0]).toContain(`counter__send({"task_id":"${child}","input":"yes"})`);
	return { root, child };
}

// A test-only caller lets us observe the child's full result without adding a public counter tool.
function parent(pi: ExtensionAPI) {
	pi.registerTool({
		name: "parent",
		label: "Parent",
		description: "Run a nested counter",
		exposure: "model-only",
		parameters: Type.Object({ interval_ms: Type.Integer(), pause_at: Type.Integer() }),
		execute(args, { tasks }) {
			return tasks.run({ yieldMs: 10_000 }, (work) => ({
				done: work.executeTool("counter__run", args).then(({ result, isError }) => {
					work.signal.throwIfAborted();
					if (isError) throw new Error(getMessageText(result));
					return result.structuredContent;
				}),
				finish: (details) => ({ content: [{ type: "text", text: "parent finished" }], details }),
			}));
		},
	});
}

describe("one operation, one managed task", () => {
	it("declares separate strict functions: starting a count never requires a task ID or input", async () => {
		await setup({ allowedToolNames: ["counter__*", "task__*"] });
		const run = { count: 100, interval_ms: 0, pause_at: null, wait_ms: null };
		const samples: Record<string, ToolCall["arguments"]> = {
			task__wait: { wait_ms: null },
			task__cancel: { task_id: "example" },
			counter__run: run,
			counter__send: { task_id: "example", input: "yes" },
		};
		const result = await call("counter__run", run);
		// Check the provider's actual schema before Pi's argument coercion drops optional nulls.
		const declarations = getCurrentTools(h.session.messages);
		expect(declarations.map((t) => t.name)).toEqual([...controls, ...functions]);
		const tools = convertResponsesTools(declarations, { strict: null });
		for (const tool of tools) {
			if (tool.type !== "function" || !tool.parameters) throw new Error("Expected function parameters");
			expect(tool.strict).toBe(true);
			expect(Object.keys(tool.parameters.properties ?? {})).toEqual(Object.keys(samples[tool.name]));
			expect(tool.parameters.required ?? []).toEqual(Object.keys(samples[tool.name]));
			const validator = compile(tool.parameters);
			expect(validator.errors(samples[tool.name])).toEqual([]);
			if (tool.name === "task__wait") expect(validator.errors({ wait_ms: 1.5 })).not.toEqual([]);
			if (tool.name === "counter__run") {
				expect(validator.errors({ ...run, wait_ms: 5_000 })).toEqual([]);
				expect(validator.errors({ ...run, wait_ms: 5_000.5 })).not.toEqual([]);
			}
		}
		expect(getMessageText(result)).toMatch(/running100\nCounted 100\.$/);
		expect(notifications(h, "task-input")).toEqual([]);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
	});

	it("rejects mixed control arguments without waiting for or cancelling the task", async () => {
		await setup();
		const { root: task_id } = await paused();
		const invalid: [string, ToolCall["arguments"]][] = [
			["task__wait", { task_id }],
			["task__wait", { timeout_ms: 30_000 }],
			["task__wait", { wait_ms: -1 }],
			["task__wait", { wait_ms: "fast" }],
			["task__cancel", { task_id: "" }],
			["task__cancel", { task_id, wait_ms: 5_000 }],
		];
		for (const [name, args] of invalid) {
			const result = await call(name, args);
			expect(result.isError, `${name}: ${Object.entries(args)} → ${getMessageText(result)}`).toBe(true);
			expect(getMessageText(result)).toContain("Validation failed");
		}
		expect(getMessageText(await call("task__wait", {}))).toContain(`${task_id} (counter__run) running`);
		expect((await call("task__cancel", { task_id })).isError).toBe(false);
	});

	it("rejects invalid wait_ms and alternative wait parameters before starting", async () => {
		await setup();
		const invalid = [
			["mode", "background"],
			["yield_ms", 0],
			["yieldMs", 0],
			["timeout_ms", 5_000],
			["wait_ms", -1],
			["wait_ms", "fast"],
		] as const;
		for (const [key, value] of invalid) {
			const result = await call("counter__run", { [key]: value, interval_ms: 0 });
			expect(result.isError, `${key}=${value}`).toBe(true);
			expect(getMessageText(result)).toContain("Validation failed");
			expect(getMessageText(result)).toContain(key);
		}
		expect(previews(h)).toEqual([]);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
	});

	it("rejects mixed start and control arguments at validation, before starting a task", async () => {
		await setup();
		const result = await call("counter__run", {
			action: "run",
			count: 100,
			interval_ms: 100,
			pause_at: 100,
			task_id: "counter",
			input: "yes",
		});
		expect(result.isError).toBe(true);
		const message = getMessageText(result);
		expect(message).toContain("Validation failed");
		expect(message).toContain("task_id");
		expect(message).toContain("input");
		expect(previews(h)).toEqual([]);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
	});

	it("can count without registering any controls", async () => {
		await setup({ allowedToolNames: ["counter__run"] });
		expect(h.session.getAllTools().map((tool) => tool.name)).toEqual(["counter__run"]);
		const result = await call("counter__run", { count: 1, interval_ms: 0 });
		expect(getMessageText(result)).toBe("running1\nCounted 1.");
	});

	it("delivers a late result without registering the shared task controls", async () => {
		await setup({ allowedToolNames: ["counter__run", "counter__send"] });
		const receipt = await startAndYield("counter__run", { count: 1, interval_ms: 0, pause_at: 1 });
		const taskId = id(getMessageText(receipt));
		expect(getMessageText(receipt)).toContain("running1");
		expect(getMessageText(receipt)).not.toContain("Use task");
		expect(notifications(h)).toEqual([]);
		await call("counter__send", { task_id: taskId, input: "yes" });
		expect(notifications(h)).toEqual([`Task ${taskId} (counter__run) completed; tool output follows\nCounted 1.`]);
		expect(h.session.systemPrompt).toContain("A running receipt includes the task ID and available progress.");
		expect(h.session.systemPrompt).toContain("Background results arrive automatically.");
		expect(h.session.systemPrompt).not.toContain("task__wait");
		expect(h.session.systemPrompt).toContain("<task-notification> reports a runtime event, not a user message");
		const inputs = convertToLlm(h.session.messages)
			.filter((m) => m.role === "user")
			.map(getMessageText);
		expect(inputs).toEqual([
			"counter__run",
			`<task-notification type="input" task_id="${taskId}" tool="counter__run">\n${notifications(h, "task-input")[0]}\n</task-notification>`,
			"counter__send",
			`<task-notification type="result" task_id="${taskId}" tool="counter__run" status="completed">\n${notifications(h)[0]}\n</task-notification>`,
		]);
	});

	it("previews each number but commits just one result within the wait window", async () => {
		await setup();
		expect(h.session.getActiveToolNames()).toEqual([...controls, ...functions]);
		expect(h.session.getCallableToolNames()).toEqual(["counter__run"]);
		const result = await call("counter__run", { count: 3, interval_ms: 0, wait_ms: 300_000 });
		expect(result.isError).toBe(false);
		expect(previews(h)).toEqual(["running1", "running2", "running3"]);
		expect(h.session.messages.filter((m) => m.role === "toolResult")).toHaveLength(1);
		expect(getMessageText(result)).toBe("running1\nrunning2\nrunning3\nCounted 3.");
		expect(notifications(h)).toEqual([]);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
	});

	it.each([
		{ requested: undefined, duration: 10_000 },
		{ requested: null, duration: 10_000 },
		{ requested: 0, duration: 5_000 },
		{ requested: 4_999, duration: 5_000 },
		{ requested: 5_000, duration: 5_000 },
		{ requested: 20_000, duration: 20_000 },
		{ requested: 300_000, duration: 300_000 },
		{ requested: 2_147_483_648, duration: 300_000 },
	])("counter__run with wait_ms=$requested yields at $duration ms", async ({ requested, duration }) => {
		await setup();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const pending = call("counter__run", {
			interval_ms: 0,
			pause_at: 1,
			...(requested === undefined ? {} : { wait_ms: requested }),
		});
		await setImmediate();
		await vi.advanceTimersByTimeAsync(duration - 1);
		expect(h.eventsOfType("tool_execution_end")).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		const receipt = getMessageText(await pending);
		expect(receipt).toContain("(counter__run) running");
		expect(receipt).toContain("running1");
		expect(notifications(h, "task-input")).toHaveLength(1);
		await call("counter__send", { task_id: id(receipt), input: "yes" });
		expect(notifications(h)).toEqual([expect.stringContaining("running2\nrunning3\nrunning4\nrunning5\nCounted 5.")]);
	});

	it("does not carry the initial wait into task__wait or restart the counter", async () => {
		await setup();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const start = call("counter__run", { count: 1, interval_ms: 60_000, wait_ms: 5_000 });
		await setImmediate();
		await vi.advanceTimersByTimeAsync(5_000);
		const task_id = id(getMessageText(await start));
		const wait = call("task__wait", {});
		await setImmediate();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(h.eventsOfType("tool_execution_end").map((e) => e.toolName)).toEqual(["counter__run"]);
		await vi.advanceTimersByTimeAsync(1);
		const report = getMessageText(await wait);
		expect(report).toContain("Wait timed out after 30000 ms. 1 running");
		expect(report).toContain(`${task_id} (counter__run) running; elapsed`);
		expect(report).not.toContain("No new output.");
	});

	it("delivers previewed lines on yield but not again on an input wake or completion", async () => {
		await setup();
		const { root: task_id } = await paused();
		expect(previews(h)).toEqual(["running1", "running2"]);
		expect(getMessageText(getToolResult(h, "counter__run"))).toContain("running1\nrunning2\n");
		const wait = await call("task__wait", { wait_ms: 300_000 });
		expect(getMessageText(wait)).toContain(`${task_id} (counter__run) running, needs input`);
		expect(getMessageText(wait)).not.toContain("running1");
		expect(getMessageText(await call("counter__send", { task_id, input: "yes" }))).toBe("Input accepted.");
		expect(previews(h)).toEqual(["running1", "running2"]);
		expect(notifications(h)).toHaveLength(1);
		expect(notifications(h)[0]).toContain("running3\nrunning4\nrunning5\nCounted 5.");
		expect(notifications(h)[0]).not.toContain("running1");
		expect((await call("counter__send", { task_id, input: "yes" })).isError).toBe(true);
		expect(getMessageText(await call("task__cancel", { task_id }))).toBe(`Task ${task_id} already completed.`);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
	});

	it("rejects invalid controls without consuming output, unblocking or restarting the counter", async () => {
		await setup();
		const { root: task_id } = await paused();
		const invalid: [string, ToolCall["arguments"]][] = [
			["counter__send", { task_id }],
			["counter__send", { task_id, input: "no" }],
			["counter__send", { task_id, input: "yes", wait_ms: 5_000 }],
			["counter__send", { task_id, input: "yes", yield_ms: 0 }],
		];
		for (const [name, args] of invalid) {
			expect((await call(name, args)).isError).toBe(true);
		}
		expect(getMessageText(await call("task__wait", {}))).toContain(
			`${task_id} (counter__run) running, needs input; counter__send; elapsed`,
		);
		expect(getMessageText(getToolResult(h, "counter__run"))).toContain("running1\nrunning2\n");
		await call("counter__send", { task_id, input: "yes" });
		expect(notifications(h)).toEqual([expect.stringContaining("running3\nrunning4\nrunning5\nCounted 5.")]);
	});

	it("finishes with status only if the model already saw every line", async () => {
		await setup();
		const receipt = await startAndYield("counter__run", { count: 2, interval_ms: 0, pause_at: 2 });
		const task_id = id(getMessageText(receipt));
		expect(getMessageText(receipt)).toContain("running1\nrunning2\n");
		await call("counter__send", { task_id, input: "yes" });
		expect(notifications(h)).toEqual([`Task ${task_id} (counter__run) completed; tool output follows\nCounted 2.`]);
	});

	it("does not offer or accept send ahead of an input request", async () => {
		await setup();
		const receipt = await startAndYield("counter__run", { interval_ms: 60_000, pause_at: 1 });
		const task_id = id(getMessageText(receipt));
		expect(getMessageText(receipt)).not.toContain("counter__send");
		expect(getMessageText(receipt)).not.toContain("running1");
		expect((await call("counter__send", { task_id, input: "yes" })).isError).toBe(true);
		expect(getMessageText(await call("task__cancel", { task_id }))).toBe(`Task ${task_id} cancelled.`);
		expect(getMessageText(await call("task__cancel", { task_id }))).toBe(`Task ${task_id} already cancelled.`);
		expect(notifications(h)).toEqual([]);
	});

	it("keeps cursors and input requests separate for two instances using the same controls", async () => {
		await setup();
		const { root: first } = await paused();
		expect(getMessageText(getToolResult(h, "counter__run"))).toContain("running1\nrunning2\n");
		const second = id(getMessageText(await startAndYield("counter__run", { interval_ms: 0, pause_at: 1, count: 3 })));
		expect(second).not.toBe(first);
		expect(getMessageText(getToolResult(h, "counter__run"))).not.toContain("running2");
		await call("counter__send", { task_id: second, input: "yes" });
		expect(notifications(h)).toEqual([
			`Task ${second} (counter__run) completed; tool output follows\nrunning2\nrunning3\nCounted 3.`,
		]);
		await call("counter__send", { task_id: first, input: "yes" });
		expect(notifications(h)[1]).toBe(
			`Task ${first} (counter__run) completed; tool output follows\nrunning3\nrunning4\nrunning5\nCounted 5.`,
		);
	});

	it("keeps nested values private while exposing the child's input action", async () => {
		await setup({ extensionFactories: [parent] });
		const { root, child } = await paused("parent");
		expect(child).not.toBe(root);
		expect(getMessageText(getToolResult(h, "parent"))).not.toContain("running1");
		expect((await call("counter__send", { task_id: root, input: "yes" })).isError).toBe(true);
		const wait = await call("task__wait", {});
		expect(wait.isError).toBe(false);
		expect(getMessageText(wait)).toContain(`${child} (counter__run) running, needs input; parent=${root}`);
		expect(getMessageText(wait)).toContain("counter__send");
		expect(getMessageText(wait)).not.toContain("running1");
		await call("counter__send", { task_id: child, input: "yes" });
		expect(notifications(h)).toEqual([`Task ${root} (parent) completed; tool output follows\nparent finished`]);
		const final = h.sessionManager
			.getBranch()
			.find((e) => e.type === "custom_message" && e.customType === "task-result");
		expect(final).toMatchObject({
			details: {
				result: { values: [1, 2, 3, 4, 5] },
				nestedCalls: { complete: true, calls: [{ name: "counter__run", status: "ok" }] },
			},
		});
		expect(getMessageText(await call("task__wait", {}))).not.toContain(child);
	});

	it("cancels the entire subtree without delivering an independent child result", async () => {
		await setup({ extensionFactories: [parent] });
		const { root, child } = await paused("parent");
		const ack = await call("task__cancel", { task_id: root });
		expect(getMessageText(ack)).toBe(`Task ${root} cancelled.`);
		expect(notifications(h)).toEqual([]);
		const inputs = convertToLlm(h.session.messages)
			.filter((m) => m.role === "user")
			.map(getMessageText);
		expect(inputs).toContainEqual(
			expect.stringContaining(
				`<task-notification type="input" task_id="${child}" tool="counter__run" root_task_id="${root}">`,
			),
		);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
		expect((await call("counter__send", { task_id: child, input: "yes" })).isError).toBe(true);
	});

	it("does not strand an interactive task inside a direct SDK script with no receipt", async () => {
		await setup({
			initialActiveToolNames: [...controls, "codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		await call("task__wait", {});
		const script = h.session.agent.state.tools.find((tool) => tool.name === "codemode");
		if (!script) throw new Error("Missing Codemode");
		const result = await executeToolDirect(script, {
			code: "return await tools.counter.run({ pause_at: 1, interval_ms: 0 });",
		});
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("requires a root task that can yield");
		expect(notifications(h, "task-input")).toEqual([]);
	});

	it.each(["counter__run", "parent"])("%s does not wait for an excluded input tool", async (name) => {
		await setup({ excludedToolNames: ["counter__send"], extensionFactories: [parent] });
		const result = await call(name, { pause_at: 1, interval_ms: 0 });
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("counter__send");
		expect(notifications(h, "task-input")).toEqual([]);
		expect(getMessageText(await call("task__wait", {}))).toBe("No background tasks to wait for.");
	});

	it("reports a missing child function when only the parent was enabled", async () => {
		await setup({ allowedToolNames: ["parent"], extensionFactories: [parent] });
		const result = await call("parent", { pause_at: 1, interval_ms: 0 });
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("counter__run");
	});

	it("offers only active controls while keeping the task bound to the original definitions", async () => {
		await setup();
		const { root: task_id } = await paused();
		h.session.setActiveToolsByName([...controls, "counter__send"]);
		expect(getMessageText(await call("task__wait", {}))).toContain(
			`${task_id} (counter__run) running, needs input; counter__send; elapsed`,
		);
		h.session.setActiveToolsByName(controls);
		expect(getMessageText(await call("task__wait", {}))).not.toContain("counter__send");
		h.session.setActiveToolsByName([...controls, ...functions]);
		await call("counter__send", { task_id, input: "yes" });
		expect(notifications(h)).toHaveLength(1);
	});

	it("does not grant access to a sibling by prefix, namespace or reusing a control's name", async () => {
		await setup();
		const { root: task_id } = await paused();
		const register = (name: string) =>
			counterApi.registerTool({
				name,
				namespace: { name: "counter" },
				label: "Other sender",
				description: "Try to resume a running task",
				parameters: Type.Object({ task_id: Type.String() }),
				execute: (args, { tasks }) => tasks.act(args.task_id, "send", "yes"),
			});
		register("counter__other");
		expect((await call("counter__other", { task_id })).isError).toBe(true);
		register("counter__send");
		expect((await call("counter__send", { task_id })).isError).toBe(true);
		expect(getMessageText(await call("task__wait", {}))).not.toContain("counter__send");
		expect(notifications(h)).toEqual([]);
		expect((await call("task__cancel", { task_id })).isError).toBe(false);
	});

	it("revokes delegated actions if the starter itself is replaced", async () => {
		await setup();
		const { root: task_id } = await paused();
		const starter = h.session.getToolDefinition("counter__run");
		if (!starter) throw new Error("Missing counter__run");
		counterApi.registerTool({ ...starter });
		expect((await call("counter__send", { task_id, input: "yes" })).isError).toBe(true);
		expect(getMessageText(await call("task__wait", {}))).toContain(
			`${task_id} (counter__run) running, needs input; elapsed`,
		);
		expect((await call("task__cancel", { task_id })).isError).toBe(false);
	});

	it("uses the existing Codemode pipeline without exposing wait or nested yield options", async () => {
		await setup({
			initialActiveToolNames: [...controls, "codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		const result = await call("codemode", {
			code: 'text(await api("counter")); return await tools.counter.run({count: 3, interval_ms: 0});',
		});
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain('{"values":[1,2,3]}');
		expect(getMessageText(result)).toContain("interval_ms");
		expect(getMessageText(result)).not.toMatch(/counter__(read|send)/);
		expect(getMessageText(result)).not.toContain("wait_ms");
		expect(getMessageText(result)).not.toContain("yield_ms");
		expect(getMessageText(result)).not.toContain("task_id");
		expect(result.nestedCalls?.calls).toMatchObject([{ name: "counter__run", status: "ok" }]);
		expect(notifications(h)).toEqual([]);
	});

	it.each([
		"tools.task.list({})",
		"tools.task.wait({})",
		'tools.task.cancel({task_id:"task_missing"})',
		'tools.counter.read({task_id:"task_missing"})',
		'tools.counter.send({task_id:"task_missing",input:"yes"})',
		"tools.counter.run({wait_ms:5000})",
		"tools.counter.run({yield_ms:0})",
		'tools.counter.run({action:"read",task_id:"task_missing",interval_ms:0})',
	])("denies script control or independent detachment: %s", async (expression) => {
		await setup({
			initialActiveToolNames: [...controls, "codemode"],
			extensionFactories: [createCodemodeExtension()],
		});
		const result = await call("codemode", { code: `return await ${expression};` });
		expect(result.isError).toBe(true);
		expect(notifications(h)).toEqual([]);
	});

	it("keeps the shared controls direct and advertises only callable arguments in codemode-only prompts", async () => {
		await setup({
			initialActiveToolNames: [...controls, "codemode"],
			extensionFactories: [createCodemodeExtension({ mode: "only" }), parent],
		});
		let prompt = "";
		let declared: string[] = [];
		h.setResponses([
			({ messages }) => {
				prompt = getCurrentSystemPrompt(messages);
				declared = getCurrentTools(messages).map((tool) => tool.name);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("show available tools");
		expect(declared).toEqual([...controls, "codemode", "counter__send", "parent"]);
		expect(prompt).toContain("call task__wait on its own");
		const codemode = getCurrentTools(h.session.messages).find((tool) => tool.name === "codemode");
		expect(codemode?.description).toContain(
			"wait for their final results and cannot run independently in the background",
		);
		expect(prompt).toContain("### `counter__run`");
		expect(prompt).toContain("interval_ms");
		expect(prompt).not.toContain("wait_ms");
		expect(prompt).not.toContain("yield_ms");
		expect(prompt).not.toContain("task_id");

		// The child starter is hidden in this mode, but its designated model controls are not.
		const { child } = await paused("parent");
		expect(getMessageText(await call("task__wait", {}))).toContain("counter__send");
		await call("counter__send", { task_id: child, input: "yes" });
		expect(notifications(h)).toEqual([expect.stringContaining("parent finished")]);
	});
});
