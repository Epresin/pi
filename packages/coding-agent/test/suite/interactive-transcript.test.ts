// Drive the real chat subscriber and render into memory, without starting an interactive terminal.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Container, getKeybindings, setKeybindings, Text, type TuiAltScreen } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { ExploringGroupComponent } from "../../src/modes/interactive/components/exploring-group.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { userMsg } from "../utilities.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const originalBindings = getKeybindings();
let harness: Harness;
let mode: InteractiveMode;

afterEach(() => {
	vi.restoreAllMocks();
	mode.stop("resume-hint");
	harness.cleanup();
	setKeybindings(originalBindings);
	vi.unstubAllEnvs();
});

async function setup(options: HarnessOptions = {}) {
	harness = await createHarness(options);
	vi.stubEnv("PI_CODING_AGENT_DIR", harness.tempDir);
	initTheme("codex");
	const { session, tempDir, settingsManager, sessionManager } = harness;
	const runtime = new AgentSessionRuntime(
		session,
		{
			cwd: tempDir,
			agentDir: tempDir,
			modelRuntime: session.modelRuntime,
			settingsManager,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("This test never replaces the session");
		},
	);
	mode = new InteractiveMode(runtime, { terminal: new VirtualTerminal(), tuiMode: "fullscreen" });
	// Bypass startup (tool downloads, terminal input and signal handlers), not message delivery.
	const view = mode as unknown as {
		isInitialized: boolean;
		chatContainer: Container;
		footerContainer: Container;
		editorContainer: Container;
		defaultEditor: { onSubmit?: (text: string) => void };
		setupEditorSubmitHandler(): void;
		renderer: TuiAltScreen;
		subscribeToAgent(): void;
		rebuildChatFromMessages(): void;
		trimTranscript(): void;
	};
	view.isInitialized = true;
	view.subscribeToAgent();
	const text = () => stripAnsi(view.chatContainer.render(120).join("\n"));
	return { view, sessionManager, session, text };
}

