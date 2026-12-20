// Local operator controls use the same jobs as the faux model, never a synthetic tool call.
import { setImmediate } from "node:timers/promises";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type ToolCall,
} from "@earendil-works/pi-ai";
import {
	type Container,
	getKeybindings,
	resetCapabilitiesCache,
	setKeybindings,
	type TuiAltScreen,
	type TuiMainScreen,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { sessionEntryToContextMessages } from "../../src/core/session-manager.ts";
import { BUILTIN_SLASH_COMMANDS } from "../../src/core/slash-commands.ts";
import type { TaskStarter } from "../../src/core/tasks/runtime.ts";
import { taskNotice } from "../../src/core/tasks/transcript.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";
import { text } from "./task-fixtures.ts";

const originalKeys = getKeybindings();
let h: Harness;
let mode: InteractiveMode | undefined;
let request: ToolCall[] | undefined;
let view: {
	renderer: TuiAltScreen | TuiMainScreen;
	editorContainer: Container;
	defaultEditor: { onSubmit(text: string): void };
	resetExtensionUI(): void;
};
const esc = "\x1b";
const enter = "\r";
const right = "\x1b[C";
const left = "\x1b[D";
const down = "\x1b[B";
const up = "\x1b[A";

async function setup(
	options: {
		child?: FauxResponseFactory;
		extra?: ExtensionFactory[];
		compact?: boolean;
		tui?: "regular" | "fullscreen";
	} = {},
) {
	request = undefined;
	const names = options.compact ? ["subagent", "codex-ui"] : ["subagent"];
	h = await createHarness({
		models: [{ id: "reviewer", reasoning: true }],
		settings: { quietStartup: true, retry: { enabled: false }, compaction: { enabled: false } },
		extensionFactories: [
			...builtInExtensions.filter((entry) => typeof entry !== "function" && names.includes(entry.name)),
			...(options.extra ?? []),
		],
	});
	const { session, tempDir, settingsManager } = h;
	session.agent.sessionId = session.sessionId;
	session.setThinkingLevel("high");
	const respond: FauxResponseFactory = (context, opts, state, model) => {
		if (opts?.sessionId !== session.sessionId) {
			if (!options.child) throw new Error("Unexpected delegation");
			return options.child(context, opts, state, model);
		}
		const calls = request;
		request = undefined;
		return calls ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage("parent reply");
	};
	h.setResponses(Array.from({ length: 100 }, () => respond));
	if (options.tui) {
		vi.stubEnv(ENV_AGENT_DIR, tempDir);
		initTheme("dark");
		const runtime = new AgentSessionRuntime(
			session,
			{
				cwd: tempDir,
				agentDir: tempDir,
				settingsManager,
				resourceLoader: session.resourceLoader,
				modelRuntime: session.modelRuntime,
				diagnostics: [],
			},
			async () => {
				throw new Error("Unexpected session replacement");
			},
		);
		mode = new InteractiveMode(runtime, { terminal: new VirtualTerminal(120, 36), tuiMode: options.tui });
		view = mode as unknown as typeof view;
		await mode.init();
	} else await session.bindExtensions({});
	session.setActiveToolsByName(session.getAllTools().map(({ name }) => name));
}

afterEach(async () => {
	mode?.stop("resume-hint");
	mode = undefined;
	await h.session.beginShutdown();
	h.cleanup();
	vi.restoreAllMocks();
	setKeybindings(originalKeys);
	resetCapabilitiesCache();
});

async function batch(...calls: ToolCall[]) {
	request = calls;
	await h.session.prompt("private parent prompt");
	return getToolResult(h, calls.at(-1)!.name);
}

function noticeTexts() {
	return h.session.messages
		.filter((message) => message.role === "custom" && message.customType === "task-result")
		.map(getMessageText);
}

async function delivered(count: number) {
	await vi.waitFor(() => expect(noticeTexts()).toHaveLength(count), { interval: 5 });
	await h.session.waitForIdle();
}

function register(name: string, start: TaskStarter<string>): ExtensionFactory {
	return (pi) =>
		pi.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: (_args, { tasks }) => tasks.run({ yieldMs: 0 }, start),
		});
}

function input(...keys: string[]) {
	for (const key of keys) view.editorContainer.children[0].handleInput!(key);
}

function panel(width = 120) {
	return stripAnsi(view.editorContainer.render(width).join("\n"));
}

function screen() {
	const { renderer } = view;
	renderer.renderNow();
	return stripAnsi((renderer.mode === "fullscreen" ? renderer.getScreenLines() : renderer.render(120)).join("\n"));
}

