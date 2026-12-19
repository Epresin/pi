import {
	colorToHex,
	colorToOklch,
	colorToRgb,
	parseColor,
	type RgbColor,
	resetCapabilitiesCache,
	setCapabilities,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { generateCodexThemeColors } from "../src/modes/interactive/theme/codex-theme.ts";
import { generateSystemThemeColors, wcagContrast } from "../src/modes/interactive/theme/system-theme.ts";
import {
	getResolvedThemeColors,
	getThemeByName,
	getThemeExportColors,
	initTheme,
	isLightTheme,
	setTerminalColors,
	setTheme,
	type ThemeColor,
	theme,
} from "../src/modes/interactive/theme/theme.ts";
import { THEME_TOKENS } from "../src/modes/interactive/theme/theme-tokens.ts";

const rgb = (hex: string) => colorToRgb(parseColor(hex));
const DARK = { foreground: rgb("#cdd6f4"), background: rgb("#1e1e2e") };
const LIGHT = { foreground: rgb("#000"), background: rgb("#fff") };

afterEach(() => {
	resetCapabilitiesCache();
	setTerminalColors({});
	initTheme("dark");
});

describe("codex-theme", () => {
	it.each([
		{ input: DARK, appearance: "dark", accent: "#63a8f8", panel: "#42424f", keyword: "#cba6f7" },
		{ input: LIGHT, appearance: "light", accent: "#1c64c8", panel: "#f9f9f9", keyword: "#8839ef" },
	])(
		"defaults to a $appearance Codex palette without overriding readable text",
		({ input, appearance, accent, panel, keyword }) => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			setTerminalColors(input);
			initTheme();
			expect(theme.name).toBe("codex-theme");
			expect(theme.appearance).toBe(appearance);
			expect(Object.keys(theme.colors).sort()).toEqual(Object.keys(THEME_TOKENS).sort());
			expect(colorToHex(theme.colors.accent)).toBe(accent);
			expect(colorToHex(theme.colors.userMessageBg)).toBe(panel);
			expect(colorToHex(theme.colors.syntaxKeyword)).toBe(keyword);
			for (const token of ["text", "toolTitle", "userMessageText"] as const) {
				expect(theme.getFgAnsi(token)).toBe("\x1b[39m");
			}
		},
	);

	it("inherits the terminal's status hues and thinking borders without reusing its accent", () => {
		const palette = [
			"#21222c",
			"#ff5555",
			"#50fa7b",
			"#f1fa8c",
			"#bd93f9",
			"#ff79c6",
			"#8be9fd",
			"#f8f8f2",
			"#6272a4",
			"#ff6e6e",
			"#69ff94",
			"#ffffa5",
			"#d6acff",
			"#ff92df",
			"#a4ffff",
			"#ffffff",
		].map(rgb);
		const input = { background: rgb("#282a36"), foreground: rgb("#f8f8f2"), palette };
		const system = generateSystemThemeColors(input);
		const { colors } = generateCodexThemeColors(input, "truecolor");
		expect(colors.accent).toBe("#63a8f8");
		expect(colors.accent).not.toBe(system.colors.accent);
		// Contrast correction can change lightness without replacing the terminal's hue.
		for (const token of ["success", "error", "warning"] as const) {
			const hue = colorToOklch(parseColor(colors[token])).h;
			const original = colorToOklch(parseColor(system.colors[token])).h;
			expect(Math.abs(hue - original)).toBeLessThan(5);
		}
		for (const token of ["thinkingHigh", "bashMode"] as const) {
			expect(colors[token]).toBe(system.colors[token]);
		}
	});

	it("uses the system fallback while pending or without a background", () => {
		for (const input of [{}, { foreground: DARK.foreground }, { ...DARK, saturation: 0 }]) {
			expect(generateCodexThemeColors(input, "truecolor")).toEqual(generateSystemThemeColors(input));
		}
	});

	it.each(["truecolor", "256color"] as const)("keeps text readable on its actual %s surfaces", (mode) => {
		setCapabilities({ images: null, trueColor: mode === "truecolor", hyperlinks: false });
		for (const input of [
			DARK,
			LIGHT,
			{ background: rgb("#1e1e1e") },
			{ background: rgb("#fdf6e3"), foreground: rgb("#657b83") },
			// At mid-gray, a single foreground must work on the terminal and on differently tinted panels.
			{ background: rgb("#747474"), foreground: rgb("#fff") },
			{ background: rgb("#808080"), foreground: rgb("#fff") },
		]) {
			setTerminalColors(input);
			initTheme("codex-theme");
			const c = theme.colors;
			const tools = [
				input.background,
				colorToRgb(c.toolSuccessBg),
				colorToRgb(c.toolErrorBg),
				colorToRgb(c.toolPendingBg),
			];
			const user = colorToRgb(c.userMessageBg);
			const custom = colorToRgb(c.customMessageBg);
			const selected = colorToRgb(c.selectedBg);
			const check = (token: ThemeColor, surfaces: RgbColor[]) => {
				const ratio = Math.min(...surfaces.map((surface) => wcagContrast(colorToRgb(c[token]), surface)));
				expect(ratio, `${mode} ${token} on ${colorToHex(c.userMessageBg)}`).toBeGreaterThanOrEqual(4.5);
			};
			check("text", [input.background, selected]);
			check("userMessageText", [user]);
			check("customMessageText", [custom]);
			check("searchMatchText", [colorToRgb(c.searchMatchBg)]);
			check("thinkingText", [input.background]);
			for (const token of ["toolTitle", "toolOutput"] as const) check(token, tools);
			for (const token of ["accent", "muted", "success", "error", "warning"] as const)
				check(token, [...tools, selected]);
			for (const token of ["mdLink", "mdCode", "syntaxString", "syntaxComment", "syntaxKeyword"] as const) {
				check(token, [...tools, user, custom]);
			}
		}
	});

	it("uses visible 256-color tints and distinct status markers on white without quantizing HTML", () => {
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
		setTerminalColors(LIGHT);
		initTheme();
		expect(theme.getBgAnsi("userMessageBg")).toMatch(/^\x1b\[48;5;\d+m$/);
		expect(theme.getFgAnsi("accent")).toMatch(/^\x1b\[38;5;\d+m$/);
		expect(colorToRgb(theme.colors.userMessageBg)).not.toEqual(LIGHT.background);
		const success = colorToRgb(theme.colors.success);
		const error = colorToRgb(theme.colors.error);
		expect(success.g).toBeGreaterThan(success.r);
		expect(error.r).toBeGreaterThan(error.g);
		expect(getResolvedThemeColors()).toMatchObject({ accent: "#1c64c8", userMessageBg: "#f9f9f9" });
		expect(getThemeExportColors()).toEqual({});
		expect(isLightTheme()).toBe(true);
	});

	it("keeps invalid theme names distinct from no setting", () => {
		expect(getThemeByName("missing-theme")).toBeUndefined();
		expect(setTheme("missing-theme").success).toBe(false);
		expect(theme.name).toBe("system");
	});
});
