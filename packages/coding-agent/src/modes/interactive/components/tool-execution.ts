import {
	type Component,
	Container,
	getCapabilities,
	Image,
	MouseRegion,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import { isBackgroundReceipt } from "../../../core/background-results.ts";
import type {
	AgentToolResult,
	ToolDefinition,
	ToolRenderContext,
	ToolRenderers,
} from "../../../core/extensions/types.ts";
import {
	formatToolCallWithArgs,
	getTextOutput as getRenderedTextOutput,
	stopToolTimer,
} from "../../../core/tools/render-utils.ts";
import { ensurePngTranscoder } from "../../../utils/image-convert.ts";
import { theme } from "../theme/theme.ts";
import { CodexToolShell } from "./codex-tool-renderer.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

/** What this component needs from a tool: how to draw it, without executing it. */
export type { ToolRenderers };

const FALLBACK_PREVIEW_LINES = 10;

interface DisplayResult {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	details?: unknown;
	isError: boolean;
	/** Execution time of a final result. */
	durationMs?: number;
}

export type ExploringChange = "content" | "pending" | "finished";

export interface ToolExecutionOptions {
	showImages?: boolean;
	imageWidthCells?: number;
	outputPad?: number;
	/** Whether to emit a blank line above this tool component (default: true). */
	leadingSpacer?: boolean;
}

export class ToolExecutionComponent extends Container {
	private readonly body: Container;
	private readonly shell?: CodexToolShell;
	private readonly spacer: Spacer;
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private readonly rendererState = {};
	private imageComponents: Image[] = [];
	/** Inputs of imageComponents, so updateDisplay can reuse images and keep their converted PNG data. */
	private imageSources: Array<{ data: string; mimeType: string; widthCells: number }> = [];
	private imageSpacers: Spacer[] = [];
	private readonly toolName: string;
	private readonly toolCallId: string;
	private args: unknown;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private outputPad: number;
	private leadingSpacer: boolean;
	private isPartial = true;
	private readonly toolDefinition?: ToolRenderers;
	private readonly ui: TUI;
	private readonly cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	/** `updateArgs()` ran since the last display update; the next render applies it. */
	private argsPending = false;
	private result?: DisplayResult;
	private receiptText?: string;
	private disposed = false;
	private exploringChangeListener?: (change: ExploringChange) => void;

	constructor(
		toolName: string,
		toolCallId: string,
		args: unknown,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | ToolDefinition<any, any, any> | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.args = args;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.outputPad = options.outputPad ?? 1;
		this.leadingSpacer = options.leadingSpacer ?? true;
		this.ui = ui;
		this.cwd = cwd;

		if (toolDefinition?.renderShell !== "self") this.shell = new CodexToolShell(ui);
		this.body = this.shell ?? new Container();
		this.spacer = new Spacer(this.leadingSpacer ? 1 : 0);
		this.addChild(this.spacer);
		this.addChild(this.createResultRegion(this.body));
		this.updateDisplay();
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: () => {
				if (this.disposed) return;
				this.invalidate();
				this.ui.requestRender();
			},
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.result?.isError ?? false,
			durationMs: this.isPartial ? undefined : this.result?.durationMs,
			outputPad: this.outputPad,
			keyText,
			keyHint,
		};
	}

	private createCallFallback(): Component {
		return new Text(formatToolCallWithArgs(this.toolName, this.args, theme, this.expanded), 0, 0);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}

		const lines = output.split("\n");
		const displayLines = this.expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
		const remaining = lines.length - displayLines.length;
		let text = displayLines.map((line) => theme.fg("toolOutput", line)).join("\n");
		if (remaining > 0) {
			text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
		}
		return new Text(text, 0, 0);
	}

	private createResultRegion(component: Component): MouseRegion {
		return new MouseRegion(component, (event) => {
			if (!this.result || event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
	}

	/**
	 * Show new partial arguments. Applied at the next render, so a call streaming many argument deltas between two
	 * frames runs its renderer once per frame, not once per delta (#9265).
	 */
	updateArgs(args: unknown): void {
		this.args = args;
		this.argsPending = true;
		this.exploringChangeListener?.("content");
		this.ui.requestRender();
	}

	markExecutionStarted(): void {
		this.executionStarted = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		this.argsComplete = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(result: DisplayResult, isPartial = false): void {
		const wasPartial = this.isPartial;
		this.result = result;
		this.isPartial = isPartial;
		this.receiptText = !isPartial && isBackgroundReceipt(result.details) ? this.getTextOutput() : undefined;
		if (this.receiptText !== undefined) {
			// The tool's final renderResult normally stops its clock and replaces partial output.
			stopToolTimer(this.rendererState);
			this.resultRendererComponent = undefined;
		}
		this.exploringChangeListener?.(isPartial === wasPartial ? "content" : isPartial ? "pending" : "finished");
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		if (expanded === this.expanded) return;
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	setLeadingSpacer(enabled: boolean): void {
		this.leadingSpacer = enabled;
		this.spacer.setLines(enabled ? 1 : 0);
	}

	/** Whether this tool is still pending in an exploring group. */
	get exploringPending(): boolean {
		return this.isPartial;
	}

	/** Let the owning exploring group update its pending count and invalidate its summary. */
	setExploringChangeListener(listener: ((change: ExploringChange) => void) | undefined): void {
		this.exploringChangeListener = listener;
	}

	getExploringSnapshot(): {
		toolName: string;
		args: Record<string, unknown> | undefined;
		cwd: string;
		isPartial: boolean;
		isError: boolean;
		errorText: string;
		receiptText?: string;
	} {
		const args = this.args && typeof this.args === "object" ? (this.args as Record<string, unknown>) : undefined;
		const isError = Boolean(this.result?.isError);
		return {
			toolName: this.toolName,
			args,
			cwd: this.cwd,
			isPartial: this.isPartial,
			isError,
			errorText: isError ? this.getTextOutput().trim() : "",
			receiptText: this.receiptText,
		};
	}

	setShowImages(show: boolean): void {
		this.showImages = show;
		this.exploringChangeListener?.("content");
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		this.imageWidthCells = Math.max(1, Math.floor(width));
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	override render(width: number): readonly string[] {
		if (this.argsPending) this.updateDisplay();
		const lines = super.render(width);
		// A tool may deliberately return empty components to hide its row.
		return this.leadingSpacer && lines.length === 1 ? [] : lines;
	}

	dispose(): void {
		this.disposed = true;
		this.shell?.dispose();
		stopToolTimer(this.rendererState);
	}

	private updateDisplay(): void {
		this.argsPending = false;
		if (this.disposed) return;
		this.shell?.update(this.isPartial ? "pending" : this.result?.isError ? "error" : "success", this.outputPad);
		this.body.clear();

		const renderCall = this.toolDefinition?.renderCall;
		if (renderCall) {
			try {
				this.callRendererComponent = renderCall(
					this.args,
					theme,
					this.getRenderContext(this.callRendererComponent),
				);
			} catch {
				this.callRendererComponent = undefined;
			}
		}
		this.body.addChild(this.callRendererComponent ?? this.createCallFallback());

		if (this.receiptText !== undefined) {
			// A receipt belongs to the session, not the tool's result schema.
			this.body.addChild(new Text(theme.fg("toolOutput", this.receiptText), 0, 0));
		} else if (this.result) {
			const renderResult = this.toolDefinition?.renderResult;
			if (renderResult) {
				try {
					this.resultRendererComponent = renderResult(
						// Custom renderers expect tool content even for older saved rows with incomplete image data.
						{ content: this.result.content as AgentToolResult["content"], details: this.result.details },
						{ expanded: this.expanded, isPartial: this.isPartial },
						theme,
						this.getRenderContext(this.resultRendererComponent),
					);
				} catch {
					this.resultRendererComponent = undefined;
				}
			}
			const output = this.resultRendererComponent ?? this.createResultFallback();
			if (output) this.body.addChild(output);
		}

		const previousImages = this.imageComponents;
		const previousSources = this.imageSources;
		for (const img of this.imageComponents) {
			this.removeChild(img);
		}
		this.imageComponents = [];
		this.imageSources = [];
		for (const spacer of this.imageSpacers) {
			this.removeChild(spacer);
		}
		this.imageSpacers = [];

		if (this.result) {
			const imageBlocks = this.result.content.filter((c) => c.type === "image");
			const caps = getCapabilities();
			for (const img of imageBlocks) {
				if (caps.images && this.showImages && img.data && img.mimeType) {
					const spacer = new Spacer(1);
					this.addChild(spacer);
					this.imageSpacers.push(spacer);
					const source = { data: img.data, mimeType: img.mimeType, widthCells: this.imageWidthCells };
					const index = this.imageComponents.length;
					const previous = previousSources[index];
					const imageComponent =
						previous?.data === source.data &&
						previous.mimeType === source.mimeType &&
						previous.widthCells === source.widthCells
							? previousImages[index]
							: new Image(
									source.data,
									source.mimeType,
									{ fallbackColor: (s: string) => theme.fg("toolOutput", s) },
									{ maxWidthCells: source.widthCells },
								);
					if (source.mimeType !== "image/png") {
						ensurePngTranscoder(() => {
							if (this.disposed) return;
							this.invalidate();
							this.ui.requestRender();
						});
					}
					this.imageComponents.push(imageComponent);
					this.imageSources.push(source);
					this.addChild(imageComponent);
				}
			}
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}
}
