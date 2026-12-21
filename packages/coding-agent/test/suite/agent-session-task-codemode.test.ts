// Real QuickJS workers and session commits. The provider and all model replies are local.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { readCodemodeStore } from "../../src/extensions/codemode/execute.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createTaskBashExtension } from "../../src/extensions/task-bash.ts";
import taskCounter from "../../src/extensions/task-counter.ts";
import * as imagePolicy from "../../src/utils/tool-result-images.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";
import { expireWait } from "./task-fixtures.ts";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const tools = ["codemode*", "wait", "cancel", "counter__*", "bash", "gate"];
let h: Harness;
let release: PromiseWithResolvers<void>;

async function setup(extra?: ExtensionFactory, names = tools) {
	release = Promise.withResolvers<void>();
	h = await createHarness({
		initialActiveToolNames: names,
		allowedToolNames: names,
		extensionFactories: [
			createCodemodeExtension(),
			taskCounter,
			createTaskBashExtension(),
			(pi) => {
				pi.registerTool({
					name: "gate",
					label: "Gate",
					description: "Wait for a test to release the call",
					parameters: Type.Object({ secret: Type.Optional(Type.String()) }),
					async execute(_params, { execution }) {
						const signal = execution.signal!;
						signal.throwIfAborted();
						signal.addEventListener("abort", () => release.resolve(), { once: true });
						await release.promise;
						signal.throwIfAborted();
						return { content: [{ type: "text", text: "secret result" }], details: {} };
					},
				});
				return extra?.(pi);
			},
		],
	});
	await h.session.bindExtensions({});
	vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", h.tempDir);
}

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await h.session.beginShutdown();
	h.cleanup();
});

async function call(name: string, args: ToolCall["arguments"]) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall(name, args, { id: "reused" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("received"),
	]);
	await h.session.prompt(name);
	return getToolResult(h, name);
}

function notices(kind = "task-result") {
	return h.session.messages.filter((message) => message.role === "custom" && message.customType === kind);
}

function store() {
	return readCodemodeStore(h.sessionManager.getBranch());
}

/** Only fast-forward the task's wait window once QuickJS reached the specified call. */
async function background(code: string, tool = "gate") {
	const entered = Promise.withResolvers<void>();
	const unsubscribe = h.session.subscribe((event) => {
		if (event.type === "tool_execution_start" && event.toolName === tool) entered.resolve();
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const pending = call("codemode", { code });
		await Promise.race([
			entered.promise,
			pending.then((message) => {
				throw new Error(getMessageText(message));
			}),
		]);
		await setImmediate();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(h.eventsOfType("tool_execution_end").some((event) => event.toolName === "codemode")).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		const receipt = await pending;
		expect(receipt.nestedCalls).toBeUndefined();
		const id = getMessageText(receipt).match(
			/^Task (task_[a-f0-9]+) \(codemode\) running\. Result will arrive automatically\./,
		)?.[1];
		if (!id) throw new Error(`Invalid receipt: ${getMessageText(receipt)}`);
		return id;
	} finally {
		unsubscribe();
		vi.useRealTimers();
	}
}

async function finalNotice() {
	await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 5000 });
	await h.session.waitForIdle();
	return notices()[0];
}

