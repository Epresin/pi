import { open } from "node:fs/promises";
import { splitIncompleteAnsiSuffix } from "../../utils/ansi.ts";
import { createOutputFileStream, type OutputFileResult, type OutputFileStream } from "../../utils/output-files.ts";
import { countTextLines, lastLineFrame } from "../../utils/text.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult, truncateTail } from "./truncate.ts";

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	/** Set once the full output goes to a file. While output streams in, `saved` means the file is being written. */
	fullOutputFile?: OutputFileResult;
}

export interface FullOutput {
	content: string;
	/** Whether `content` omits part of the output. */
	truncated: boolean;
}

export interface OutputDelta {
	/** Absolute UTF-8 byte offset in the decoded stream, including any omitted middle. */
	end: number;
	/** First lines of a truncated delivery. `content` holds the remaining suffix. */
	head?: string;
	content: string;
	omittedBytes: number;
	fullOutputFile?: OutputFileResult;
}

interface OutputStart {
	offset: number;
	head?: string;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

function deliveryTail(text: string, maxLines: number, maxBytes: number): string {
	// truncateTail joins lines without their final newline on truncation. Reserve its byte and restore it.
	const lf = text.endsWith("\n");
	const tail = truncateTail(text, { maxLines, maxBytes: maxBytes - (lf ? 1 : 0) });
	const content = tail.truncated && lf ? `${tail.content}\n` : tail.content;
	if (tail.truncatedBy !== "bytes" || tail.lastLinePartial || tail.outputLines >= maxLines || !text.includes("\r")) {
		return content;
	}
	// A single progress bar can exceed the byte limit. Keep its final redraw before the remaining log lines.
	const end = text.length - content.length - 1;
	const start = text.lastIndexOf("\n", end - 1) + 1;
	const frame = lastLineFrame(text.slice(start, end));
	if (!frame.start) return content;
	const withFrame = text.slice(start + frame.start);
	return byteLength(withFrame) <= maxBytes ? withFrame : content;
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Decode with a streaming UTF-8 decoder. Keep a rolling tail for UI snapshots
 * and short prefixes for pending model deliveries. Spill the full output to a file.
 */
export class OutputAccumulator {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly maxRollingBytes: number;
	private readonly tempFilePrefix: string;
	private readonly decoder = new TextDecoder();

	private rawChunks: Buffer[] = [];
	private tailText = "";
	private tailBytes = 0;
	private tailStartsAtLineBoundary = true;
	// A pending delivery can still be rejected. Keep both possible starts until the next read.
	private unread: OutputStart = { offset: 0 };
	private draft?: OutputStart;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private completedLines = 0;
	private totalLines = 0;
	private currentLineBytes = 0;
	private hasOpenLine = false;
	private finished = false;

	private tempFile: OutputFileStream | undefined;
	private readFailure?: OutputFileResult;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
		this.tempFilePrefix = options.tempFilePrefix ?? "pi-output";
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}

		this.totalRawBytes += data.length;
		this.appendDecodedText(this.decoder.decode(data, { stream: true }));

		if (this.tempFile || this.shouldUseTempFile()) {
			this.ensureTempFile().write(data);
		} else if (data.length > 0) {
			this.rawChunks.push(data);
		}
	}

	finish(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.appendDecodedText(this.decoder.decode());
		if (this.shouldUseTempFile()) {
			this.ensureTempFile();
		}
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const tailTruncation = truncateTail(this.getRetainedText(), {
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		});
		const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
		const truncatedBy = truncated
			? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
			: null;
		const truncation: TruncationResult = {
			...tailTruncation,
			truncated,
			truncatedBy,
			totalLines: this.totalLines,
			totalBytes: this.totalDecodedBytes,
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		};

		if (options.persistIfTruncated && truncation.truncated) {
			this.ensureTempFile();
		}

		return { content: truncation.content, truncation, fullOutputFile: this.fullOutputFile };
	}

