/**
 * Native read-only session preview builder for InteractiveMode.
 *
 * Reuses the exact same message, tool, exploring-group, and markdown rendering pipeline
 * as the main chat view (no overlay box, native terminal scrolling & text selection),
 * replacing only the bottom editor with a compact read-only bar while the active session
 * continues running undisturbed in the background.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	getKeybindings,
	type MarkdownTheme,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, SessionPreviewOptions, ToolRenderers } from "../../core/extensions/types.ts";
import { createCompactionSummaryMessage } from "../../core/messages.ts";
import { type SessionEntry, sessionEntryToContextMessages } from "../../core/session-manager.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { classifyExploringTool, ExploringGroupComponent } from "./components/exploring-group.ts";
import { keyText } from "./components/keybinding-hints.ts";
import { ThemedText } from "./components/themed-text.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { theme } from "./theme/theme.ts";
import { getMessageWindow, hiddenHistoryText } from "./transcript-window.ts";

export interface SessionPreviewHost {
	ui: TUI;
	cwd: string;
	outputPad: number;
	showImages: boolean;
	imageWidthCells: number;
	initialToolsExpanded: boolean;
	initialHideThinking: boolean;
	maxMessages: number;
	canTrim: () => boolean;
	getToolRenderers: (toolName: string) => ToolRenderers | undefined;
	getMarkdownTheme: () => MarkdownTheme;
	getMarkdownTransformers: () => readonly MarkdownTransformer[];
}

export interface SessionPreviewView {
	chatContainer: Container;
	readOnlyBar: Component;
	dispose: () => void;
}

// The public preview API accepts unknown messages. Keep only displayable transcript roles.
function previewMessage(value: unknown): AgentMessage | undefined {
	if (!value || typeof value !== "object") return undefined;
	const message = value as AgentMessage;
	switch (message.role) {
		case "assistant":
			return Array.isArray(message.content) ? message : undefined;
		case "toolResult":
			return Array.isArray(message.content)
				? message
				: { ...message, content: [{ type: "text", text: extractUserText(message.content) }] };
		case "user":
		case "bashExecution":
		case "compactionSummary":
		case "branchSummary":
			return message;
		case "custom":
			return message.display ? message : undefined;
		default:
			return undefined;
	}
}

function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text?: string } => Boolean(part && typeof part === "object"))
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text!)
		.join("\n");
}

function padRightLine(left: string, right: string, width: number): string {
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (leftW + rightW + 2 <= width) {
		return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
	}
	return truncateToWidth(`${left}  ${right}`, width);
}

class ReadOnlyPreviewBar implements Component {
	private readonly border: DynamicBorder;
	private readonly label: string | undefined;
	private readonly isRunning: (() => boolean) | undefined;
	private readonly getToolsExpanded: () => boolean;
	private readonly getHideThinking: () => boolean;
	private readonly onToggleTools: () => void;
	private readonly onToggleThinking: () => void;
	private readonly onInterrupt: (() => void | Promise<void>) | undefined;
	private readonly onClose: () => void;

	constructor(params: {
		label?: string;
		isRunning?: () => boolean;
		getToolsExpanded: () => boolean;
		getHideThinking: () => boolean;
		onToggleTools: () => void;
		onToggleThinking: () => void;
		onInterrupt?: () => void | Promise<void>;
		onClose: () => void;
	}) {
		this.border = new DynamicBorder((s: string) => theme.fg("borderMuted", s));
		this.label = params.label;
		this.isRunning = params.isRunning;
		this.getToolsExpanded = params.getToolsExpanded;
		this.getHideThinking = params.getHideThinking;
		this.onToggleTools = params.onToggleTools;
		this.onToggleThinking = params.onToggleThinking;
		this.onInterrupt = params.onInterrupt;
		this.onClose = params.onClose;
	}

	invalidate(): void {
		this.border.invalidate();
	}

	handleInput(data: string): void {
		const keybindings = getKeybindings();
		if (keybindings.matches(data, "tui.select.cancel") || keybindings.matches(data, "app.agents.close")) {
			this.onClose();
			return;
		}
		if (keybindings.matches(data, "app.tools.expand") || data === "o") {
			this.onToggleTools();
			return;
		}
		if (keybindings.matches(data, "app.thinking.toggle") || data === "t") {
			this.onToggleThinking();
			return;
		}
		if (keybindings.matches(data, "app.agents.interrupt") && this.onInterrupt && this.isRunning?.()) {
			void Promise.resolve(this.onInterrupt()).catch(() => {});
		}
		// Swallow all other keys so the preview remains strictly read-only.
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, width);
		const rule = this.border.render(safeWidth)[0] ?? "";
		const running = Boolean(this.isRunning?.());
		const statusPrefix = running ? theme.fg("accent", "• running") : theme.fg("muted", "read-only");
		const left = this.label
			? ` ${statusPrefix} ${theme.fg("dim", "·")} ${theme.fg("accent", theme.bold(this.label))}`
			: ` ${statusPrefix}`;

		const interruptKey = keyText("app.agents.interrupt");
		const interruptHint = running && this.onInterrupt && interruptKey ? ` · ${interruptKey} interrupt` : "";
		const right = `${theme.fg(
			"dim",
			`${keyText("app.tools.expand")} tools(${this.getToolsExpanded() ? "open" : "compact"}) · ${keyText("app.thinking.toggle")} thinking(${this.getHideThinking() ? "off" : "on"})${interruptHint} · Esc back`,
		)} `;

		return [rule, padRightLine(left, right, safeWidth), rule];
	}
}

export function createSessionPreviewView(
	options: SessionPreviewOptions,
	host: SessionPreviewHost,
	onClose: () => void,
): SessionPreviewView {
	const chatContainer = new Container();
	const cwd = options.cwd ?? host.cwd;
	const toolComponentsById = new Map<string, ToolExecutionComponent>();
	const assistantComponents: AssistantMessageComponent[] = [];
	let streamingAssistant: AssistantMessageComponent | undefined;
	let streamingUser: UserMessageComponent | undefined;
	let toolsExpanded = host.initialToolsExpanded;
	let hideThinking = host.initialHideThinking;

	const getTrailingVisible = (beforeIndex = chatContainer.children.length): Component | undefined => {
		for (let i = beforeIndex - 1; i >= 0; i--) {
			const child = chatContainer.children[i];
			if (!child) continue;
			if (child instanceof AssistantMessageComponent && child.render(80).length === 0) {
				continue;
			}
			return child;
		}
		return undefined;
	};

	const shouldAddSpacer = (beforeIndex = chatContainer.children.length): boolean => {
		const prev = getTrailingVisible(beforeIndex);
		if (!prev) return true;
		return !(prev instanceof ToolExecutionComponent || prev instanceof ExploringGroupComponent);
	};

	const appendToolComponent = (component: ToolExecutionComponent): void => {
		const snap = component.getExploringSnapshot();
		if (classifyExploringTool(snap.toolName, snap.args, snap.cwd) !== undefined) {
			const prev = getTrailingVisible();
			if (prev instanceof ExploringGroupComponent) {
				prev.addItem(component);
				return;
			}
			const group = new ExploringGroupComponent(component, host.ui, {
				outputPad: host.outputPad,
				leadingSpacer: shouldAddSpacer(),
			});
			group.setExpanded(toolsExpanded);
			chatContainer.addChild(group);
			return;
		}
		chatContainer.addChild(component);
	};

	const tryMergeToolComponent = (component: ToolExecutionComponent): void => {
		const idx = chatContainer.children.indexOf(component);
		if (idx === -1) return;
		const snap = component.getExploringSnapshot();
		if (classifyExploringTool(snap.toolName, snap.args, snap.cwd) === undefined) return;

		const prev = getTrailingVisible(idx);
		if (prev instanceof ExploringGroupComponent) {
			chatContainer.removeChild(component);
			prev.addItem(component);
			return;
		}
		const group = new ExploringGroupComponent(component, host.ui, {
			outputPad: host.outputPad,
			leadingSpacer: shouldAddSpacer(idx),
		});
		group.setExpanded(toolsExpanded);
		chatContainer.children[idx] = group;
	};

	const createToolComp = (toolName: string, toolCallId: string, args: unknown): ToolExecutionComponent => {
		const comp = new ToolExecutionComponent(
			toolName,
			toolCallId,
			args,
			{
				showImages: host.showImages,
				imageWidthCells: host.imageWidthCells,
				outputPad: host.outputPad,
				leadingSpacer: shouldAddSpacer(),
			},
			host.getToolRenderers(toolName),
			host.ui,
			cwd,
		);
		comp.setExpanded(toolsExpanded);
		toolComponentsById.set(toolCallId, comp);
		appendToolComponent(comp);
		return comp;
	};

	let emptyNotice: Text | undefined;
	const appendContent = (component: Component): void => {
		if (emptyNotice) {
			chatContainer.removeChild(emptyNotice);
			emptyNotice = undefined;
		}
		chatContainer.addChild(component);
	};

	const addUser = (message: Extract<AgentMessage, { role: "user" }>): UserMessageComponent | undefined => {
		const text = extractUserText(message.content).trim();
		if (!text) return undefined;
		const component = new UserMessageComponent(
			text,
			host.getMarkdownTheme(),
			host.outputPad,
			host.getMarkdownTransformers(),
		);
		appendContent(component);
		return component;
	};

	const addAssistant = (message: AssistantMessage): AssistantMessageComponent => {
		const component = new AssistantMessageComponent(
			message,
			hideThinking,
			host.getMarkdownTheme(),
			"Thinking...",
			host.outputPad,
			host.getMarkdownTransformers(),
		);
		assistantComponents.push(component);
		appendContent(component);
		return component;
	};

	const updateToolCalls = (message: AssistantMessage, state: "streaming" | "finished" | "restored"): void => {
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const existing = toolComponentsById.get(block.id);
			const component = existing ?? createToolComp(block.name, block.id, block.arguments);
			if (existing) component.updateArgs(block.arguments);
			if (state === "restored") component.markExecutionStarted();
			if (state !== "streaming") component.setArgsComplete();
		}
	};

	const finishUnresolvedTools = (pending?: ReadonlySet<string>): void => {
		for (const [id, component] of toolComponentsById) {
			if (pending?.has(id)) continue;
			component.updateResult({ content: [{ type: "text", text: "Tool did not finish" }], isError: true });
			toolComponentsById.delete(id);
		}
	};

	const addMessage = (message: AgentMessage): void => {
		switch (message.role) {
			case "user":
				addUser(message);
				break;
			case "assistant":
				addAssistant(message);
				updateToolCalls(message, "restored");
				break;
			case "toolResult":
				toolComponentsById.get(message.toolCallId)?.updateResult(message);
				toolComponentsById.delete(message.toolCallId);
				break;
			case "compactionSummary":
			case "branchSummary": {
				const args = [host.getMarkdownTheme(), host.outputPad, host.getMarkdownTransformers()] as const;
				const component =
					message.role === "compactionSummary"
						? new CompactionSummaryMessageComponent(message, ...args)
						: new BranchSummaryMessageComponent(message, ...args);
				component.setExpanded(toolsExpanded);
				appendContent(new Spacer(1));
				appendContent(component);
				break;
			}
			case "custom": {
				const component = new CustomMessageComponent(
					message,
					undefined,
					host.getMarkdownTheme(),
					host.outputPad,
					host.getMarkdownTransformers(),
				);
				component.setExpanded(toolsExpanded);
				appendContent(component);
				break;
			}
			case "bashExecution": {
				const component = new BashExecutionComponent(
					message.command,
					host.ui,
					message.excludeFromContext,
					host.outputPad,
				);
				if (message.output) component.appendOutput(message.output);
				component.setComplete(
					message.exitCode,
					message.cancelled,
					// The persisted message stores the flag, not the original truncation measurements.
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
					message.fullOutputError,
				);
				component.setExpanded(toolsExpanded);
				appendContent(component);
				break;
			}
		}
	};

	const clearChat = (): void => {
		for (const child of chatContainer.children) {
			if (child instanceof ToolExecutionComponent || child instanceof ExploringGroupComponent) child.dispose();
		}
		chatContainer.clear();
		assistantComponents.length = 0;
		toolComponentsById.clear();
		emptyNotice = undefined;
	};

	let history = options.messages.flatMap((value) => previewMessage(value) ?? []);
	let hiddenMessages = 0;
	const trimHistory = (): boolean => {
		if (history.length <= host.maxMessages) return false;
		const window = getMessageWindow(history, host.maxMessages);
		if (!window.hiddenMessages) return false;
		history = [...window.messages];
		hiddenMessages += window.hiddenMessages;
		return true;
	};
	const renderHistory = (state: "live" | "settled"): void => {
		if (hiddenMessages) {
			const label = hiddenHistoryText(hiddenMessages);
			appendContent(new ThemedText(() => theme.fg("dim", label), host.outputPad, 1));
		}
		for (const message of history) addMessage(message);
		// Only the last persisted assistant can still have tools in flight when opening a live preview.
		const lastAssistant =
			state === "live" && toolComponentsById.size
				? history.findLast((message) => message.role === "assistant")
				: undefined;
		const pending =
			lastAssistant?.stopReason === "toolUse"
				? new Set(lastAssistant.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])))
				: undefined;
		finishUnresolvedTools(pending);
	};
	trimHistory();
	renderHistory(options.isRunning?.() ? "live" : "settled");

	if (chatContainer.children.length === 0) {
		emptyNotice = new Text(
			theme.fg("muted", options.isRunning?.() ? "Waiting for messages..." : "(no messages yet)"),
			host.outputPad,
			1,
		);
		chatContainer.addChild(emptyNotice);
	}

	const appendFinishedMessage = (message: AgentMessage): void => {
		history.push(message);
		addMessage(message);
	};

	const unsubscribe = options.subscribe?.((event) => {
		switch (event.type) {
			case "message_start": {
				const message = previewMessage(event.message);
				if (message?.role === "user") streamingUser = addUser(message);
				if (message?.role === "assistant") {
					streamingAssistant = addAssistant(message);
					streamingAssistant.updateContent(message, true);
					updateToolCalls(message, "streaming");
				}
				host.ui.requestRender();
				break;
			}
			case "message_update": {
				const message = previewMessage(event.message);
				if (message?.role === "assistant") {
					streamingAssistant ??= addAssistant(message);
					streamingAssistant.updateContent(message, true);
					updateToolCalls(message, "streaming");
					host.ui.requestRender();
				}
				break;
			}
			case "message_end": {
				const message = previewMessage(event.message);
				if (!message) break;
				history.push(message);
				if (message.role === "assistant") {
					const component = streamingAssistant ?? addAssistant(message);
					component.updateContent(message, false);
					updateToolCalls(message, "finished");
					streamingAssistant = undefined;
				} else if (message.role === "user" && streamingUser) {
					chatContainer.removeChild(streamingUser);
					streamingUser = undefined;
					addUser(message);
				} else {
					addMessage(message);
				}
				host.ui.requestRender();
				break;
			}
			case "compaction_end": {
				if (event.result) {
					appendFinishedMessage(
						createCompactionSummaryMessage(
							event.result.summary,
							event.result.tokensBefore,
							new Date().toISOString(),
						),
					);
					host.ui.requestRender();
				}
				break;
			}
			case "entry_appended": {
				const entry = event.entry as SessionEntry | undefined;
				if (entry?.type === "compaction" || entry?.type === "branch_summary" || entry?.type === "custom_message") {
					for (const item of sessionEntryToContextMessages(entry)) {
						const message = previewMessage(item);
						if (message) appendFinishedMessage(message);
					}
					host.ui.requestRender();
				}
				break;
			}
			case "turn_end":
			case "agent_settled":
				// Trimming only at a completed turn boundary keeps live tool components and partial results intact.
				if (history.length > host.maxMessages && host.canTrim() && trimHistory()) {
					clearChat();
					renderHistory("settled");
				} else {
					finishUnresolvedTools();
				}
				host.ui.requestRender();
				break;
			case "tool_execution_start": {
				if (event.parentToolCallId) break;
				let comp = toolComponentsById.get(event.toolCallId);
				if (!comp) {
					comp = createToolComp(event.toolName, event.toolCallId, event.args);
				} else {
					comp.updateArgs(event.args);
					tryMergeToolComponent(comp);
				}
				comp.markExecutionStarted();
				comp.setArgsComplete();
				host.ui.requestRender();
				break;
			}
			case "tool_execution_update": {
				if (event.parentToolCallId) break;
				const comp = toolComponentsById.get(event.toolCallId);
				if (comp && event.partialResult) {
					comp.updateResult(
						{
							content: event.partialResult.content ?? [],
							details: event.partialResult.details,
							isError: false,
						},
						true,
					);
					host.ui.requestRender();
				}
				break;
			}
			case "tool_execution_end": {
				if (event.parentToolCallId) break;
				const comp = toolComponentsById.get(event.toolCallId);
				if (comp) {
					comp.updateResult(
						{
							content: event.result?.content ?? [],
							details: event.result?.details,
							isError: Boolean(event.isError),
							durationMs: event.durationMs,
						},
						false,
					);
					toolComponentsById.delete(event.toolCallId);
					host.ui.requestRender();
				}
				break;
			}
		}
	});

	const readOnlyBar = new ReadOnlyPreviewBar({
		label: options.label,
		isRunning: options.isRunning,
		getToolsExpanded: () => toolsExpanded,
		getHideThinking: () => hideThinking,
		onToggleTools: () => {
			toolsExpanded = !toolsExpanded;
			for (const child of chatContainer.children) {
				if (
					child instanceof ToolExecutionComponent ||
					child instanceof ExploringGroupComponent ||
					child instanceof CompactionSummaryMessageComponent ||
					child instanceof BranchSummaryMessageComponent ||
					child instanceof CustomMessageComponent ||
					child instanceof BashExecutionComponent
				) {
					child.setExpanded(toolsExpanded);
				}
			}
			host.ui.requestRender();
		},
		onToggleThinking: () => {
			hideThinking = !hideThinking;
			for (const comp of assistantComponents) {
				comp.setHideThinkingBlock(hideThinking);
			}
			host.ui.requestRender();
		},
		onInterrupt: options.onInterrupt,
		onClose,
	});

	const dispose = () => {
		unsubscribe?.();
		clearChat();
	};

	return { chatContainer, readOnlyBar, dispose };
}
