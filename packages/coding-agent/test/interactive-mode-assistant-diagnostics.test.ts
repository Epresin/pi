import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const message: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "survived" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-fable-5-1",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 1,
	diagnostics: [
		{
			type: "anthropic_input_transformations",
			timestamp: 1,
			details: {
				transformations: [
					{
						type: "thinking_dropped",
						path: "messages.2.content.0",
						reason: "prefix_binding_mismatch",
					},
					{
						type: "thinking_dropped",
						path: "messages.5.content.0",
						reason: "prefix_binding_mismatch",
					},
					{
						type: "thinking_dropped",
						path: "messages.8.content.0",
						reason: "prefix_binding_mismatch",
					},
				],
			},
		},
	],
};

type NoticeContext = {
	chatContainer: Container;
	settingsManager: { getNotices(): { reasoningDrops: boolean } };
	sessionManager: { getBranch(): Array<{ type: "message"; message: AssistantMessage }> };
};

const maybeShowThinkingDropNotice = Reflect.get(InteractiveMode.prototype, "maybeShowThinkingDropNotice") as (
	this: NoticeContext,
	message: AssistantMessage,
) => void;

describe("InteractiveMode assistant diagnostics", () => {
	test("shows Anthropic thinking drops when reasoning drop notices are enabled", () => {
		initTheme("dark");
		const enabled = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ reasoningDrops: true }) },
			sessionManager: { getBranch: () => [] },
		};
		maybeShowThinkingDropNotice.call(enabled, message);
		const output = stripAnsi(enabled.chatContainer.render(120).join("\n"));
		expect(output).toContain("Anthropic dropped 3 thinking blocks: prefix_binding_mismatch (details in session)");

		const disabled = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ reasoningDrops: false }) },
			sessionManager: { getBranch: () => [] },
		};
		maybeShowThinkingDropNotice.call(disabled, message);
		expect(disabled.chatContainer.children).toHaveLength(0);
	});

	test("does not repeat unchanged Anthropic thinking drops", () => {
		initTheme("dark");
		const context = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ reasoningDrops: true }) },
			sessionManager: { getBranch: () => [{ type: "message" as const, message }] },
		};

		maybeShowThinkingDropNotice.call(context, { ...message, timestamp: 2 });

		expect(context.chatContainer.children).toHaveLength(0);
	});

	test("shows OpenAI reasoning removals with their reasons", () => {
		initTheme("dark");
		const context = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ reasoningDrops: true }) },
			sessionManager: { getBranch: () => [{ type: "message" as const, message }] },
		};

		// The previous Anthropic response dropped more blocks; that must not hide the OpenAI removals.
		maybeShowThinkingDropNotice.call(
			context,
			openAIMessage(["rs_1", "rs_2"], ["prefix_mismatch", "organization_mismatch"]),
		);

		const output = stripAnsi(context.chatContainer.render(120).join("\n"));
		expect(output).toContain(
			"OpenAI dropped 2 reasoning items: prefix_mismatch, organization_mismatch (details in session)",
		);
	});

	test("shows OpenAI reasoning removals only when new items are removed", () => {
		initTheme("dark");
		// OpenAI reports a removed item again on every later request that replays it.
		const previous = openAIMessage(["rs_1", "rs_2"], ["prefix_mismatch"]);
		const context = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ reasoningDrops: true }) },
			sessionManager: { getBranch: () => [{ type: "message" as const, message: previous }] },
		};

		maybeShowThinkingDropNotice.call(context, openAIMessage(["rs_1", "rs_2"], ["prefix_mismatch"]));
		expect(context.chatContainer.children).toHaveLength(0);

		maybeShowThinkingDropNotice.call(context, openAIMessage(["rs_1", "rs_2", "rs_3"], ["prefix_mismatch"]));
		const output = stripAnsi(context.chatContainer.render(120).join("\n"));
		expect(output).toContain("OpenAI dropped 3 reasoning items: prefix_mismatch (details in session)");
	});
});

describe("InteractiveMode committed assistant messages", () => {
	async function renderMessageEnd(sessionManager: SessionManager, completed: AssistantMessage, retryAttempt = 0) {
		initTheme("dark");
		const chatContainer = new Container();
		const streamingComponent = new AssistantMessageComponent();
		chatContainer.addChild(streamingComponent);
		const mode = Object.assign(Object.create(InteractiveMode.prototype), {
			isInitialized: true,
			chatContainer,
			streamingComponent,
			pendingTools: new Map(),
			ui: { requestRender: vi.fn() },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			runtimeHost: {
				session: {
					sessionManager,
					retryAttempt,
					modelRuntime: { getModel: () => undefined },
					settingsManager: { getNotices: () => ({ reasoningDrops: true, cacheMisses: true }) },
				},
			},
		}) as { handleEvent(event: AgentSessionEvent): Promise<void> };
		sessionManager.appendMessage(completed);
		await mode.handleEvent({ type: "message_end", message: completed });
		return stripAnsi(chatContainer.render(120).join("\n"));
	}

	test("compares reasoning drops and cache usage with the preceding response, not itself", async () => {
		const manager = SessionManager.inMemory();
		const first = { ...message, usage: { ...message.usage, cacheWrite: 100_000 } };
		const output = await renderMessageEnd(manager, first);
		expect(output).toContain("Anthropic dropped 3 thinking blocks");
		expect(output).not.toContain("Cache miss");

		const next = { ...message, timestamp: 600_001, usage: { ...message.usage, cacheWrite: 110_000 } };
		const nextOutput = await renderMessageEnd(manager, next);
		expect(nextOutput).not.toContain("Anthropic dropped");
		expect(nextOutput).toContain("Cache miss after 10m idle: 100k tokens re-billed");
	});

	test("shows the retry count without overwriting the committed abort reason", async () => {
		const aborted: AssistantMessage = { ...message, stopReason: "aborted", errorMessage: "Request was aborted" };
		const output = await renderMessageEnd(SessionManager.inMemory(), aborted, 2);
		expect(output).toContain("Aborted after 2 retry attempts");
		expect(aborted.errorMessage).toBe("Request was aborted");
	});
});

function openAIMessage(ids: string[], reasons: string[]): AssistantMessage {
	return {
		...message,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-6.2-sol",
		timestamp: 3,
		diagnostics: [
			{
				type: "openai_input_transformations",
				timestamp: 3,
				details: {
					transformations: ids.map((id, index) => ({
						type: "reasoning",
						id,
						action: "removed",
						reason: reasons[Math.min(index, reasons.length - 1)],
					})),
				},
			},
		],
	};
}
