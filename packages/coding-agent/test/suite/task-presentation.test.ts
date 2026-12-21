// The same session deliveries must work with Pi's boxes and with just the optional compact layout.
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { getKeybindings, resetCapabilitiesCache, setCapabilities, setKeybindings, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { type CustomMessage, convertToLlm } from "../../src/core/messages.ts";
import { withTaskRenderers } from "../../src/core/tasks/renderer.ts";
import {
	inputPrefix,
	receiptHeading,
	resultHeading,
	type TaskReceipt,
	taskNotice,
	taskReceipt,
} from "../../src/core/tasks/transcript.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import type { ChatContainer } from "../../src/modes/interactive/components/chat-container.ts";
import { createTaskNoticeComponent } from "../../src/modes/interactive/components/task-notice.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { raceWithAbortSignal } from "../../src/utils/abort.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";
import { expireWait, text } from "./task-fixtures.ts";

const originalKeys = getKeybindings();
const ui = { requestRender() {} };
let h: Harness;
let mode: InteractiveMode | undefined;
let chat: ChatContainer;

async function setup(style: "native" | "compact", extra: ExtensionFactory[] = []) {
	initTheme("dark");
	const names = ["subagent", "bash", "codemode"];
	if (style === "compact") names.push("codex-ui");
	h = await createHarness({
		extensionFactories: [
			...builtInExtensions.filter((entry) => typeof entry !== "function" && names.includes(entry.name)),
			...extra,
		],
		settings: { quietStartup: true, compaction: { enabled: false }, retry: { enabled: false } },
	});
	h.session.agent.sessionId = h.session.sessionId;
	vi.stubEnv("PI_CODING_AGENT_DIR", h.tempDir);
	const runtime = new AgentSessionRuntime(
		h.session,
		{
			cwd: h.tempDir,
			agentDir: h.tempDir,
			modelRuntime: h.session.modelRuntime,
			settingsManager: h.settingsManager,
			resourceLoader: h.session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("Unexpected session replacement");
		},
	);
	const terminal = new VirtualTerminal(120, 40);
	mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
	await mode.init();
	chat = Reflect.get(mode, "chatContainer") as ChatContainer;
	h.session.setActiveToolsByName([...h.session.getActiveToolNames(), "subagent", "bash", "codemode"]);
	return terminal;
}

afterEach(async () => {
	vi.useRealTimers();
	mode?.stop();
	mode = undefined;
	await h.session.beginShutdown();
	h.cleanup();
	resetCapabilitiesCache();
	setKeybindings(originalKeys);
});

function shown() {
	return chat
		.render(120)
		.map((line) => stripAnsi(line).trimEnd())
		.join("\n");
}

function replay() {
	chat.clear();
	mode!.renderInitialMessages();
	return shown();
}

async function batch(...calls: ToolCall[]) {
	h.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
	await h.session.prompt("run");
}

describe.each(["native", "compact"] as const)("%s task transcript", (style) => {
	it("shows the assignment, live instruction, wake and a single answer in order, including on replay", async () => {
		await setup(style);
		const gate = Promise.withResolvers<void>();
		let turn = 0;
		const respond: FauxResponseFactory = async (_ctx, options) => {
			if (options?.sessionId !== h.session.sessionId) {
				await gate.promise;
				return fauxAssistantMessage("child report");
			}
			switch (++turn) {
				case 1:
					return fauxAssistantMessage(fauxToolCall("subagent", { prompt: "inspect environment" }), {
						stopReason: "toolUse",
					});
				case 2: {
					const result = getToolResult(h, "subagent");
					const { taskId } = taskReceipt(result.details, result.content[0])!;
					return fauxAssistantMessage(
						fauxToolCall("subagent", { task_id: taskId, prompt: "also inspect version" }),
						{ stopReason: "toolUse" },
					);
				}
				case 3:
					return fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" });
				default:
					return fauxAssistantMessage("parent report");
			}
		};
		h.setResponses(Array.from({ length: 10 }, () => respond));
		h.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") gate.resolve();
		});
		try {
			await h.session.prompt("delegate");
		} finally {
			gate.resolve();
		}
		await h.session.waitForIdle();
		const live = shown();
		expect(live).toMatch(
			/subagent +inspect environment.*background · task_\w+.*also inspect version.*Message queued.*wait.*notification received.*subagent completed.*child report/is,
		);
		expect(live.match(/child report/g)).toHaveLength(1);
		expect(live.match(/background ·/g)).toHaveLength(1);
		expect(live).not.toMatch(
			/Tool calls: 0|\[task-result\]|tool output follows|<task-notification|Result will arrive automatically/,
		);
		if (style === "compact") expect(live).toContain("• wait · notification received\n • subagent completed");
		else expect(live).not.toContain("↗");
		expect(replay()).toEqual(live);
		const model = convertToLlm(h.session.messages).map(getMessageText).join("\n");
		expect(model).toContain("Tool calls: 0");
		expect(model).toContain("Notification available.");
		expect(model).toMatch(
			/<task-notification type="result" task_id="task_\w+" tool="subagent" status="completed">\nTask .*tool output follows\nchild report\n<\/task-notification>/,
		);
	});

	it("routes multi-task timeouts to their own progress renderers and confirms cancellation once", async () => {
		const ids: string[] = [];
		const jobs: ExtensionFactory = (pi) => {
			for (const name of ["alpha", "beta"]) {
				pi.registerTool({
					name,
					label: name,
					description: name,
					parameters: Type.Object({}),
					...withTaskRenderers({
						renderCall: () => new Text(name, 0, 0),
						renderOutput: () => new Text("unexpected result", 0, 0),
						renderProgress: (result) => new Text(`${name}: ${result.details} ${getMessageText(result)}`, 0, 0),
					}),
					execute: (_args, { tasks }) =>
						tasks.run({ yieldMs: 0 }, ({ signal, taskId }) => {
							ids.push(taskId);
							let n = 0;
							return {
								done: new Promise<string>((_, reject) =>
									signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
								),
								progress: () => ({ ...text(`${name}-${n}`), details: n, accept: () => n++ }),
								finish: text,
							};
						}),
				});
			}
		};
		await setup(style, [jobs]);
		await batch(fauxToolCall("alpha", {}), fauxToolCall("beta", {}));
		await expireWait(() => batch(fauxToolCall("wait", {})));
		expect(h.session.runningBackgroundTaskCount).toBe(2);
		await batch(...ids.map((task_id) => fauxToolCall("cancel", { task_id })));
		const live = shown();
		expect(live).toContain("wait");
		expect(live).not.toMatch(/wait (?:\d+s|wait_ms)/);
		expect(live).toContain("timed out · 2 running");
		for (const name of ["alpha", "beta"]) {
			expect(live).toContain(`${name}: 0 ${name}-0`);
			expect(live).toContain(`${name}: 1 ${name}-1`);
		}
		expect(live.match(/cancelled/g)).toHaveLength(2);
		expect(live).not.toContain("unexpected result");
		expect(replay()).toBe(live);
	});

	it("uses the accepted error body, not the draft or the completed status alone", async () => {
		await setup(style, [
			(pi) => {
				pi.on("message_end", ({ message }) => {
					if (message.role === "toolResult" && message.toolName === "subagent") {
						return {
							message: { ...message, content: [message.content[0], ...text("replaced progress").content] },
						};
					}
					if (
						message.role === "custom" &&
						message.customType === "task-result" &&
						typeof message.content !== "string"
					) {
						return { message: { ...message, content: [message.content[0], ...text("redacted error").content] } };
					}
				});
			},
		]);
		let sent = false;
		const respond: FauxResponseFactory = (_ctx, options) => {
			if (options?.sessionId !== h.session.sessionId)
				return fauxAssistantMessage("partial", { stopReason: "length" });
			if (sent) return fauxAssistantMessage("done");
			sent = true;
			return fauxAssistantMessage(fauxToolCall("subagent", { prompt: "review" }), { stopReason: "toolUse" });
		};
		h.setResponses(Array.from({ length: 6 }, () => respond));
		await h.session.prompt("delegate");
		await vi.waitFor(() => expect(shown()).toContain("redacted error"));
		await h.session.waitForIdle();
		const live = shown();
		expect(live).toContain("replaced progress");
		expect(live).toContain("subagent failed");
		expect(live).not.toMatch(/output limit|tool error follows|\[task-result\]/);
		expect(replay()).toBe(live);
	});

	it("updates the footer on receipt, cancellation and completion without waiting for result delivery", async () => {
		const job = Promise.withResolvers<string>();
		const deliver = Promise.withResolvers<void>();
		let countAtDraft: number | undefined;
		const terminal = await setup(style, [
			(pi) => {
				pi.registerTool({
					name: "job",
					label: "Job",
					description: "Job",
					parameters: Type.Object({}),
					execute: (_args, { tasks }) =>
						tasks.run({ yieldMs: 0 }, ({ signal }) => ({
							done: raceWithAbortSignal(job.promise, signal),
							finish: text,
						})),
				});
				pi.on("message_end", ({ message }) => {
					if (message.role === "toolResult" && message.toolName === "job") {
						countAtDraft ??= h.session.runningBackgroundTaskCount;
					}
				});
				pi.on("tool_result", async ({ toolName, isError }) => {
					if (toolName === "job" && !isError) await deliver.promise;
				});
			},
		]);
		try {
			await batch(fauxToolCall("job", {}), fauxToolCall("job", {}));
			expect(countAtDraft).toBe(0);
			await vi.waitFor(async () =>
				expect((await terminal.flushAndGetViewport()).at(-2)).toMatch(/2 background tasks$/),
			);
			const result = getToolResult(h, "job");
			const { taskId } = taskReceipt(result.details, result.content[0])!;
			await batch(fauxToolCall("cancel", { task_id: taskId }));
			await vi.waitFor(async () =>
				expect((await terminal.flushAndGetViewport()).at(-2)).toMatch(/1 background task$/),
			);
			const leaf = h.sessionManager.getLeafId();
			h.setResponses([fauxAssistantMessage("received")]);
			job.resolve("finished");
			await vi.waitFor(async () =>
				expect((await terminal.flushAndGetViewport()).at(-2)).not.toContain("background task"),
			);
			expect(h.sessionManager.getLeafId()).toBe(leaf);
		} finally {
			job.resolve("finished");
			deliver.resolve();
		}
		await vi.waitFor(() => expect(shown()).toContain("job completed"));
		await h.session.waitForIdle();
	});
});

