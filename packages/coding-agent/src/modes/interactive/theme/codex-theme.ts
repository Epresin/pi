/** Codex accents and syntax on Pi's terminal-derived palette. Generated only when the theme changes. */
import {
	colorToHex,
	colorToRgb,
	indexedColor,
	parseColor,
	type RgbColor,
	rgbColor,
	type TerminalColorMode,
} from "@earendil-works/pi-tui";
import {
	generateSystemThemeColors,
	relativeLuminance,
	type SystemThemeColors,
	type SystemThemeInput,
} from "./system-theme.ts";
import type { ThemeBg, ThemeColor, ThemeToken } from "./theme-tokens.ts";

export const CODEX_THEME_NAME = "codex-theme";

const MIN_CONTRAST = 4.5;
const BLACK = rgbColor(0, 0, 0);
const WHITE = rgbColor(255, 255, 255);

// Preferred dark (Mocha) and light (Latte) colors, before checking the surfaces behind the code.
const SYNTAX = [
	["syntaxKeyword", "#cba6f7", "#8839ef"],
	["syntaxFunction", "#89b4fa", "#1e66f5"],
	["syntaxString", "#a6e3a1", "#40a02b"],
	["syntaxNumber", "#fab387", "#fe640b"],
	["syntaxType", "#f9e2af", "#df8e1d"],
	["syntaxOperator", "#89dceb", "#04a5e5"],
	["syntaxPunctuation", "#9399b2", "#7c7f93"],
	["syntaxVariable", "#cdd6f4", "#4c4f69"],
	["syntaxComment", "#6c7086", "#9ca0b0"],
] as const;

/** Keep the system theme's pending and no-background fallbacks, including its ANSI and dim attributes. */
export function generateCodexThemeColors(input: SystemThemeInput, mode: TerminalColorMode): SystemThemeColors {
	const base = generateSystemThemeColors(input);
	const { background, foreground } = input;
	if (!background || input.saturation === 0) return base;

	const { colors } = base;
	const light = base.appearance === "light";
	const ink = light ? BLACK : WHITE;
	const blue = light ? rgbColor(28, 100, 200) : rgbColor(99, 168, 248);
	const secondary = blend(background, foreground ?? ink, 0.6);
	const resolved = (token: ThemeToken) => colorToRgb(parseColor(colors[token]));

	// Pick the actual panel colors first. Near mid-gray even pure black/white may not work on a tint.
	const panelContrast = contrastAgainst([ink], light ? "lighter" : "darker");
	// A small tint (notably 2% black on white) can otherwise round back to the canvas in 256 colors.
	const canvas = relativeLuminance(background);
	const visiblePanel = (level: number) => panelContrast(level) && level !== canvas;
	const panel = (token: ThemeBg, preferred = resolved(token)) => {
		const adjusted = fitColor(preferred, background, panelContrast);
		colors[token] = mode === "256color" ? nearestAnsi(adjusted, visiblePanel) : colorToHex(adjusted);
		return resolved(token);
	};
	const user = panel("userMessageBg", blend(background, ink, light ? 0.02 : 0.16));
	const custom = panel("customMessageBg");
	const selected = panel("selectedBg");
	const search = panel("searchMatchBg");
	const tools = [background, panel("toolPendingBg"), panel("toolSuccessBg"), panel("toolErrorBg")];

	// One token can be painted on several surfaces, including unframed tool rows on the terminal itself.
	const paint = (token: ThemeColor, surfaces: RgbColor[], preferred = resolved(token)) => {
		const contrast = contrastAgainst(surfaces, light ? "darker" : "lighter");
		// Preserve SGR 39 for body text when the terminal foreground is already readable.
		if (preferred === foreground && contrast(relativeLuminance(preferred))) {
			colors[token] = "";
			return;
		}
		const adjusted = fitColor(preferred, ink, contrast);
		colors[token] = mode === "256color" ? nearestAnsi(adjusted, contrast) : colorToHex(adjusted);
	};
	const controls = [...tools, selected];
	const messages = [...tools, user, custom];
	paint("text", [background, selected], foreground);
	paint("userMessageText", [user], foreground);
	paint("toolTitle", tools, foreground);
	paint("accent", controls, blue);
	paint("borderAccent", [background], blue);
	paint("customMessageLabel", [...controls, custom], blue);
	paint("mdLink", messages, blue);
	paint("muted", [...controls, custom], secondary);
	paint("toolOutput", tools, secondary);
	paint("thinkingText", [background], secondary);
	paint("mdQuote", messages, secondary);
	colors.mdLinkUrl = colors.mdQuote;
	paint("customMessageText", [...tools, custom]);
	paint("searchMatchText", [search]);
	for (const token of ["success", "warning", "error"] as const) paint(token, controls);
	for (const [token, darkColor, lightColor] of SYNTAX) {
		paint(token, messages, colorToRgb(parseColor(light ? lightColor : darkColor)));
	}
	colors.mdHeading = colors.syntaxFunction;
	colors.mdCode = colors.syntaxString;
	colors.mdCodeBlock = colors.syntaxVariable;
	return base;
}