describe("interactive transcript", () => {
	it("shows receipts, tracks running tasks and handles /tasks locally", async () => {
		const release = Promise.withResolvers<void>();
		const renderResult = vi.fn(() => new Text("tool-specific result", 0, 0));
		const { session, text, view } = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "job",
						label: "job",
						description: "Run a job",
						parameters: Type.Object({ name: Type.String() }),
						background: { mode: "always" },
						backgroundLabel: ({ name }) => name,
						renderCall: ({ name }) => new Text(`Job: ${name}`, 0, 0),
						renderResult,
						async execute(_id, { name }, signal) {
							if (name === "first") await release.promise;
							else await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
							return { content: [{ type: "text", text: `finished ${name}` }], details: {} };
						},
					});
				},
			],
		});
		view.setupEditorSubmitHandler();
		const submit = view.defaultEditor.onSubmit!;
		const footer = () => stripAnsi(view.footerContainer.render(120).join("\n"));
		await submit("/tasks");
		expect(text()).toContain("No background tasks");
		expect(footer()).not.toContain("/tasks");
		const first = fauxToolCall("job", { name: "first" });
		const second = fauxToolCall("job", { name: "second" });
		harness.setResponses([
			fauxAssistantMessage([first, second], { stopReason: "toolUse" }),
			fauxAssistantMessage("jobs started"),
			fauxAssistantMessage("completion received"),
			fauxAssistantMessage("cancellation received"),
		]);
		await session.prompt("start jobs");
		const tasks = session.getBackgroundTasks();
		const firstId = tasks.find((task) => task.toolCallId === first.id)!.id;
		const secondId = tasks.find((task) => task.toolCallId === second.id)!.id;
		expect(footer()).toContain("2 running (/tasks)");
		expect(text()).toContain("Job: first");
		expect(text()).toContain(firstId);
		view.rebuildChatFromMessages();
		expect(text()).toContain("Job: second");
		expect(text()).toContain(secondId);
		expect(renderResult).not.toHaveBeenCalled();

		const panel = () => stripAnsi(view.editorContainer.render(120).join("\n"));
		await submit("/tasks");
		const selector = view.editorContainer.children[0];
		expect(panel()).toContain(firstId);
		expect(panel()).toContain(secondId);
		expect(panel()).toContain("x cancel");
		expect(panel()).not.toContain("/tasks cancel");
		release.resolve();
		await vi.waitFor(() => expect(text()).toContain("completion received"));
		expect(text()).toContain("finished first");
		expect(footer()).toContain("1 running (/tasks)");
		expect(panel()).toMatch(/job +completed .*first/);
		expect(panel().indexOf(secondId)).toBeLessThan(panel().indexOf(firstId));
		// The completed selection moved down. Cancelling must not hit its replacement.
		selector.handleInput!("x");
		expect(session.getBackgroundTasks().find((task) => task.id === secondId)?.status).toBe("running");
		selector.handleInput!("\x1b[A");
		selector.handleInput!("x");
		await vi.waitFor(() => expect(text()).toContain("cancellation received"));
		expect(footer()).not.toContain("/tasks");
		expect(panel()).toMatch(/job +cancelled .*second/);
		selector.handleInput!("\x1b");
		expect(view.editorContainer.children[0]).toBe(view.defaultEditor);
		await submit(`/tasks cancel ${secondId}`);
		expect(text()).toContain("Usage: /tasks");
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("keeps pre-compaction history in the UI but not in the next request, including after rebuild", async () => {
		const { session, text, view } = await setup({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "short checkpoint",
							tokensBefore: preparation.tokensBefore,
							firstKeptEntryId: preparation.firstKeptEntryId,
						},
					}));
				},
			],
		});
		mode.renderInitialMessages();
		let request = "";
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			(context) => {
				request = context.messages.map(getMessageText).join("\n");
				return fauxAssistantMessage("second reply");
			},
		]);
		await session.prompt("original question");
		const original = view.chatContainer.children[0];
		await session.compact();
		expect(view.chatContainer.children[0]).toBe(original);
		await session.prompt("continue");
		expect(request).not.toContain("original question");
		expect(request).toContain("short checkpoint");
		expect(text()).toMatch(/original question.*first reply.*\[compaction\].*continue.*second reply/s);
		view.rebuildChatFromMessages();
		expect(text()).toMatch(/original question.*first reply.*\[compaction\].*continue.*second reply/s);
		expect(text().match(/\[compaction\]/g)).toHaveLength(1);
	});

	it("shows an extension checkpoint between its surrounding entries exactly once", async () => {
		const { session, text, view } = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => ({
						entries: [
							{ type: "custom_message", customType: "notice", display: true, content: "before marker" },
							{ type: "compaction", summary: "handoff", firstKeptEntryId: null },
							{ type: "custom_message", customType: "notice", display: true, content: "after marker" },
						],
					}));
				},
			],
		});
		mode.renderInitialMessages();
		harness.setResponses([fauxAssistantMessage("reply")]);
		await session.prompt("begin");
		const live = text();
		expect(live).toMatch(/begin.*reply.*before marker.*\[compaction\].*after marker/s);
		expect(live.match(/after marker/g)).toHaveLength(1);
		view.rebuildChatFromMessages();
		expect(text()).toBe(live);
	});

	it("restores only the active branch in chronological order across repeated compaction", async () => {
		const { sessionManager, text, view } = await setup();
		const root = sessionManager.appendMessage(userMsg("shared start"));
		sessionManager.appendMessage(userMsg("other branch"));
		sessionManager.appendCompaction("other checkpoint", null, 5);
		sessionManager.branch(root);
		sessionManager.appendCompaction("checkpoint one", null, 10);
		sessionManager.appendMessage(userMsg("middle"));
		sessionManager.appendCompaction("checkpoint two", null, 20);
		sessionManager.appendMessage(userMsg("latest"));
		mode.renderInitialMessages();
		expect(text()).toMatch(/shared start.*\[compaction\].*middle.*\[compaction\].*latest/s);
		expect(text()).toContain("Session compacted 2 times");
		expect(text()).not.toContain("other branch");
		sessionManager.branch(root);
		view.rebuildChatFromMessages();
		expect(text()).toContain("shared start");
		expect(text()).not.toMatch(/\[compaction\]|latest/);
	});

	it("trims repeated batches identically on resume and does not alter the session or model request", async () => {
		const { sessionManager, session, text, view } = await setup({ settings: { transcript: { maxMessages: 5 } } });
		mode.renderInitialMessages();
		const requests: string[] = [];
		harness.setResponses(
			Array.from({ length: 6 }, (_, index) => (context) => {
				requests.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage(`answer ${index}`);
			}),
		);
		for (let i = 0; i < 6; i++) await session.prompt(`ask ${i}`);
		const live = text();
		expect(live).toContain("8 earlier messages hidden");
		expect(live).not.toContain("ask 3");
		expect(live).toMatch(/ask 4.*answer 4.*ask 5.*answer 5/s);
		expect(requests.at(-1)).toContain("ask 0");
		expect(
			sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user"),
		).toHaveLength(6);
		view.rebuildChatFromMessages();
		expect(text()).toBe(live);
	});

	it("defers trimming while reading or selecting and releases old tools at the next safe boundary", async () => {
		const { sessionManager, session, text, view } = await setup({ settings: { transcript: { maxMessages: 5 } } });
		const call = fauxToolCall("read", { path: "old.txt" });
		sessionManager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
		sessionManager.appendMessage({
			role: "toolResult",
			toolName: call.name,
			toolCallId: call.id,
			content: [],
			isError: false,
			timestamp: Date.now(),
		});
		sessionManager.appendMessage(userMsg("keep this"));
		sessionManager.appendMessage(userMsg("recent"));
		mode.renderInitialMessages();
		const dispose = vi.spyOn(ExploringGroupComponent.prototype, "dispose");
		const following = vi.spyOn(view.renderer, "isFollowingOutput", "get").mockReturnValue(false);
		const selected = vi.spyOn(view.renderer, "hasActiveSelection").mockReturnValue(false);
		harness.setResponses([fauxAssistantMessage("new reply")]);
		await session.prompt("new prompt");
		expect(text()).toContain("old.txt");
		following.mockReturnValue(true);
		selected.mockReturnValue(true);
		view.trimTranscript();
		expect(dispose).not.toHaveBeenCalled();
		selected.mockReturnValue(false);
		await session.sendCustomMessage({ customType: "test", display: true, content: "extra" });
		expect(dispose).toHaveBeenCalledOnce();
		expect(text()).toMatch(/2 earlier messages hidden.*keep this.*new prompt.*new reply.*extra/s);
		expect(text()).not.toContain("old.txt");
		expect(sessionManager.getBranch().some((e) => e.type === "message" && e.message.role === "toolResult")).toBe(
			true,
		);
	});
});