	/** Slice from the last accepted delivery, not from the UI preview. Offsets precede display formatting. */
	readSince(seen: number): OutputDelta {
		if (this.draft?.offset === seen) this.unread = this.draft;
		const fullOutputFile = this.fullOutputFile;
		if (seen === this.totalDecodedBytes) return { end: seen, content: "", omittedBytes: 0, fullOutputFile };
		const offset = seen - (this.totalDecodedBytes - this.tailBytes);
		const unread = offset <= 0 ? this.tailText : Buffer.from(this.tailText).subarray(offset).toString("utf8");
		const text = this.finished ? unread : splitIncompleteAnsiSuffix(unread).complete;
		const end = this.totalDecodedBytes - byteLength(unread.slice(text.length));
		if (end !== seen) this.draft = { offset: end };
		if (offset >= 0 && end - seen <= this.maxBytes && countTextLines(text) <= this.maxLines) {
			return { end, content: text, omittedBytes: 0, fullOutputFile };
		}

		const cached = this.unread.offset === seen ? this.unread.head : undefined;
		const head = offset < 0 ? (cached ?? "") : this.prefix(Buffer.from(text));
		const headBytes = byteLength(head);
		const content = deliveryTail(text, this.maxLines - countTextLines(head), this.maxBytes - headBytes);
		return { end, head, content, omittedBytes: end - seen - headBytes - byteLength(content), fullOutputFile };
	}

	/** Flush and close the temp file. Never rejects: a failed file shows up as `failed` in later snapshots. */
	async closeTempFile(): Promise<void> {
		await this.tempFile?.close();
	}

	get fullOutputFile(): OutputFileResult | undefined {
		return this.readFailure ?? this.tempFile?.result;
	}

	/**
	 * The complete output, for callers that can take more than the display snapshot. Call after
	 * `finish()` and `closeTempFile()`. Output longer than `maxBytes` raw bytes keeps its first and
	 * last `maxBytes / 2` bytes around an omission marker. When the temp file could not be saved, only
	 * the retained tail is left: up to its last `maxBytes` bytes, behind the same marker when output is
	 * missing.
	 */
	async readFullOutput(maxBytes: number): Promise<FullOutput> {
		const fullOutputFile = this.fullOutputFile;
		if (!fullOutputFile) {
			return { content: new TextDecoder().decode(Buffer.concat(this.rawChunks)), truncated: false };
		}
		if (fullOutputFile.kind === "failed") {
			return this.readRetainedOutput(maxBytes);
		}
		try {
			return await this.readSavedOutput(fullOutputFile.path, maxBytes);
		} catch (error) {
			// A live log may disappear before the command exits. Preserve its exit status and the in-memory tail.
			this.readFailure = { kind: "failed", error: error instanceof Error ? error.message : String(error) };
			return this.readRetainedOutput(maxBytes);
		}
	}

