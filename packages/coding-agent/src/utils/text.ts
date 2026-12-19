/** Split a leading UTF-8 byte order mark from decoded text. */
export function splitBom(content: string): { bom: string; text: string } {
	return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

/** Remove a leading UTF-8 byte order mark from decoded text. */
export function stripBom(content: string): string {
	return splitBom(content).text;
}

/** Count line breaks without allocating an array of lines for a large file. */
export function countLineFeeds(text: string, start = 0, end = text.length): number {
	let count = 0;
	for (let index = text.indexOf("\n", start); index !== -1 && index < end; index = text.indexOf("\n", index + 1)) {
		count++;
	}
	return count;
}

/** Count logical lines. A final newline terminates a line rather than starting another. */
export function countTextLines(text: string): number {
	return countLineFeeds(text) + (text && !text.endsWith("\n") ? 1 : 0);
}

/** Last redraw of a terminal line. Trailing carriage returns include the CR of CRLF. */
export function lastLineFrame(line: string): { start: number; end: number } {
	let end = line.length;
	while (end && line[end - 1] === "\r") end--;
	return { start: end ? line.lastIndexOf("\r", end - 1) + 1 : 0, end };
}
