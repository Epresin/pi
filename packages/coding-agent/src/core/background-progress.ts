// Keep a bounded unread tail for each managed call, independent of the final tool result.
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { sliceTail } from "./tools/truncate.ts";

const MAX_PREVIEW_CHARS = 8192;
const delta = Symbol("backgroundText");

/** Stream actual text chunks without replaying a tool's rolling UI snapshots. Nested calls have their own callback. */
export function reportBackgroundText<T>(
	update: (AgentToolUpdateCallback<T> & { [delta]?: (text: string) => void }) | undefined,
	text: string,
): void {
	update?.[delta]?.(text);
}

export class BackgroundProgress {
	private forward: AgentToolUpdateCallback<unknown> | undefined;
	private streaming = false;
	private previous = "";
	private previousLength = 0;
	private unread = "";
	private clipped = false;
	private shown: string | undefined = "";
	lastOutputAt?: number;

	constructor(forward?: AgentToolUpdateCallback<unknown>) {
		this.forward = forward;
	}

	readonly update = Object.assign(
		(result: AgentToolResult<unknown>) => {
			if (!this.streaming && result.content?.length) this.snapshot(contentText(result.content, "\n"));
			this.forward?.(result);
		},
		{
			[delta]: (text: string) => {
				this.streaming = true;
				this.append(text);
			},
		},
	);

	/** After yielding, progress belongs to wait, not the finished foreground tool call. */
	detach(): void {
		this.forward = undefined;
	}

	private snapshot(text: string): void {
		if (!text) return;
		// Extension updates normally replace the previous snapshot. A non-prefix update is new progress.
		const offset = this.previousLength - this.previous.length;
		const extendsPrevious = text.length >= this.previousLength && text.startsWith(this.previous, offset);
		this.append(extendsPrevious ? text.slice(this.previousLength) : text);
		this.previousLength = text.length;
		this.previous = sliceTail(text, MAX_PREVIEW_CHARS);
	}

	private append(text: string): void {
		if (!text) return;
		this.lastOutputAt = Date.now();
		this.unread += text;
		if (this.unread.length > MAX_PREVIEW_CHARS) {
			this.unread = sliceTail(this.unread, MAX_PREVIEW_CHARS);
			this.clipped = true;
		}
	}

	/** Only a timed-out wait consumes preview text. Status queries and steering leave it untouched. */
	read(limit: number): string {
		const text = sliceTail(this.unread, limit);
		const omitted = this.clipped || text.length < this.unread.length;
		if (this.shown !== undefined) {
			this.shown = omitted || this.shown.length + text.length > MAX_PREVIEW_CHARS ? undefined : this.shown + text;
		}
		this.unread = "";
		this.clipped = false;
		return omitted ? `[Earlier progress omitted]\n${text}` : text;
	}

	/** Keep the final answer intact unless the preview is an exact prefix of its text. */
	remaining(content: AgentToolResult["content"]): AgentToolResult["content"] {
		const first = content[0];
		if (!this.shown || content.length !== 1 || first?.type !== "text" || !first.text.startsWith(this.shown))
			return content;
		const text = first.text.slice(this.shown.length) || "[Output already shown by wait]";
		return [{ ...first, text }];
	}
}