	private async readSavedOutput(path: string, maxBytes: number): Promise<FullOutput> {
		const file = await open(path, "r");
		try {
			const size = (await file.stat()).size;
			if (size !== this.totalRawBytes) throw new Error("Output log size changed while the command was running");
			if (size <= maxBytes) {
				return { content: new TextDecoder().decode(await file.readFile()), truncated: false };
			}
			const headBytes = Math.floor(maxBytes / 2);
			const tailBytes = maxBytes - headBytes;
			const head = Buffer.alloc(headBytes);
			const tail = Buffer.alloc(tailBytes);
			await file.read(head, 0, headBytes, 0);
			await file.read(tail, 0, tailBytes, size - tailBytes);
			// Cut at character boundaries: streaming decode holds back an incomplete trailing sequence,
			// and the tail skips leading continuation bytes.
			const headText = new TextDecoder().decode(head, { stream: true });
			let tailStart = 0;
			while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++;
			const tailText = new TextDecoder().decode(tail.subarray(tailStart));
			const omitted = size - headBytes - tailBytes;
			return { content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`, truncated: true };
		} finally {
			await file.close();
		}
	}

	getLastLineBytes(): number {
		return this.currentLineBytes;
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) {
			return;
		}

		const bytes = byteLength(text);
		this.totalDecodedBytes += bytes;
		this.tailText += text;
		this.tailBytes += bytes;
		if (this.tailBytes > this.maxRollingBytes * 2) {
			this.trimTail();
		}

		let newlines = 0;
		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++;
			lastNewline = i;
		}
		if (newlines === 0) {
			this.currentLineBytes += bytes;
			this.hasOpenLine = true;
		} else {
			this.completedLines += newlines;
			const tail = text.slice(lastNewline + 1);
			this.currentLineBytes = byteLength(tail);
			this.hasOpenLine = tail.length > 0;
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
	}

	/** Spend at most one third of each limit on the beginning. Prefer complete lines. */
	private prefix(bytes: Buffer): string {
		if (this.maxLines < 2) return "";
		const limit = Math.floor(this.maxBytes / 3);
		const start = new TextDecoder("utf8", { ignoreBOM: true }).decode(bytes.subarray(0, limit), { stream: true });
		let end = 0;
		for (let left = Math.max(1, Math.floor(this.maxLines / 3)); left > 0; left--) {
			const newline = start.indexOf("\n", end);
			if (newline < 0) break;
			end = newline + 1;
		}
		if (end) return start.slice(0, end);
		// An incomplete progress line would show a stale frame instead of the final one in the tail.
		return start.includes("\r") ? "" : splitIncompleteAnsiSuffix(start).complete;
	}

	private trimTail(): void {
		const buffer = Buffer.from(this.tailText, "utf-8");
		if (buffer.length <= this.maxRollingBytes) {
			this.tailBytes = buffer.length;
			return;
		}

		let start = buffer.length - this.maxRollingBytes;
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
			start++;
		}

		const base = this.totalDecodedBytes - buffer.length;
		for (const position of [this.unread, this.draft]) {
			if (!position || position.head !== undefined) continue;
			const index = position.offset - base;
			if (index >= 0 && index < start) position.head = this.prefix(buffer.subarray(index));
		}

		this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
		this.tailText = buffer.subarray(start).toString("utf-8");
		this.tailBytes = byteLength(this.tailText);
	}

	/**
	 * The retained tail, for display and as the fallback of `readFullOutput()`. Clipping drops the partial
	 * first line of the tail. When the tail is only the end of one over-long line (plus blank lines),
	 * nothing is left, so it keeps the end of that line instead.
	 */
	private getRetainedText(): string {
		const clippedText = this.getSnapshotText();
		return clippedText.trim().length === 0 ? this.tailText : clippedText;
	}

	/** The retained tail within `maxBytes`, marked as truncated only when output is missing. */
	private readRetainedOutput(maxBytes: number): FullOutput {
		let bytes = Buffer.from(this.getRetainedText(), "utf-8");
		if (bytes.length > maxBytes) {
			let start = bytes.length - maxBytes;
			while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
			bytes = bytes.subarray(start);
		}
		const tail = bytes.toString("utf-8");
		const omitted = this.totalDecodedBytes - bytes.length;
		if (omitted === 0) {
			return { content: tail, truncated: false };
		}
		return { content: `[... ${omitted} bytes omitted ...]\n\n${tail}`, truncated: true };
	}

	private getSnapshotText(): string {
		if (this.tailStartsAtLineBoundary) {
			return this.tailText;
		}

		const firstNewline = this.tailText.indexOf("\n");
		return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines
		);
	}

	private ensureTempFile(): OutputFileStream {
		if (this.tempFile) {
			return this.tempFile;
		}
		const tempFile = createOutputFileStream(this.tempFilePrefix, ".log");
		this.tempFile = tempFile;
		for (const chunk of this.rawChunks) {
			tempFile.write(chunk);
		}
		this.rawChunks = [];
		return tempFile;
	}
}
