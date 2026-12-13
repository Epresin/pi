import type { TextContent } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import {
	Box,
	Container,
	getCapabilities,
	Image,
	Markdown,
	type MarkdownTheme,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { BACKGROUND_RESULT } from "../../../core/background-results.ts";
import type { MarkdownTransformer, MessageRenderer } from "../../../core/extensions/types.ts";
import type { CustomMessage } from "../../../core/messages.ts";
import type { SettingsManager } from "../../../core/settings-manager.ts";
import { getTextOutput, replaceTabs } from "../../../core/tools/render-utils.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { VisualLinePreview } from "./visual-truncate.ts";

type ImageSettings = Pick<SettingsManager, "getShowImages" | "getImageWidthCells">;

/**
 * Component that renders a custom message entry from extensions.
 * Uses distinct styling to differentiate from user messages.
 */
export class CustomMessageComponent extends Container {
	private message: CustomMessage<unknown>;
	private customRenderer?: MessageRenderer;
	private box: Box;
	private customComponent?: Component;
	private markdownTheme: MarkdownTheme;
	private _expanded = false;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private readonly imageSettings?: ImageSettings;
	private images?: Container;

	constructor(
		message: CustomMessage<unknown>,
		customRenderer?: MessageRenderer,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		imageSettings?: ImageSettings,
	) {
		super();
		this.message = message;
		this.customRenderer = customRenderer;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.imageSettings = imageSettings;

		this.addChild(new Spacer(1));

		// Create box with purple background (used for default rendering)
		this.box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));

		this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad !== outputPad) {
			this.outputPad = outputPad;
			this.rebuild();
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	refreshImages(): void {
		if (this.message.customType === BACKGROUND_RESULT && !this.customComponent) this.rebuild();
	}

	private rebuild(): void {
		if (this.images) {
			this.removeChild(this.images);
			this.images = undefined;
		}
		// Remove previous content component
		if (this.customComponent) {
			this.removeChild(this.customComponent);
			this.customComponent = undefined;
		}
		this.removeChild(this.box);

		// Try custom renderer first - it handles its own styling
		if (this.customRenderer) {
			try {
				const component = this.customRenderer(
					this.message,
					{ expanded: this._expanded, outputPad: this.outputPad, keyText, keyHint },
					theme,
				);
				if (component) {
					// Custom renderer provides its own styled component
					this.customComponent = component;
					this.addChild(component);
					return;
				}
			} catch {
				// Fall through to default rendering
			}
		}

		// Default rendering uses our box
		this.addChild(this.box);
		this.box.clear();
		this.box.setPaddingX(this.outputPad);

		// Default rendering: label + content
		const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
		this.box.addChild(new Text(label, 0, 0));
		this.box.addChild(new Spacer(1));

		if (this.message.customType === BACKGROUND_RESULT) {
			this.renderBackgroundResult(this.message.content);
			return;
		}

		// Extract text content
		let text: string;
		if (typeof this.message.content === "string") {
			text = this.message.content;
		} else {
			text = this.message.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		}

		this.box.addChild(
			new Markdown(
				text,
				0,
				0,
				this.markdownTheme,
				{ color: (text: string) => theme.fg("customMessageText", text) },
				{
					transform: createMarkdownTransform(
						"custom",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			),
		);
	}

	// Background output is tool data, not authored Markdown. Keep the task ID at the start of the preview.
	private renderBackgroundResult(content: CustomMessage["content"]): void {
		const blocks =
			typeof content === "string"
				? [{ type: "text" as const, text: content }]
				: content.map((block) => {
						// Session data: image protocols embed the payload verbatim and fallbacks echo the MIME type.
						if (
							block.type === "image" &&
							(!/^[A-Za-z0-9+/=]+$/.test(block.data) || /\p{Cc}/u.test(block.mimeType))
						) {
							return { type: "text" as const, text: "[Invalid image]" };
						}
						return block;
					});
		const showImages = !!getCapabilities().images && !!this.imageSettings?.getShowImages();
		const text = theme.fg("toolOutput", replaceTabs(getTextOutput({ content: blocks }, showImages)));
		this.box.addChild(
			this._expanded
				? new Text(text, 0, 0)
				: new VisualLinePreview({
						text,
						maxVisualLines: 10,
						keep: "start",
						formatHint: (hidden) =>
							theme.fg("muted", `... (${hidden} more lines, ${keyHint("app.tools.expand", "to expand")})`),
					}),
		);
		if (!showImages) return;
		for (const block of blocks) {
			if (block.type !== "image") continue;
			this.images ??= new Container();
			this.images.addChild(
				new Image(
					block.data,
					block.mimeType,
					{ fallbackColor: (s) => theme.fg("toolOutput", s) },
					{ maxWidthCells: this.imageSettings?.getImageWidthCells() },
				),
			);
		}
		if (this.images) this.addChild(this.images);
	}
}
