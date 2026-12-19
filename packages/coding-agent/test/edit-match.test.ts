// Exact anchors must remain unique even if normalization would erase or merge them.
import { describe, expect, it } from "vitest";
import { applyEditsToNormalizedContent, fuzzyFindText } from "../src/core/tools/edit-diff.ts";

describe("edit target uniqueness", () => {
	const spaces = { oldText: "  ", newText: "_" };

	it("does not insert at a missing whitespace anchor", () => {
		expect(() => applyEditsToNormalizedContent("x", [spaces], "a")).toThrow(/Could not find/);
	});

	it("can replace one literal whitespace anchor", () => {
		expect(applyEditsToNormalizedContent("a  b", [spaces], "a").newContent).toBe("a_b");
	});

	it("never promotes an empty or missing whitespace-only line into a fuzzy insertion", () => {
		for (const oldText of ["", "  ", "  \n"]) {
			expect(fuzzyFindText("a\nb", oldText).found).toBe(false);
			expect(() => applyEditsToNormalizedContent("a\nb", [{ oldText, newText: "x" }], "a")).toThrow();
		}
		expect(applyEditsToNormalizedContent("a  \nb", [{ oldText: "  \n", newText: "\n" }], "a").newContent).toBe(
			"a\nb",
		);
	});

	it.each([
		["aaa", "aa"],
		["ababa", "aba"],
		["   ", "  "],
		["e\u0301e\u0301", "e"],
		["ａａａ", "aa"],
	])("rejects ambiguous matches in '%s'", (file, oldText) => {
		expect(() => applyEditsToNormalizedContent(file, [{ oldText, newText: "_" }], "a")).toThrow(
			/Found 2 occurrences/,
		);
	});

	it("cannot move a whitespace match to another line because a sibling edit is fuzzy", () => {
		const edits = [spaces, { oldText: '"b"', newText: "updated" }];
		expect(() => applyEditsToNormalizedContent("a  \n“b”\nc\u00a0\u00a0d", edits, "a")).toThrow(/whitespace-only/);
	});
});