describe("/tasks selector", () => {
	it("stays out of the transcript, filters the live list and only cancels the selected run", async () => {
		const finished = Promise.withResolvers<string>();
		const sample = vi.fn(() => text("not a title"));
		const jobs = ["bash", "codemode"].map((name) =>
			register(name, ({ signal }) => ({
				view: { title: `${name} title\n\x1b[31m色\x1b[0m${"长".repeat(120)}` },
				done: raceWithAbortSignal(finished.promise, signal),
				progress: sample,
				finish: text,
			})),
		);
		await setup({ tui: "fullscreen", extra: jobs });
		expect(BUILTIN_SLASH_COMMANDS.map((item) => item.name)).toContain("tasks");
		view.defaultEditor.onSubmit("/tasks");
		expect(panel()).toContain("No background tasks");
		await batch(fauxToolCall("bash", {}), fauxToolCall("codemode", {}));
		const leaf = h.sessionManager.getLeafId();
		expect(panel()).toMatch(/\[All 2\].*bash 1.*codemode 1/);
		expect(panel()).not.toContain("enter view");
		expect(
			panel()
				.split("\n")
				.filter((line) => line.includes("title")),
		).toHaveLength(2);
		for (const width of [1, 15, 28, 41, 78, 120]) {
			for (const line of view.editorContainer.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				expect(line).not.toMatch(/[\r\n]/);
			}
		}
		input(right, enter);
		expect(panel()).toMatch(/\[bash 1\]/);
		expect(panel()).not.toContain("codemode title");
		input(right, enter);
		expect(panel()).toContain("[codemode 1]");
		input(left, left, down, up, down);
		expect(panel()).toMatch(/› .*codemode title/);
		expect(sample).toHaveBeenCalledTimes(2);
		expect(h.sessionManager.getLeafId()).toBe(leaf);
		setKeybindings(new KeybindingsManager({ "app.tasks.cancel": "z" }));
		input("x");
		expect(h.session.runningBackgroundTaskCount).toBe(2);
		expect(panel()).toContain("z cancel");
		input("z", "z");
		expect(h.session.runningBackgroundTaskCount).toBe(1);
		await delivered(1);
		expect(panel()).toMatch(/› .*codemode title.*cancelled/);
		expect(panel()).not.toContain("z cancel");
		expect(noticeTexts()[0]).toMatch(/\(codemode\) cancelled by user\.$/);
		expect(screen()).toContain("codemode cancelled by user");
		expect(
			getMessageText(convertToLlm(h.session.messages).find((m) => getMessageText(m).includes("cancelled by user"))),
		).toContain('status="cancelled"');
		finished.resolve("job complete");
		await delivered(2);
		expect(panel()).toContain("0 running · 1 completed · 1 cancelled");
		expect(panel()).toMatch(/› .*codemode title.*cancelled/);
		input(esc);
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		expect(h.eventsOfType("tool_execution_start").map((e) => e.toolName)).toEqual(["bash", "codemode"]);
	});

	it("keeps tabs stable as running jobs move above results and detaches the tool's viewer on every exit", async () => {
		const first = Promise.withResolvers<string>();
		const second = Promise.withResolvers<string>();
		const detach = vi.fn();
		const subscribe = vi.fn(() => detach);
		await setup({
			tui: "fullscreen",
			extra: [
				register("alpha", ({ signal }) => ({ done: raceWithAbortSignal(first.promise, signal), finish: text })),
				register("beta", ({ signal }) => ({
					view: { title: "preview", inspect: () => ({ kind: "session", entries: [], subscribe }) },
					done: raceWithAbortSignal(second.promise, signal),
					finish: text,
				})),
			],
		});
		await batch(fauxToolCall("alpha", {}), fauxToolCall("beta", {}));
		view.defaultEditor.onSubmit("/tasks");
		input(right);
		first.resolve("first");
		await delivered(1);
		expect(panel()).toMatch(/\[alpha 1\].*beta 1/);
		input(right);
		expect(panel()).toContain("[beta 1]");
		expect(subscribe).not.toHaveBeenCalled();
		input(enter);
		expect(panel(25)).toContain("x cancel · esc back");
		input(esc);
		expect(detach).toHaveBeenCalledTimes(1);
		input(enter);
		view.resetExtensionUI();
		expect(detach).toHaveBeenCalledTimes(2);
		view.defaultEditor.onSubmit("/tasks");
		input(enter);
		second.resolve("second");
		await delivered(2);
		expect(panel()).toContain("read-only");
		expect(detach).toHaveBeenCalledTimes(3);
		input(esc, esc);
		expect(subscribe).toHaveBeenCalledTimes(3);
		expect(detach).toHaveBeenCalledTimes(3);
	});

	it.each(["fullscreen", "regular"] as const)(
		"keeps a live child transcript separate from the %s parent and replays it when finished",
		async (tui) => {
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			let turn = 0;
			await setup({
				tui,
				compact: tui === "fullscreen",
				child: async (_context, opts) => {
					if (turn++ === 0)
						return fauxAssistantMessage([fauxText("child private progress"), fauxToolCall("lookup", {})], {
							stopReason: "toolUse",
						});
					started.resolve();
					await raceWithAbortSignal(gate.promise, opts?.signal);
					return fauxAssistantMessage("final public answer");
				},
				extra: [
					(pi) =>
						pi.registerTool({
							name: "lookup",
							label: "lookup",
							description: "test",
							parameters: Type.Object({}),
							execute: async () => text("child-only result"),
						}),
				],
			});
			await batch(fauxToolCall("subagent", { prompt: "inspect settings" }));
			await started.promise;
			view.defaultEditor.onSubmit("/tasks");
			input(right);
			expect(panel()).toMatch(/\[subagent 1\][\s\S]*inspect settings .*reviewer · high · 1 tool.*running/);
			expect(panel()).toContain("enter view");
			input(enter);
			expect(screen()).toContain("read-only");
			expect(screen()).toContain("child private progress");
			expect(screen()).toContain("child-only result");
			expect(screen()).not.toContain("private parent prompt");
			input("\x0f", "\x14", "a");
			expect(h.session.getBackgroundTasks()[0].status).toBe("running");
			await h.session.prompt("parent still working");
			expect(screen()).not.toContain("parent still working");
			gate.resolve();
			await delivered(1);
			expect(screen().match(/final public answer/g)).toHaveLength(1);
			expect(screen()).toContain("read-only");
			expect(panel()).toContain("completed");
			expect(panel()).not.toContain("x cancel");
			input(esc);
			expect(panel()).toContain("[subagent 1]");
			expect(screen()).toContain("parent still working");
			expect(screen()).not.toContain("child-only result");
			input(enter);
			expect(screen()).toContain("child-only result");
			expect(screen()).toContain("final public answer");
			view.resetExtensionUI();
			expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
			expect(screen()).toContain("parent still working");
			expect(screen()).not.toContain("child-only result");
			expect(convertToLlm(h.session.messages).map(getMessageText).join("\n")).not.toMatch(
				/child private|child-only|read-only|\/tasks/,
			);
		},
	);

	it("keeps a stopped transcript for viewing without replacing the previous success or granting actions on a subsequent run", async () => {
		const seen: string[][] = [];
		const gate = Promise.withResolvers<void>();
		await setup({
			tui: "fullscreen",
			child: async ({ messages }, opts) => {
				seen.push(messages.filter((m) => m.role === "user").map(getMessageText));
				if (seen.length === 2 || seen.length === 3) await raceWithAbortSignal(gate.promise, opts?.signal);
				return fauxAssistantMessage("answer");
			},
		});
		await batch(fauxToolCall("subagent", { prompt: "one" }));
		await delivered(1);
		const [first] = h.session.getBackgroundTasks();
		await batch(fauxToolCall("subagent", { prompt: "two", task_id: first.taskId }));
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		view.defaultEditor.onSubmit("/tasks");
		input(enter, "x");
		await delivered(2);
		expect(noticeTexts()[1]).toContain("cancelled by user");
		expect(screen()).toMatch(/two[\s\S]*cancelled/);
		const [second] = h.session.getBackgroundTasks();
		const archived = h.session.inspectBackgroundTask(second)!;
		expect(archived.subscribe).toBeUndefined();
		expect(archived.entries.flatMap(sessionEntryToContextMessages).map(getMessageText)).toContain("two");
		await batch(fauxToolCall("subagent", { prompt: "three", task_id: first.taskId }));
		await vi.waitFor(() => expect(seen).toHaveLength(3));
		expect(seen[2]).toEqual(["one", "three"]);
		expect(h.session.cancelBackgroundTask(second)).toBe(false);
		expect(h.session.inspectBackgroundTask(first)).toBeUndefined();
		expect(h.session.getBackgroundTasks()).toMatchObject([
			{ taskId: first.taskId, status: "running", title: "three" },
		]);
		expect(panel()).not.toContain("read-only");
		const leaf = h.sessionManager.getLeafId()!;
		input(enter);
		expect(screen()).toContain("three");
		await h.session.navigateTree(first.receiptId);
		expect(panel()).toContain("No background tasks");
		expect(screen()).not.toContain("read-only");
		await h.session.navigateTree(leaf);
		expect(panel()).toContain("three");
		gate.resolve();
		await delivered(3);
	});
});

