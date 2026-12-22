import { Box, Container, Spacer } from "@earendil-works/pi-tui";
import type { SummaryRenderer } from "../../../core/extensions/types.ts";
import { theme } from "../theme/theme.ts";
import { ThemedText } from "./themed-text.ts";

/** Mark the start of retained history in the same layout as the summary below it. */
export class CompactedHistoryNoticeComponent extends Container {
	private readonly tokensBefore: number;
	private readonly renderer?: SummaryRenderer;
	private outputPad: number;

	constructor(tokensBefore: number, outputPad: number, renderer?: SummaryRenderer) {
		super();
		this.tokensBefore = tokensBefore;
		this.outputPad = outputPad;
		this.renderer = renderer;
		this.rebuild();
	}

	setOutputPad(outputPad: number): void {
		this.outputPad = outputPad;
		this.rebuild();
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	private rebuild(): void {
		this.clear();
		try {
			const custom = this.renderer?.historyNotice?.(
				{ tokensBefore: this.tokensBefore, outputPad: this.outputPad },
				theme,
			);
			if (custom) {
				this.addChild(custom);
				return;
			}
		} catch {
			// Fall back to the standard notice if the extension fails.
		}
		const box = new Box(this.outputPad, 1, (text) => theme.bg("customMessageBg", text));
		const tokens = this.tokensBefore.toLocaleString();
		box.addChild(
			new ThemedText(() => theme.fg("customMessageLabel", "\x1b[1m[earlier messages compacted]\x1b[22m"), 0, 0),
		);
		box.addChild(new Spacer(1));
		box.addChild(
			new ThemedText(
				() =>
					theme.fg(
						"customMessageText",
						`Messages before this point (${tokens} tokens) were compacted into the summary below. `,
					) + theme.fg("dim", "/tree shows the full history."),
				0,
				0,
			),
		);
		this.addChild(box);
	}
}
