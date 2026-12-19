// Model reads use a byte cursor in the decoded stream, not an index in the UI preview.
import { readFileSync, rmSync, truncateSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

describe("OutputAccumulator.readSince", () => {
	it("does not advance on a split character, a preview or an uncommitted read", () => {
		const output = new OutputAccumulator();
		const data = Buffer.from("a中文\n");
		output.append(data.subarray(0, 2));
		const first = output.readSince(0);
		expect(first).toMatchObject({ content: "a", end: 1, omittedBytes: 0 });
		output.append(data.subarray(2, 3));
		expect(output.readSince(first.end)).toMatchObject({ content: "", end: 1, omittedBytes: 0 });
		output.append(data.subarray(3));
		output.finish();
		expect(output.snapshot().content).toBe("a中文\n");
		expect(output.readSince(0).content).toBe("a中文\n");
		const next = output.readSince(first.end);
		expect(next).toMatchObject({ content: "中文\n", end: 8, omittedBytes: 0 });
		expect(output.readSince(next.end).content).toBe("");
	});

	it("applies the line limit to the unread portion and preserves the final newline", async () => {
		const output = new OutputAccumulator({ maxLines: 2 });
		output.append(Buffer.from("A\nB\n"));
		const first = output.readSince(0);
		output.append(Buffer.from("中\n"));
		output.finish();
		await output.closeTempFile();
		const file = output.snapshot().fullOutputFile;
		if (file?.kind !== "saved") throw new Error("Missing output log");
		try {
			expect(output.readSince(0)).toMatchObject({ head: "A\n", content: "中\n", omittedBytes: 2, end: 8 });
			expect(output.readSince(first.end)).toMatchObject({ content: "中\n", omittedBytes: 0, end: 8 });
			expect(readFileSync(file.path, "utf8")).toBe("A\nB\n中\n");
		} finally {
			rmSync(file.path);
		}
	});

	it.each([
		[8, "", "字字\n", 144],
		[15, "字", "字字字\n", 138],
	] as const)(
		"preserves UTF-8 boundaries after rolling eviction (%i bytes)",
		async (maxBytes, head, content, omittedBytes) => {
			const output = new OutputAccumulator({ maxBytes });
			output.append(Buffer.from("old\n"));
			const first = output.readSince(0);
			const long = `${"字".repeat(50)}\n`;
			output.append(Buffer.from(long));
			const next = output.readSince(first.end);
			output.append(Buffer.from("last"));
			output.finish();
			await output.closeTempFile();
			const file = output.snapshot().fullOutputFile;
			if (file?.kind !== "saved") throw new Error("Missing output log");
			try {
				expect(next).toEqual({ end: 155, head, content, omittedBytes, fullOutputFile: file });
				expect(output.readSince(next.end)).toMatchObject({ content: "last", omittedBytes: 0, end: 159 });
				expect(await output.readFullOutput(1024)).toEqual({ content: `old\n${long}last`, truncated: false });
			} finally {
				rmSync(file.path);
			}
		},
	);

	it.each([true, false])("keeps the right start across rolling eviction (draft accepted: %s)", async (accepted) => {
		const output = new OutputAccumulator({ maxBytes: 24, maxLines: 6 });
		output.append(Buffer.from("before\n"));
		const draft = output.readSince(0);
		output.append(Buffer.from(`begin\n${"x".repeat(200)}\n`));
		output.append(Buffer.from(`${"y".repeat(200)}\nend\n`));
		output.finish();
		await output.closeTempFile();
		const file = output.fullOutputFile;
		if (file?.kind !== "saved") throw new Error("Missing output log");
		try {
			const seen = accepted ? draft.end : 0;
			const delta = output.readSince(seen);
			expect(delta).toMatchObject({
				head: accepted ? "begin\n" : "before\n",
				content: "end\n",
				omittedBytes: accepted ? 402 : 408,
			});
			expect(output.readSince(seen)).toEqual(delta);
			expect(output.readSince(delta.end).content).toBe("");
		} finally {
			rmSync(file.path);
		}
	});

	it("keeps one third of the lines at the start, then spends the remaining limit on the end", async () => {
		const output = new OutputAccumulator({ maxLines: 6 });
		output.append(Buffer.from("1\n2\n3\n4\n5\n6\n7\n8\n"));
		output.finish();
		await output.closeTempFile();
		const file = output.fullOutputFile;
		if (file?.kind !== "saved") throw new Error("Missing output log");
		try {
			expect(output.readSince(0)).toMatchObject({ head: "1\n2\n", content: "5\n6\n7\n8\n", omittedBytes: 4 });
			expect(output.snapshot().content).toBe("3\n4\n5\n6\n7\n8");
		} finally {
			rmSync(file.path);
		}
	});

	it("does not cut an ANSI sequence between deliveries or hold it back after exit", () => {
		const output = new OutputAccumulator();
		output.append(Buffer.from("first\n\x1b[3"));
		expect(output.readSince(0)).toMatchObject({ content: "first\n", end: 6 });
		expect(output.readSince(6)).toMatchObject({ content: "", end: 6 });
		output.append(Buffer.from("2mnext\x1b["));
		const second = output.readSince(6);
		expect(second.content).toBe("\x1b[32mnext");
		output.finish();
		expect(output.readSince(second.end).content).toBe("\x1b[");
	});

	it.each(["missing", "truncated"])("retains the latest output when the live log is %s", async (state) => {
		const output = new OutputAccumulator({ maxBytes: 8 });
		output.append(Buffer.from(`${"a".repeat(128)}\nend\n`));
		const file = output.readSince(0).fullOutputFile;
		output.finish();
		await output.closeTempFile();
		if (file?.kind !== "saved") throw new Error("Missing output log");
		try {
			if (state === "missing") rmSync(file.path);
			else truncateSync(file.path, 10);
			expect(await output.readFullOutput(1024)).toEqual({
				content: "[... 129 bytes omitted ...]\n\nend\n",
				truncated: true,
			});
			expect(output.snapshot().fullOutputFile?.kind).toBe("failed");
			expect(output.readSince(0)).toMatchObject({ content: "end\n", fullOutputFile: { kind: "failed" } });
		} finally {
			rmSync(file.path, { force: true });
		}
	});
});
