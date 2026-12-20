// A read-only transcript with its own tool rows, scroll position and expansion state.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import type { AgentSessionEvent } from "../../../core/agent-session.ts";
import { type SessionEntry, sessionEntryToContextMessages } from "../../../core/session-manager.ts";
import type { TaskInspection } from "../../../core/tasks/runtime.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { ChatContainer } from "./chat-container.ts";
import type { ToolExecutionComponent } from "./tool-execution.ts";

interface PreviewHost {
	ui: TUI;
	expanded: boolean;
	hideThinking: boolean;
	addMessage(chat: ChatContainer, message: AgentMessage, entry?: SessionEntry): AssistantMessageComponent | undefined;
	addCustom(chat: ChatContainer, entry: Extract<SessionEntry, { type: "custom" }>): void;
	createTool(name: string, id: string, args: unknown): ToolExecutionComponent;
	setExpanded(chat: ChatContainer, expanded: boolean): void;
	scrollBy(lines: number): void;
	restore(): void;
}

export class SessionPreview {
	readonly chat: ChatContainer;
	private readonly host: PreviewHost;
	private source?: TaskInspection;
	private unsubscribe?: () => void;
	private rendered = 0;
	private streaming?: AssistantMessageComponent;
	private readonly pending = new Map<string, ToolExecutionComponent>();

	constructor(source: TaskInspection, host: PreviewHost) {
		this.host = host;
		this.chat = new ChatContainer(host.ui);
		this.source = source;
		this.appendEntries();
		if (source.streamingMessage?.role === "assistant") this.stream(source.streamingMessage);
		if (source.subscribe) this.unsubscribe = source.subscribe((event) => this.onEvent(event));
		else this.settle();
	}

	/** The child is append-only. Reconcile accepted entries instead of displaying drafts twice on attachment. */
	private appendEntries(): void {
		const entries = this.source?.entries;
		if (!entries) return;
		for (; this.rendered < entries.length; this.rendered++) {
			const entry = entries[this.rendered];
			if (entry.type === "custom") this.host.addCustom(this.chat, entry);
			for (const message of sessionEntryToContextMessages(entry)) {
				if (message.role === "toolResult") {
					this.pending.get(message.toolCallId)?.updateResult(message);
					this.pending.delete(message.toolCallId);
					continue;
				}
				if (message.role === "assistant" && this.streaming) {
					this.streaming.updateContent(message, false);
					this.streaming = undefined;
				} else this.host.addMessage(this.chat, message, entry);
				if (message.role !== "assistant") continue;
				for (const part of message.content) {
					if (part.type !== "toolCall") continue;
					const row = this.host.createTool(part.name, part.id, part.arguments);
					this.chat.addChild(row);
					if (message.stopReason === "aborted" || message.stopReason === "error") {
						row.updateResult({
							content: [{ type: "text", text: message.errorMessage ?? "Operation aborted" }],
							isError: true,
						});
					} else this.pending.set(part.id, row);
				}
			}
		}
	}

	private stream(message: Extract<AgentMessage, { role: "assistant" }>): void {
		this.streaming ??= this.host.addMessage(this.chat, message);
		this.streaming?.updateContent(message, true);
	}

	private onEvent(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_start":
			case "message_update":
				if (event.message.role !== "assistant") return;
				this.stream(event.message);
				break;
			case "message_end":
			case "entry_appended":
			case "compaction_end":
				this.appendEntries();
				break;
			case "tool_execution_update":
				// This is an observer, not the executing row: do not start a second timer.
				if (event.parentToolCallId !== undefined) return;
				this.pending.get(event.toolCallId)?.updateResult({ ...event.partialResult, isError: false }, true);
				break;
			default:
				return;
		}
		this.host.ui.requestRender();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "app.tools.expand")) {
			this.host.expanded = !this.host.expanded;
			this.host.setExpanded(this.chat, this.host.expanded);
		} else if (kb.matches(data, "app.thinking.toggle")) {
			this.host.hideThinking = !this.host.hideThinking;
			for (const child of this.chat.children) {
				if (child instanceof AssistantMessageComponent) child.setHideThinkingBlock(this.host.hideThinking);
			}
		} else if (kb.matches(data, "tui.select.up")) this.host.scrollBy(-1);
		else if (kb.matches(data, "tui.select.down")) this.host.scrollBy(1);
	}

	/** Release the subscription and keep the final page open until the operator goes back. */
	settle(): void {
		if (!this.source) return;
		this.appendEntries();
		this.detach();
		for (const row of this.pending.values()) {
			row.updateResult({ content: [{ type: "text", text: "Tool did not finish." }], isError: true });
		}
		this.pending.clear();
	}

	private detach(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.source = undefined;
	}

	dispose(): void {
		this.detach();
		this.host.restore();
	}
}
