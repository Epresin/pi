import {
	Box,
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, SummaryRenderer } from "../../../core/extensions/types.ts";
import type { BranchSummaryMessage, CompactionSummaryMessage } from "../../../core/messages.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

/** Keep expansion, clicks and Markdown transforms independent of the summary's framing. */
export class SummaryMessageComponent<T extends CompactionSummaryMessage | BranchSummaryMessage> extends Box {
	private readonly message: T;
	private readonly renderer?: SummaryRenderer;
	private readonly markdownTheme: MarkdownTheme;
	private readonly transform: (markdown: string, width: number) => string;
	private expanded = false;
	private outputPad: number;

	constructor(
		message: T,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		renderer?: SummaryRenderer,
	) {
		super(0, 0);
		this.message = message;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.transform = createMarkdownTransform("summary", () => false, markdownTransformers, messageId, timestamp);
		this.renderer = renderer;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.updateDisplay();
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	private updateDisplay(): void {
		this.clear();
		const content = this.renderCustom();
		const region = new MouseRegion(content ?? this.renderDefault(), (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
		if (content) {
			this.addChild(region);
		} else {
			const box = new Box(this.outputPad, 1, (text) => theme.bg("customMessageBg", text));
			box.addChild(region);
			this.addChild(box);
		}
	}

	private renderCustom(): Component | undefined {
		if (!this.renderer) return undefined;
		const { expanded, outputPad } = this;
		try {
			return this.renderer(
				this.message,
				{ expanded, outputPad, keyHint, keyText, body: expanded ? this.markdown() : undefined },
				theme,
			);
		} catch {
			// A failing extension must not hide the summary.
			return undefined;
		}
	}

	private renderDefault(): Component {
		const message = this.message;
		const compaction = message.role === "compactionSummary";
		const label = compaction ? "[compaction]" : "[branch]";
		const title = compaction ? `Compacted from ${message.tokensBefore.toLocaleString()} tokens` : "Branch summary";
		const content = new Container();
		content.addChild(new Text(theme.fg("customMessageLabel", `\x1b[1m${label}\x1b[22m`), 0, 0));
		content.addChild(new Spacer(1));
		if (this.expanded) {
			content.addChild(this.markdown(`**${compaction ? title : "Branch Summary"}**\n\n`));
		} else {
			content.addChild(
				new Text(
					theme.fg("customMessageText", `${title} (`) +
						theme.fg("dim", keyText("app.tools.expand")) +
						theme.fg("customMessageText", " to expand)"),
					0,
					0,
				),
			);
		}
		return content;
	}

	private markdown(header = ""): Markdown {
		return new Markdown(
			this.message.summary,
			0,
			0,
			this.markdownTheme,
			{ color: (text) => theme.fg("customMessageText", text) },
			// Transformers see only the summary content, not Pi's header.
			{ transform: (markdown, width) => header + this.transform(markdown, width) },
		);
	}
}