describe("Codemode task controls", () => {
	it("runs local work immediately, then resolves a pending call and its lookup in the same background script", async () => {
		const ready = Promise.withResolvers<void>();
		const namespace = { name: "mcp__docs", aliases: ["docs"] };
		const hooks: string[] = [];
		await setup((pi) => {
			pi.registerPendingNamespace(
				namespace,
				ready.promise.then(() => {
					pi.registerTool({
						name: "mcp__docs__search",
						namespace,
						exposure: "deferred",
						label: "Search",
						description: "Search the docs.",
						promptGuidelines: ["Use exact terms."],
						parameters: Type.Object({ query: Type.String() }),
						execute: async ({ query }) => ({ content: [{ type: "text", text: query }], details: {} }),
					});
				}),
			);
			pi.on("tool_call", (event) => {
				if (event.toolName === "mcp__docs__search") hooks.push(event.toolName);
			});
		});
		const id = await background(`
			text(await api());
			text((await api("bash")).includes("command") ? "local ready" : "missing bash");
			const docs = api("docs");
			const search = tools.MCP.Docs.Search({ query: "private term" });
			await tools.gate({});
			return [await search, await docs, await api()];
		`);
		const receipt = getMessageText(getToolResult(h, "codemode"));
		expect(receipt).toContain("mcp__docs (connecting:");
		expect(receipt).toContain("local ready");
		expect(receipt).toContain("mcp__docs__Search (");
		expect(receipt).not.toContain("private term");
		expect(receipt.match(/task_\w+/g)).toEqual([id]);
		expect(hooks).toEqual([]);
		release.resolve();
		const next = getMessageText(await expireWait(() => call("wait", {})));
		expect(next).toContain("api (");
		expect(next).toContain("mcp__docs__Search (");
		expect(next).not.toMatch(/local ready|private term|connecting:/);
		ready.resolve();
		const final = await finalNotice();
		expect(getMessageText(final)).toContain("private term");
		expect(getMessageText(final)).toContain("Use exact terms.");
		expect(getMessageText(final)).toContain("tools.mcp__docs.search");
		expect(getMessageText(final)).not.toMatch(/local ready|connecting:/);
		expect(hooks).toEqual(["mcp__docs__search"]);
		expect(final).toMatchObject({
			details: { nestedCalls: { complete: true, calls: [{ name: "gate" }, { name: "mcp__docs__search" }] } },
		});
	});

	it("cancels a pending tool and lookup without invoking the tool after it registers", async () => {
		const ready = Promise.withResolvers<void>();
		const execute = vi.fn(async () => ({ content: [], details: {} }));
		await setup((pi) => {
			const namespace = { name: "mcp__docs" };
			pi.registerPendingNamespace(
				namespace,
				ready.promise.then(() => {
					pi.registerTool({
						name: "mcp__docs__search",
						namespace,
						exposure: "codemode",
						label: "Search",
						description: "Search docs.",
						parameters: Type.Object({}),
						execute,
					});
				}),
			);
		});
		const task_id = await background(`
			store("discard", true);
			await Promise.all([tools.mcp.docs.search({}), api("docs"), tools.gate({})]);
		`);
		expect(getMessageText(await call("cancel", { task_id }))).toBe(`Task ${task_id} cancelled.`);
		ready.resolve();
		await setImmediate();
		expect(h.session.getCallableToolNames()).toContain("mcp__docs__search");
		expect(execute).not.toHaveBeenCalled();
		expect(store()).toEqual({});
		expect(notices()).toEqual([]);
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
	});

	it("limits connection waits to one minute without imposing a script deadline", async () => {
		const entered = Promise.withResolvers<void>();
		await setup((pi) => {
			pi.registerPendingNamespace({ name: "mcp__slow" }, Promise.withResolvers<void>().promise);
			pi.on("tool_call", ({ toolName }) => {
				if (toolName === "gate") entered.resolve();
			});
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const result = call("codemode", {
			code: `
			const pending = tools.mcp.slow.search({}).catch(error => error.message);
			await tools.gate({});
			return [await pending, await tools.counter.run({count: 1, interval_ms: 0})];
		`,
		});
		await entered.promise;
		release.resolve();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(getMessageText(await result)).toContain("mcp__slow__search (");
		await vi.advanceTimersByTimeAsync(29_999);
		expect(notices()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		vi.useRealTimers();
		const output = getMessageText(await finalNotice());
		expect(output).toContain("still connecting after a minute");
		expect(output).toContain('"values":[1]');
	});

	it("keeps raw script options distinct from nested arguments and registers no list or read operations", async () => {
		await setup();
		const result = await call("codemode", { code: "return await api()" });
		expect(getMessageText(result)).toMatch(/^tools\.bash$/m);
		expect(getMessageText(result)).not.toMatch(/codemode|__read|__send|tools\.(wait|cancel)/);
		const declarations = getCurrentTools(h.session.messages);
		const script = declarations.find((tool) => tool.name === "codemode");
		expect(script?.description).toContain('// @options: {"max_output_tokens": 10000}');
		expect(script?.description).toContain("30 seconds");
		expect(script?.description).not.toMatch(/wait_ms|timeout_ms|5000–300000/);
		expect(script?.parameters).toMatchObject({ required: ["code"], additionalProperties: false });
		const wait = declarations.find((tool) => tool.name === "wait");
		expect(wait?.parameters).toEqual({ type: "object", properties: {}, additionalProperties: false });
		expect(wait?.description).toContain("Not available in codemode scripts.");
		expect((await call("codemode", { code: "return 1", wait_ms: 5000 })).isError).toBe(true);
		expect(declarations.map((tool) => tool.name).sort()).toEqual([
			"bash",
			"cancel",
			"codemode",
			"counter__run",
			"counter__send",
			"gate",
			"wait",
		]);
		for (const name of ["codemode__read", "bash__read", "counter__read", "task__list"]) {
			expect(h.session.getToolDefinition(name)).toBeUndefined();
		}
		expect((await call("codemode", { code: 'return tools.codemode__read({task_id:"T"})' })).isError).toBe(true);
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
	});

	it("reads script items once, shows real child IDs, and leaves the child's entire result to the script", async () => {
		await setup();
		const task_id = await background(
			`
			text("before"); console.log("one"); image("data:image/png;base64,${pixel}");
			const count = await tools.counter.run({ count: 4, interval_ms: 0, pause_at: 2 });
			text("after"); return count.values;
		`,
			"counter__run",
		);
		const requests = notices("task-input");
		expect(requests).toHaveLength(1);
		const child = getMessageText(requests[0]).match(/^Task (task_\w+) /)?.[1];
		if (!child) throw new Error("Missing counter ID");
		expect(requests[0]).toMatchObject({ details: { rootTaskId: task_id, taskId: child } });
		const receipt = getToolResult(h, "codemode");
		expect(getMessageText(receipt)).toContain(`counter__run (${child}, `);
		expect(getMessageText(receipt)).toContain("before");
		expect(getMessageText(receipt)).toContain("<console_output>\none\n</console_output>");
		expect(getMessageText(receipt)).not.toMatch(/running[12]|pause_at|interval_ms/);
		expect(receipt.content.filter((item) => item.type === "image")).toHaveLength(1);
		const next = await call("wait", {});
		expect(getMessageText(next)).toContain(`${child} (counter__run) running, needs input; parent=${task_id}`);
		expect(getMessageText(next)).toContain("counter__send");
		expect(getMessageText(next)).not.toMatch(/before|console_output|running[12]/);
		expect(next.content).toHaveLength(1);
		await call("counter__send", { task_id: child, input: "yes" });
		const final = await finalNotice();
		expect(getMessageText(final)).toContain(`Task ${task_id} (codemode) completed`);
		expect(getMessageText(final)).toContain("after\n==> text 2/2 <==\n[1,2,3,4]");
		expect(getMessageText(final)).not.toMatch(/before|console_output|Image saved|running[1-4]/);
		expect(final).toMatchObject({
			details: { nestedCalls: { complete: true, calls: [{ name: "counter__run", status: "ok" }] } },
		});
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
	});

	it("yields at 30 seconds and reports progress after a five-minute wait without stopping the script", async () => {
		await setup();
		const task_id = await background('await tools.gate({secret:"do not show"}); return "done"');
		const result = await expireWait(() => call("wait", {}));
		expect(getMessageText(result)).toContain(`${task_id} (codemode) running`);
		expect(getMessageText(result)).toMatch(/Running calls:\n {2}gate \([\d.]+s\)$/);
		expect(getMessageText(result)).not.toMatch(/do not show|secret|No new output/);
		expect(result.details).toMatchObject({ reason: "timeout", waitMs: 300_000, running: 1 });
		release.resolve();
		expect(getMessageText(await finalNotice())).toMatch(/Output:\n+done$/);
	});

	it("returns an immediate capacity error, never an extra receipt, and frees the slot on cancellation", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		await setup();
		const task_id = await background(
			'store("discard", 1); text("private"); await tools.counter.run({pause_at:1, interval_ms:0})',
			"counter__run",
		);
		const rejected = await call("codemode", { code: 'store("discard", 2)' });
		expect(rejected.isError).toBe(true);
		expect(getMessageText(rejected)).toBe("Codemode concurrency limit reached (1/1).");
		expect(getMessageText(await call("cancel", { task_id }))).toBe(`Task ${task_id} cancelled.`);
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
		expect(getMessageText(await call("codemode", { code: "return 7" }))).toMatch(/\n7$/);
		expect(store()).toEqual({});
		expect(notices()).toEqual([]);
	});

	it("splits output even without the shared controls", async () => {
		await setup(undefined, ["codemode", "gate"]);
		await background('text("prior"); await tools.gate({}); return "late";');
		expect(getMessageText(getToolResult(h, "codemode"))).toContain("prior");
		release.resolve();
		const final = getMessageText(await finalNotice());
		expect(final).toMatch(/\nlate$/);
		expect(final).not.toContain("prior");
	});

	it("stops an unawaited child and joins it before finishing a background script", async () => {
		await setup();
		await background('await tools.gate({}); void tools.counter.run({interval_ms:60000}); return "finished";');
		release.resolve();
		expect(getMessageText(await finalNotice())).toContain("finished");
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
		expect(notices("task-input")).toEqual([]);
	});

	it("shows in-flight model calls without arguments, and never starts queued requests after cancellation", async () => {
		await setup();
		let started = 0;
		let stopped = 0;
		h.session.modelRuntime.registerProvider("scorer", {
			apiKey: "local-only",
			models: [
				{
					type: "classifier",
					id: "judge",
					name: "Judge",
					api: "test-classifier",
					baseUrl: "https://classifier.test/v1",
					input: ["text"],
					contextWindow: 1000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
			classifiers: {
				"test-classifier": {
					classify: async (_model, _context, options) => {
						started++;
						const signal = options!.signal!;
						signal.throwIfAborted();
						await new Promise<void>((resolve) =>
							signal.addEventListener("abort", () => resolve(), { once: true }),
						);
						stopped++;
						throw signal.reason;
					},
				},
			},
		});
		const task_id = await background(`
			const one = () => models.classify({provider:"scorer",id:"judge"},
				{state:{},questions:{ok:{type:"bool",instructions:"private",criteria:{true:"yes",false:"no"}}}});
			await Promise.all([...Array.from({length:6},one), tools.gate({})]);
		`);
		await vi.waitFor(() => expect(started).toBe(4));
		const progress = getMessageText(await expireWait(() => call("wait", {})));
		expect(progress).toContain("models.classify");
		expect(progress).not.toMatch(/scorer|private/);
		expect(progress.match(/task_\w+/g)).toEqual([task_id]);
		expect(getMessageText(await call("cancel", { task_id }))).toBe(`Task ${task_id} cancelled.`);
		expect({ started, stopped }).toEqual({ started: 4, stopped: 4 });
		expect(notices()).toHaveLength(0);
	});

	it("keeps each simultaneous child addressable, including a child created after yielding", async () => {
		await setup();
		const task_id = await background(`
			await tools.gate({});
			const run = n => tools.counter.run({count:n,interval_ms:0,pause_at:n});
			return (await Promise.all([run(1),run(2)])).map(v=>v.values);
		`);
		release.resolve();
		await vi.waitFor(() => expect(notices("task-input")).toHaveLength(2));
		await h.session.waitForIdle();
		const ids = notices("task-input").map((request) => {
			expect(request).toMatchObject({ details: { rootTaskId: task_id } });
			const child = getMessageText(request).match(/^Task (task_\w+) /)?.[1];
			if (!child) throw new Error("Missing child task ID");
			return child;
		});
		expect(new Set(ids).size).toBe(2);
		for (const child of ids) {
			expect(getMessageText(await call("wait", {}))).toContain(child);
			await call("counter__send", { task_id: child, input: "yes" });
		}
		expect(getMessageText(await finalNotice())).toContain("[[1],[1,2]]");
	});

	it("reports a running Bash child without revealing its output until the script returns it", async () => {
		await setup();
		const command = "echo early; while [ ! -f release ]; do sleep 0.03; done; echo late";
		const task_id = await background(
			`const r = await tools.bash({command:${JSON.stringify(command)}}); return r.output;`,
			"bash",
		);
		expect(h.session.getBackgroundTasks()).toMatchObject([{ tool: "codemode", taskId: task_id, inspectable: false }]);
		await vi.waitFor(() =>
			expect(
				h.eventsOfType("tool_execution_update").some((e) => getMessageText(e.partialResult).includes("early")),
			).toBe(true),
		);
		const progress = getMessageText(await expireWait(() => call("wait", {})));
		expect(progress).not.toContain("early");
		expect(progress).toContain(`${task_id} (codemode) running`);
		const child = progress.match(/bash \((task_\w+),/)?.[1];
		if (!child) throw new Error(progress);
		expect(child).not.toBe(task_id);
		writeFileSync(join(h.tempDir, "release"), "");
		expect(getMessageText(await finalNotice())).toContain("early\nlate\n");
	});
});

describe("Codemode output and store commits", () => {
	it("retains dropped receipt output and a rejected wait, spills large deltas, and preserves equal items", async () => {
		let reject = true;
		await setup((pi) => {
			pi.on("message_end", ({ message }) => {
				if (message.role === "toolResult" && message.toolName === "codemode") {
					return { message: { ...message, content: message.content.slice(0, 1) } };
				}
			});
			pi.on("tool_result", (event) => {
				if (event.toolName === "wait" && reject) {
					reject = false;
					return { isError: true, content: [{ type: "text", text: "wait rejected" }] };
				}
			});
		});
		await background(
			'// @options: {"max_output_tokens": 40}\ntext("x".repeat(1024)); text("twice"); await tools.gate({}); text("twice"); return "end";',
		);
		expect(getMessageText(getToolResult(h, "codemode"))).not.toContain("twice");
		const wait = () => call("wait", {});
		expect((await expireWait(wait)).isError).toBe(true);
		const text = getMessageText(await expireWait(wait));
		const path = text.match(/\[Full output: (.+)\]/)?.[1];
		if (!path) throw new Error(text);
		expect(readFileSync(path, "utf8")).toContain("x".repeat(1024));
		expect(text).toContain("twice");
		release.resolve();
		const final = getMessageText(await finalNotice());
		expect(final).toMatch(/twice\n==> text 2\/2 <==\nend$/);
		expect(final).not.toContain("truncated");
	});

	it("waits for the receipt commit, then sends only the remaining items and exception", async () => {
		let calls = 0;
		await setup((pi) => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "codemode") calls++;
			});
			pi.on("message_end", async ({ message }) => {
				if (message.role === "toolResult" && message.toolName === "codemode") {
					release.resolve();
					await setImmediate();
					expect(calls).toBe(0);
				}
			});
		});
		await background(
			'text("first-part"); store("discard", 1); await tools.gate({}); console.warn("second-part"); throw Error("broken");',
		);
		expect(getMessageText(getToolResult(h, "codemode"))).toContain("first-part");
		const final = getMessageText(await finalNotice());
		expect(final).toContain("second-part");
		expect(final).toContain("Script error:\nError: broken");
		expect(final).not.toContain("first-part");
		expect(calls).toBe(1);
		expect(store()).toEqual({});
	});

	it("normalizes receipt images without firing result hooks and delivers only four per progress batch", async () => {
		const normalize = vi.spyOn(imagePolicy, "normalizeToolResultImages");
		const hooks: string[] = [];
		await setup((pi) => {
			pi.on("tool_result", (event) => {
				hooks.push(event.toolName);
			});
		});
		await background(
			`for (let i = 0; i < 5; i++) image("data:image/png;base64,${pixel}"); text("after pictures"); await tools.gate({});`,
		);
		const receipt = getToolResult(h, "codemode");
		expect(receipt.content.filter((part) => part.type === "image")).toHaveLength(4);
		expect(getMessageText(receipt)).toContain("More output pending");
		expect(getMessageText(receipt)).not.toContain("after pictures");
		expect(
			normalize.mock.calls.some(([content]) => content.filter((part) => part.type === "image").length === 4),
		).toBe(true);
		expect(hooks).toEqual([]);
		const next = await expireWait(() => call("wait", {}));
		expect(next.content.filter((part) => part.type === "image")).toHaveLength(1);
		expect(getMessageText(next)).toContain("after pictures");
		release.resolve();
		const final = getMessageText(await finalNotice());
		expect(final).toContain("Script completed");
		expect(final).not.toMatch(/Output:|Image saved|after pictures/);
		expect(hooks).toEqual(["wait", "gate", "codemode"]);
	});

	it("commits a successful direct SDK script without an orphan receipt", async () => {
		await setup();
		const tool = h.session.agent.state.tools.find((t) => t.name === "codemode");
		if (!tool) throw new Error("Missing codemode");
		const result = await executeToolDirect(tool, { code: 'store("local", 1); return "done";' });
		expect(getMessageText(result)).toMatch(/\ndone$/);
		expect(store()).toEqual({ local: 1 });
		expect(notices()).toHaveLength(0);
	});

	it("commits deltas in delivery order and uses the launch snapshot, not a replacement of all keys", async () => {
		await setup();
		await background(
			'store("same", "A"); store("removed", undefined); await tools.gate({}); return [load("same"),load("later") ?? "missing"];',
		);
		await expireWait(() => call("wait", {}));
		expect(store()).toEqual({});
		await call("codemode", { code: 'store("same", "B"); store("later",1); store("removed",true);' });
		expect(store()).toEqual({ same: "B", later: 1, removed: true });
		release.resolve();
		expect(getMessageText(await finalNotice())).toContain('["A","missing"]');
		expect(store()).toEqual({ same: "A", later: 1 });
	});

	it("does not publish the store if the foreground tool result was rejected", async () => {
		await setup((pi) => {
			pi.on("tool_result", (event) => (event.toolName === "codemode" ? { isError: true } : undefined));
		});
		const result = await call("codemode", { code: 'store("unpublished", 1); return "ok";' });
		expect(result.isError).toBe(true);
		expect(store()).toEqual({});
	});

	it("keeps hidden writes pending until their receipt branch accepts the result", async () => {
		const finished = Promise.withResolvers<void>();
		await setup((pi) => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "codemode") finished.resolve();
			});
		});
		await background('store("origin", true); await tools.gate({}); return "origin";');
		const receipt = h.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult");
		if (!receipt?.parentId) throw new Error("Missing receipt");
		const [row] = h.session.getBackgroundTasks();
		await h.session.navigateTree(receipt.parentId);
		expect(h.session.getBackgroundTasks()).toEqual([]);
		expect(h.session.cancelBackgroundTask(row)).toBe(false);
		release.resolve();
		await finished.promise;
		await setImmediate();
		expect(notices()).toHaveLength(0);
		expect(store()).toEqual({});
		h.setResponses([fauxAssistantMessage("received")]);
		await h.session.navigateTree(receipt.id);
		await finalNotice();
		expect(store()).toEqual({ origin: true });
	});
});
