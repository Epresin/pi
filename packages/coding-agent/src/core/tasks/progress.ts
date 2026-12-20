// A single tool reply can carry independent cursors from several running tasks.
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { TaskProgress } from "./runtime.ts";

const MAX_PROGRESS_CHARS = 65_536;
export const MAX_PROGRESS_IMAGES = 4;

/** Budget whole snapshots, not individual blocks: only the producer knows where to split its output. */
export class ProgressBatch {
	readonly content: TaskProgress["content"] = [];
	firstDeferred?: string;
	private chars = 0;
	private images = 0;
	private readonly sections = new Map<string, TaskProgress | undefined>();

	/** Only an admitted snapshot may contribute its tool's display metadata. */
	add(id: string, status: string, progress?: TaskProgress): unknown {
		this.content.push({ type: "text", text: status });
		this.sections.set(status, undefined);
		if (!progress?.content.length) return;
		let chars = 0;
		let images = 0;
		for (const block of progress.content) {
			if (block.type === "text") chars += block.text.length;
			else images++;
		}
		if (chars > MAX_PROGRESS_CHARS || images > MAX_PROGRESS_IMAGES) {
			this.content.push({ type: "text", text: "[Progress too large; output reserved for the final result.]" });
			return;
		}
		if (this.chars + chars > MAX_PROGRESS_CHARS || this.images + images > MAX_PROGRESS_IMAGES) {
			this.firstDeferred ??= id;
			this.content.push({ type: "text", text: "[Progress deferred to the next wait or final result.]" });
			return;
		}
		this.chars += chars;
		this.images += images;
		// Message hooks may edit the draft in place. Keep the source for cursor acknowledgement unchanged.
		for (const block of progress.content) this.content.push({ ...block });
		if (progress.accept) this.sections.set(status, progress);
		return progress.details;
	}

	accept(message: ToolResultMessage): void {
		if (message.isError) return;
		// Hooks can remove a single stream's output. Match only under its original ID-bearing
		// heading, even if another stream prints identical lines. Resized images can add hints.
		let heading = "";
		let progress: TaskProgress | undefined;
		let index = 0;
		for (const part of message.content) {
			if (part.type === "text" && this.sections.has(part.text)) {
				heading = part.text;
				progress = this.sections.get(heading);
				index = 0;
				continue;
			}
			if (!progress) continue;
			const expected = progress.content[index];
			if (expected.type === "text" ? part.type !== "text" || expected.text !== part.text : part.type !== "image")
				continue;
			if (++index !== progress.content.length) continue;
			this.sections.set(heading, undefined);
			try {
				progress.accept?.();
			} catch (error) {
				// The transcript already committed. A bad cursor must not block any other task's finish.
				console.error(`Could not acknowledge progress: ${heading}`, error);
			}
			progress = undefined;
		}
	}
}
