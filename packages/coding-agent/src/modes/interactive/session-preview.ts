/**
 * Native read-only session preview builder for InteractiveMode.
 *
 * Reuses the exact same message, tool, exploring-group, and markdown rendering pipeline
 * as the main chat view (no overlay box, native terminal scrolling & text selection),
 * replacing only the bottom editor with a compact read-only bar while the root agent
 * continues running undisturbed in the background.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Key,
	type MarkdownTheme,
	matchesKey,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, SessionPreviewOptions, ToolRenderers } from "../../core/extensions/types.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { DynamicBorder } from "./components/dynamic-border.ts";
import { classifyExploringTool, ExploringGroupComponent } from "./components/exploring-group.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { theme } from "./theme/theme.ts";

export interface SessionPreviewHost {
	ui: TUI;
	cwd: string;
	outputPad: number;
	showImages: boolean;
	imageWidthCells: number;
	initialToolsExpanded: boolean;
	initialHideThinking: boolean;
	getToolRenderers: (toolName: string) => ToolRenderers | undefined;
	getMarkdownTheme: () => MarkdownTheme;
	getMarkdownTransformers: () => readonly MarkdownTransformer[];
}

export interface SessionPreviewView {
	chatContainer: Container;
	readOnlyBar: Component;
	dispose: () => void;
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
		if (matchesKey(data, Key.escape) || data === "q") {
			this.onClose();
			return;
		}
		if (matchesKey(data, Key.ctrl("o")) || data === "o") {
			this.onToggleTools();
			return;
		}
		if (matchesKey(data, Key.ctrl("t")) || data === "t") {
			this.onToggleThinking();
			return;
		}
		if (data === "x" && this.onInterrupt && this.isRunning?.()) {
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

		const interruptHint = running && this.onInterrupt ? " · x interrupt" : "";
		const right = `${theme.fg(
			"dim",
			`Ctrl+O tools(${this.getToolsExpanded() ? "open" : "compact"}) · Ctrl+T thinking(${this.getHideThinking() ? "off" : "on"})${interruptHint} · Esc back`,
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

	const addInitialMessage = (rawMsg: unknown): void => {
		if (!rawMsg || typeof rawMsg !== "object") return;
		const msg = rawMsg as Record<string, any>;
		const mdTheme = host.getMarkdownTheme();
		const transformers = host.getMarkdownTransformers();

		if (msg.role === "user") {
			const text = extractUserText(msg.content).trim();
			if (text) {
				chatContainer.addChild(new UserMessageComponent(text, mdTheme, host.outputPad, transformers));
			}
			return;
		}

		if (msg.role === "assistant") {
			const assistantMsg = msg as AssistantMessage;
			const comp = new AssistantMessageComponent(
				assistantMsg,
				hideThinking,
				mdTheme,
				"Thinking...",
				host.outputPad,
				transformers,
			);
			assistantComponents.push(comp);
			chatContainer.addChild(comp);

			if (Array.isArray(assistantMsg.content)) {
				for (const block of assistantMsg.content) {
					if (block.type === "toolCall") {
						const toolComp = createToolComp(block.name, block.id, block.arguments);
						toolComp.markExecutionStarted();
						toolComp.setArgsComplete();
					}
				}
			}
			return;
		}

		if (msg.role === "toolResult") {
			const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
			const comp = toolCallId ? toolComponentsById.get(toolCallId) : undefined;
			if (comp) {
				comp.updateResult(
					{
						content: Array.isArray(msg.content) ? msg.content : [{ type: "text", text: extractUserText(msg.content) }],
						details: msg.details,
						isError: Boolean(msg.isError),
					},
					false,
				);
			}
		}
	};

	for (const msg of options.messages) {
		addInitialMessage(msg);
	}

	if (chatContainer.children.length === 0) {
		chatContainer.addChild(
			new Text(
				theme.fg("muted", options.isRunning?.() ? "Starting subagent..." : "(no messages yet)"),
				host.outputPad,
				1,
			),
		);
	}

	const unsubscribe = options.subscribe?.((event) => {
		const mdTheme = host.getMarkdownTheme();
		const transformers = host.getMarkdownTransformers();

		switch (event.type) {
			case "message_start": {
				const msg = event.message as Record<string, any> | undefined;
				if (!msg) break;
				if (msg.role === "user") {
					const text = extractUserText(msg.content).trim();
					if (text) {
						chatContainer.addChild(new UserMessageComponent(text, mdTheme, host.outputPad, transformers));
					}
				} else if (msg.role === "assistant") {
					const comp = new AssistantMessageComponent(
						msg as AssistantMessage,
						hideThinking,
						mdTheme,
						"Thinking...",
						host.outputPad,
						transformers,
					);
					assistantComponents.push(comp);
					chatContainer.addChild(comp);
					streamingAssistant = comp;
				}
				host.ui.requestRender();
				break;
			}
			case "message_update": {
				const msg = event.message as AssistantMessage | undefined;
				if (msg?.role === "assistant" && streamingAssistant) {
					streamingAssistant.updateContent(msg, true);
					if (Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block.type === "toolCall") {
								const existing = toolComponentsById.get(block.id);
								if (existing) {
									existing.updateArgs(block.arguments);
								} else {
									createToolComp(block.name, block.id, block.arguments);
								}
							}
						}
					}
					host.ui.requestRender();
				}
				break;
			}
			case "message_end": {
				const msg = event.message as AssistantMessage | undefined;
				if (msg?.role === "assistant" && streamingAssistant) {
					streamingAssistant.updateContent(msg, false);
					if (Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block.type === "toolCall") {
								const existing = toolComponentsById.get(block.id);
								if (existing) {
									existing.updateArgs(block.arguments);
									existing.setArgsComplete();
								} else {
									const created = createToolComp(block.name, block.id, block.arguments);
									created.setArgsComplete();
								}
							}
						}
					}
					streamingAssistant = undefined;
					host.ui.requestRender();
				}
				break;
			}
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
						},
						false,
					);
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
				if (child instanceof ToolExecutionComponent || child instanceof ExploringGroupComponent) {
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
		for (const child of chatContainer.children) {
			if (child instanceof ToolExecutionComponent || child instanceof ExploringGroupComponent) {
				child.dispose();
			}
		}
	};

	return { chatContainer, readOnlyBar, dispose };
}