/** Codex tints in sRGB, dropping fractional channels before checking the terminal's contrast. */
function blend(from: RgbColor, to: RgbColor, amount: number): RgbColor {
	const channel = (a: number, b: number) => Math.floor(a + (b - a) * amount);
	return { r: channel(from.r, to.r), g: channel(from.g, to.g), b: channel(from.b, to.b) };
}

type Contrast = (luminance: number) => boolean;

/** Apply WCAG contrast in one direction. Near mid-gray both black and white can pass on just one panel. */
function contrastAgainst(surfaces: RgbColor[], direction: "lighter" | "darker"): Contrast {
	const levels = surfaces.map(relativeLuminance);
	if (direction === "lighter") {
		const minimum = (Math.max(...levels) + 0.05) * MIN_CONTRAST;
		return (l) => l + 0.05 >= minimum;
	}
	const maximum = (Math.min(...levels) + 0.05) / MIN_CONTRAST;
	return (l) => l + 0.05 <= maximum;
}

/** Move only as far as needed toward the original canvas (panels) or black/white (text). */
function fitColor(preferred: RgbColor, endpoint: RgbColor, safe: Contrast) {
	if (safe(relativeLuminance(preferred))) return rgbColor(preferred.r, preferred.g, preferred.b);
	let low = 0;
	let high = 1;
	for (let step = 0; step < 10; step++) {
		const middle = (low + high) / 2;
		if (safe(relativeLuminance(blend(preferred, endpoint, middle)))) high = middle;
		else low = middle;
	}
	const color = blend(preferred, endpoint, high);
	return rgbColor(color.r, color.g, color.b);
}

// Slots 0–15 are terminal-owned. The fixed xterm palette includes both black and white.
const ANSI_COLORS = Array.from({ length: 240 }, (_, i) => {
	const rgb = colorToRgb(indexedColor(i + 16));
	return { index: i + 16, rgb, luminance: relativeLuminance(rgb) };
});

/** Quantize under the contrast constraint, rather than losing contrast during final ANSI conversion. */
function nearestAnsi(preferred: RgbColor, safe: Contrast): number {
	let best = 16;
	let distance = Infinity;
	for (const entry of ANSI_COLORS) {
		if (!safe(entry.luminance)) continue;
		const r = preferred.r - entry.rgb.r;
		const g = preferred.g - entry.rgb.g;
		const b = preferred.b - entry.rgb.b;
		// Penalize changes in channel separation so a status color doesn't turn gray just to match brightness.
		const chroma = (r - g) ** 2 + (g - b) ** 2 + (b - r) ** 2;
		const d = r * r + g * g + b * b + chroma / 2;
		if (d < distance) {
			best = entry.index;
			distance = d;
		}
	}
	return best;
}