describe("operator cancellation", () => {
	it.each(["waiting", "paused"])("delivers the cancellation exactly once when the parent is %s", async (state) => {
		const done = Promise.withResolvers<string>();
		const waiting = Promise.withResolvers<void>();
		await setup({
			tui: "fullscreen",
			extra: [
				register("job", ({ signal }) => ({ done: raceWithAbortSignal(done.promise, signal), finish: text })),
				(pi) => {
					pi.on("tool_call", ({ toolName }) => {
						if (toolName === "wait") waiting.resolve();
					});
				},
			],
		});
		await batch(fauxToolCall("job", {}));
		const [row] = h.session.getBackgroundTasks();
		const wait = state === "waiting" ? batch(fauxToolCall("wait", { wait_ms: 5000 })) : undefined;
		if (wait) {
			await waiting.promise;
			await setImmediate();
		} else await h.session.abort();
		const calls = h.faux.state.callCount;
		view.defaultEditor.onSubmit("/tasks");
		input("x");
		if (wait) expect(getMessageText(await wait)).toBe("Notification available.");
		else {
			await setImmediate();
			expect(panel()).toContain("cancelled");
			expect(h.faux.state.callCount).toBe(calls);
			expect(noticeTexts()).toEqual([]);
			await h.session.prompt("resume");
		}
		await delivered(1);
		expect(noticeTexts()).toEqual([`Task ${row.taskId} (job) cancelled by user.`]);
		expect(h.eventsOfType("tool_execution_start").some((event) => event.toolName === "cancel")).toBe(false);
	});

	it.each(["user", "model", "user with rejected confirmation"] as const)(
		"keeps the first source when both request cancellation: %s first",
		async (first) => {
			const cleanup = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			let stopped = 0;
			await setup({
				extra: [
					register("job", ({ signal }) => ({
						done: new Promise<string>((_, reject) =>
							signal.addEventListener(
								"abort",
								() => {
									stopped++;
									void cleanup.promise.then(() => reject(signal.reason));
								},
								{ once: true },
							),
						),
						finish: text,
					})),
					(pi) => {
						pi.on("tool_call", ({ toolName }) => {
							if (toolName === "cancel") entered.resolve();
						});
						pi.on("message_end", ({ message }) => {
							if (
								first === "user with rejected confirmation" &&
								message.role === "toolResult" &&
								message.toolName === "cancel"
							) {
								return { message: { ...message, content: text("confirmation removed").content } };
							}
						});
					},
				],
			});
			await batch(fauxToolCall("job", {}));
			const [row] = h.session.getBackgroundTasks();
			if (first !== "model") expect(h.session.cancelBackgroundTask(row)).toBe(true);
			const pending = batch(fauxToolCall("cancel", { task_id: row.taskId }));
			try {
				await entered.promise;
				await vi.waitFor(() => expect(stopped).toBe(1));
				expect(h.session.getBackgroundTasks()[0].status).toBe("stopping");
				expect(h.session.cancelBackgroundTask(row)).toBe(false);
				expect(noticeTexts()).toEqual([]);
			} finally {
				cleanup.resolve();
			}
			const result = getMessageText(await pending);
			await h.session.waitForIdle();
			if (first === "user with rejected confirmation") {
				expect(result).toBe("confirmation removed");
				expect(noticeTexts()).toEqual([`Task ${row.taskId} (job) cancelled by user.`]);
			} else {
				expect(result).toBe(`Task ${row.taskId} ${first === "model" ? "cancelled" : "already cancelled by user"}.`);
				expect(noticeTexts()).toEqual([]);
			}
			expect(stopped).toBe(1);
		},
	);

	it.each(["completed", "failed", "cancelled"])(
		"announces the actual %s outcome, not an unconfirmed stop request",
		async (outcome) => {
			const done = Promise.withResolvers<string>();
			let reason: unknown;
			await setup({
				extra: [
					register("job", ({ signal }) => {
						signal.addEventListener("abort", () => {
							reason = signal.reason;
						});
						return { done: done.promise, finish: text };
					}),
				],
			});
			await batch(fauxToolCall("job", {}));
			const [row] = h.session.getBackgroundTasks();
			expect(h.session.cancelBackgroundTask(row)).toBe(true);
			expect(noticeTexts()).toEqual([]);
			if (outcome === "completed") done.resolve("beat the signal");
			else done.reject(outcome === "failed" ? new Error("cleanup failed") : reason);
			await delivered(1);
			const notice = h.session.messages.find(
				(message) => message.role === "custom" && message.customType === "task-result",
			);
			if (notice?.role !== "custom") throw new Error("Expected a task notice");
			expect(notice.details).toMatchObject({ status: outcome });
			if (outcome === "cancelled") {
				expect(taskNotice(notice)).toMatchObject({ kind: "cancelled", cancelledByUser: true });
				expect(noticeTexts()).toEqual([`Task ${row.taskId} (job) cancelled by user.`]);
				expect(taskNotice({ ...notice, content: "replacement" })).toBeUndefined();
			} else {
				expect(noticeTexts()[0]).toContain(outcome === "completed" ? "beat the signal" : "cleanup failed");
				expect(noticeTexts()[0]).not.toContain("cancelled by user");
				expect(notice.details).not.toHaveProperty("cancelledByUser");
			}
		},
	);
});