describe("task rendering boundaries", () => {
	it.each(["bash", "codemode"])(
		"stops %s's live timer on yield and uses its body renderer on a late result",
		async (name) => {
			await setup("native");
			vi.useFakeTimers();
			const tool = h.session.getToolDefinition(name)!;
			const args = name === "bash" ? { command: "sleep 40" } : { code: "return 42" };
			const row = new ToolExecutionComponent(name, "call", args, {}, tool, ui, h.tempDir);
			const baseline = vi.getTimerCount();
			row.markExecutionStarted();
			row.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
			expect(vi.getTimerCount()).toBe(baseline + 1);
			const receipt: TaskReceipt = {
				kind: "task-receipt",
				taskId: "T1",
				status: "running",
				tool: name,
				elapsedMs: 30_000,
			};
			row.updateResult({
				content: text(receiptHeading(receipt)).content,
				details: receipt,
				isError: false,
				durationMs: 30_000,
			});
			expect(vi.getTimerCount()).toBe(baseline);
			const view = stripAnsi(row.render(120).join("\n"));
			expect(view).toContain("background · T1");
			expect(view).not.toMatch(/Took|Elapsed/);
			const message: CustomMessage = {
				role: "custom",
				customType: "task-result",
				timestamp: 1,
				display: true,
				content: [
					...text(resultHeading("T1", name, "completed")).content,
					...(name === "codemode" ? text("Script completed\nWall time 40.0 seconds\nOutput:\n").content : []),
					...text("answer").content,
				],
				details: {
					toolCallId: "call",
					taskId: "T1",
					tool: name,
					status: "completed",
					elapsedMs: 40_000,
					result:
						name === "bash"
							? { fullOutputPath: "/tmp/log" }
							: { calls: [{ name: "read", args: "file", status: "ok" }] },
				},
			};
			const final = createTaskNoticeComponent(taskNotice(message)!, tool, {}, ui, h.tempDir);
			const answer = stripAnsi(final.render(120).join("\n"));
			expect(answer).toContain("40.0s");
			expect(answer).toContain("answer");
			expect(answer).toContain(name === "bash" ? "Full output: /tmp/log" : "read file");
			expect(answer).not.toMatch(/Took|Script completed|sleep 40|return 42/);
			expect(vi.getTimerCount()).toBe(baseline);
		},
	);

	it("distinguishes input, cancellation and unknown bodies without parsing XML or losing images", async () => {
		await setup("compact");
		const details = { toolCallId: "call", taskId: "T2", tool: "job", rootTaskId: "T1" };
		const input: CustomMessage = {
			role: "custom",
			customType: "task-input",
			display: true,
			timestamp: 1,
			content: `${inputPrefix("T2", "job", "T1")}Continue?`,
			details,
		};
		const renderers = h.session.extensionRunner.resolveToolRenderers("job", () => undefined);
		chat.addChild(createTaskNoticeComponent(taskNotice(input)!, renderers, {}, ui, h.tempDir));
		expect(shown()).toMatch(/\? job needs input · T2 · root T1\s+Continue\?/);
		expect(taskNotice({ ...input, content: "replacement" })).toBeUndefined();
		const cancel: CustomMessage = {
			...input,
			customType: "task-result",
			details: { ...details, status: "cancelled", elapsedMs: 0, isError: true },
			content: text(resultHeading("T2", "job", "cancelled", true)).content,
		};
		chat.addChild(createTaskNoticeComponent(taskNotice(cancel)!, renderers, {}, ui, h.tempDir));
		expect(shown()).toContain("⊘ job cancelled");
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		const result: CustomMessage = {
			...cancel,
			details: { ...details, status: "completed", elapsedMs: 100 },
			content: [
				...text(resultHeading("T2", "job", "completed")).content,
				...text("<task-notification>literal</task-notification>").content,
				{ type: "image", mimeType: "image/png", data },
			],
		};
		const final = createTaskNoticeComponent(taskNotice(result)!, renderers, {}, ui, h.tempDir);
		chat.addChild(final);
		expect(shown()).toContain("<task-notification>literal</task-notification>");
		expect(
			chat
				.render(120)
				.join("")
				.match(/\x1b_G/g),
		).toHaveLength(1);
		final.setShowImages(false);
		expect(shown()).toContain("image/png");
		expect(taskNotice({ ...result, content: text("replacement").content })).toBeUndefined();
	});
});
