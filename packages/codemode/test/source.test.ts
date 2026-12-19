import { describe, expect, it } from "vitest";
import { CodemodeSourceError, parseCodemodeSource } from "../src/source.ts";

describe("parseCodemodeSource", () => {
	it("returns plain code unchanged", () => {
		expect(parseCodemodeSource("text('hi')")).toEqual({ code: "text('hi')", options: {} });
		expect(parseCodemodeSource("// just a comment\nreturn 1")).toEqual({
			code: "// just a comment\nreturn 1",
			options: {},
		});
	});

	it("parses the options line and keeps line numbers", () => {
		expect(parseCodemodeSource('// @options: {"max_output_tokens": 10}\nconst a = 1;\ntext(a)')).toEqual({
			code: "\nconst a = 1;\ntext(a)",
			options: { maxOutputTokens: 10 },
		});
		expect(parseCodemodeSource('  // @options:{"max_output_tokens":0}\r\ntext(1)').options).toEqual({
			maxOutputTokens: 0,
		});
		expect(parseCodemodeSource("// @options: {}\ntext(1)")).toEqual({ code: "\ntext(1)", options: {} });
	});

	it("only treats the first line as an options line", () => {
		expect(parseCodemodeSource("// @optionsx {}\ntext(1)").options).toEqual({});
		expect(parseCodemodeSource('text("// @options: {}")').options).toEqual({});
	});

	// #10631: an options line after the first line used to be ignored.
	it("rejects an options line that is not the first line", () => {
		const cases: [string, number][] = [
			['// count things\n// @options: {"max_output_tokens": 1000}\nwhile (true) {}', 2],
			['\n  // @options: {"max_output_tokens": 1000}\nwhile (true) {}', 2],
			['text(1)\r\n// @options: {"max_output_tokens": 1}', 2],
			['// @options: {"max_output_tokens": 1}\ntext(1)\n// @options: {"max_output_tokens": 2}', 3],
		];
		for (const [input, line] of cases) {
			expect(() => parseCodemodeSource(input), input).toThrow(CodemodeSourceError);
			expect(() => parseCodemodeSource(input), input).toThrow(
				`The // @options: line must be the first line of the input; found one on line ${line}`,
			);
		}
	});

	it("rejects empty input and invalid options", () => {
		const cases: [string, string | RegExp][] = [
			["", /Expected JavaScript source text \(non-empty\)/],
			["  \n", /Expected JavaScript source text \(non-empty\)/],
			["// @options:\ntext(1)", /@options must be a JSON object/],
			["// @options: {max_output_tokens: 1}\ntext(1)", /@options must be valid JSON/],
			["// @options: [1]\ntext(1)", /@options must be a JSON object/],
			['// @options: {"yield": 1}\ntext(1)', "@options only supports `max_output_tokens`; got `yield`"],
			[
				'// @options: {"max_output_tokens": 1.5}\ntext(1)',
				"@options field `max_output_tokens` must be a non-negative safe integer",
			],
			['// @options: {"timeout_ms": 200}\ntext(1)', /got `timeout_ms`/],
			['// @options: {"wait_ms": 30000}\ntext(1)', /only supports `max_output_tokens`; got `wait_ms`/],
			['// @options: {"max_output_tokens": 10,"wait_ms": 0}\ntext(1)', /got `wait_ms`/],
			['// @options: {"max_output_tokens": -1}\ntext(1)', /`max_output_tokens` must be a non-negative safe integer/],
			[
				'// @options: {"max_output_tokens": "10"}\ntext(1)',
				/`max_output_tokens` must be a non-negative safe integer/,
			],
			[
				'// @options: {"max_output_tokens": 1}',
				"The @options line must be followed by JavaScript source on subsequent lines",
			],
			[
				'// @options: {"max_output_tokens": 1}\n  \n',
				"The @options line must be followed by JavaScript source on subsequent lines",
			],
		];
		for (const [input, message] of cases) {
			expect(() => parseCodemodeSource(input), input).toThrow(CodemodeSourceError);
			expect(() => parseCodemodeSource(input), input).toThrow(message);
		}
	});
});
