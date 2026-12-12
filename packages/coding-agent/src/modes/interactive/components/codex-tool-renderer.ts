// Borderless presentation for Pi's native tool components. The tools own all content and previews.
import { Container, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

type ToolStatus = "pending" | "success" | "error";

const BLINK_INTERVAL_MS = 500;

export class CodexToolShell extends Container {
	private readonly ui: TUI;
	private status: ToolStatus = "pending";
	private outputPad = 0;
	private blinkOn = true;
	private blinkTimer?: ReturnType<typeof setTimeout>;
	private disposed = false;
	private cached?: {
		content: readonly string[];
		pad: number;
		marker: ToolStatus | "static";
		lines: readonly string[];
	};

	constructor(ui: TUI) {
		super();
		this.ui = ui;
	}

	update(status: ToolStatus, outputPad: number): void {
		this.status = status;
		this.outputPad = outputPad;
		if (status !== "pending") this.stopBlink();
		this.cached = undefined;
	}

	private stopBlink(): void {
		clearTimeout(this.blinkTimer);
		this.blinkTimer = undefined;
		this.blinkOn = true;
	}

	dispose(): void {
		this.disposed = true;
		this.stopBlink();
		this.cached = undefined;
	}

	private bullet(marker: ToolStatus | "static"): string {
		if (marker === "static") {
			this.stopBlink();
			return theme.fg("toolTitle", "•");
		}
		if (marker !== "pending") return theme.fg(marker, theme.bold("•"));
		// Re-arm only while the row is drawn. A group can take over rendering a live tool.
		if (!this.blinkTimer && !this.disposed) {
			this.blinkTimer = setTimeout(() => {
				this.blinkTimer = undefined;
				this.blinkOn = !this.blinkOn;
				this.cached = undefined;
				this.ui.requestRender();
			}, BLINK_INTERVAL_MS);
			this.blinkTimer.unref?.();
		}
		return this.blinkOn ? theme.fg("toolTitle", "•") : theme.fg("muted", "◦");
	}

	private padding(width: number): number {
		return Math.min(this.outputPad, Math.max(0, Math.floor((width - 3) / 2)));
	}

	override render(width: number): readonly string[] {
		if (width < 3) return super.render(width);
		const pad = this.padding(width);
		const content = super.render(width - 2 * pad - 2);
		if (content.length === 0) return content;
		// Changing a header in regular terminal scrollback would force a full transcript redraw.
		const marker =
			this.ui.mode === "regular" && content.length >= this.ui.terminal.rows && this.status !== "error"
				? "static"
				: this.status;
		const cached = this.cached;
		if (cached?.content === content && cached.pad === pad && cached.marker === marker) return cached.lines;
		const prefix = `${" ".repeat(pad)}${this.bullet(marker)} `;
		const indent = " ".repeat(pad + 2);
		const lines = content.map((line, index) => (index === 0 ? prefix : indent) + line);
		this.cached = { content, pad, marker, lines };
		return lines;
	}

	override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
		if (event.width < 3) return super.handleMouse(event);
		const pad = this.padding(event.width);
		const x = event.x - pad - 2;
		const width = event.width - 2 * pad - 2;
		if (x < 0 || x >= width) return undefined;
		return super.handleMouse({ ...event, x, width });
	}
}
