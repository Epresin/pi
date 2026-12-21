/**
 * Interactive dashboard adapted from @tmustier/pi-usage-extension 0.10.2.
 * Copyright (c) 2026 Thomas Mustier. MIT; see THIRD_PARTY_NOTICES/pi-usage-extension.txt.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	Input,
	type Keybinding,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { getSettingsPath } from "../../config.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import { oneLine } from "../../core/tools/render-utils.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import { formatKeyText } from "../../modes/interactive/components/keybinding-hints.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { shortenHomePath } from "../../utils/paths.ts";
import { stripBom } from "../../utils/text.ts";
import {
	type ModelStats,
	type ProviderStats,
	TAB_ORDER,
	type TabName,
	type TotalStats,
	type UsageData,
} from "./data.ts";
import {
	buildGraphCsv,
	buildInsightsJson,
	buildTableCsv,
	exportFileName,
	parseExportDirSetting,
	resolveExportDir,
} from "./export.ts";
import {
	buildGraphModel,
	GROUP_LABELS,
	GROUP_ORDER,
	type GraphGroupBy,
	type GraphMetric,
	type GraphModel,
	METRIC_LABELS,
	METRIC_ORDER,
	renderChart,
	TOTAL_SERIES_KEY,
} from "./graph.ts";

type ViewMode = "table" | "insights" | "graph";

const VIEW_CYCLE: ViewMode[] = ["graph", "table", "insights"];
const KEY_LABELS: Readonly<Record<string, string>> = {
	up: "↑",
	down: "↓",
	left: "←",
	right: "→",
	escape: "esc",
	pageUp: "pgup",
	pageDown: "pgdn",
};

const VIEW_LABELS: Record<ViewMode, string> = {
	graph: "Graphs",
	table: "Table",
	insights: "Insights",
};

// =============================================================================
// Column Configuration
// =============================================================================

interface DataColumn {
	label: string;
	width: number;
	dimmed?: boolean;
	getValue: (stats: TotalStats) => string;
}

interface TableLayoutCandidate {
	columns: DataColumn[];
	minNameWidth: number;
	compact?: boolean;
}

interface TableLayout {
	columns: DataColumn[];
	nameWidth: number;
	tableWidth: number;
	compact: boolean;
}

const MAX_NAME_COL_WIDTH = 26;

const SESSIONS_COLUMN: DataColumn = {
	label: "Sessions",
	width: 9,
	getValue: (s) => formatNumber(s.sessions),
};

const MSGS_COLUMN: DataColumn = {
	label: "Msgs",
	width: 9,
	getValue: (s) => formatNumber(s.messages),
};

const COST_COLUMN: DataColumn = {
	label: "Cost",
	width: 9,
	getValue: (s) => formatCost(s.cost),
};

const TOKENS_COLUMN: DataColumn = {
	label: "Tokens",
	width: 9,
	getValue: (s) => formatTokens(s.tokens.total),
};

const INPUT_COLUMN: DataColumn = {
	label: "↑In",
	width: 8,
	dimmed: true,
	// Include cacheWrite so this reflects fresh input tokens sent this turn,
	// even for providers like Anthropic that split cached prompt creation out
	// from the regular input token count.
	getValue: (s) => formatTokens(s.tokens.input + s.tokens.cacheWrite),
};

const OUTPUT_COLUMN: DataColumn = {
	label: "↓Out",
	width: 8,
	dimmed: true,
	getValue: (s) => formatTokens(s.tokens.output),
};

const CACHE_COLUMN: DataColumn = {
	label: "Cache",
	width: 8,
	dimmed: true,
	getValue: (s) => formatTokens(s.tokens.cacheRead + s.tokens.cacheWrite),
};

const FULL_DATA_COLUMNS: DataColumn[] = [
	SESSIONS_COLUMN,
	MSGS_COLUMN,
	COST_COLUMN,
	TOKENS_COLUMN,
	INPUT_COLUMN,
	OUTPUT_COLUMN,
	CACHE_COLUMN,
];

const TABLE_LAYOUTS: TableLayoutCandidate[] = [
	{ columns: FULL_DATA_COLUMNS, minNameWidth: MAX_NAME_COL_WIDTH },
	{ columns: [SESSIONS_COLUMN, MSGS_COLUMN, COST_COLUMN, TOKENS_COLUMN], minNameWidth: 14, compact: true },
	{ columns: [SESSIONS_COLUMN, COST_COLUMN, TOKENS_COLUMN], minNameWidth: 12, compact: true },
	{ columns: [COST_COLUMN, TOKENS_COLUMN], minNameWidth: 10, compact: true },
	{ columns: [COST_COLUMN], minNameWidth: 8, compact: true },
];

// =============================================================================
// Formatting Helpers
// =============================================================================

function formatCost(cost: number): string {
	if (cost === 0) return "-";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	if (cost < 10) return `$${cost.toFixed(2)}`;
	if (cost < 100) return `$${cost.toFixed(1)}`;
	return `$${Math.round(cost)}`;
}

function formatTokens(count: number): string {
	if (count === 0) return "-";
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatNumber(n: number): string {
	if (n === 0) return "-";
	return n.toLocaleString();
}

// Compact axis/legend formatters for the graph view.
function formatAxisCost(v: number): string {
	if (v === 0) return "$0";
	if (v < 1) return `$${v.toFixed(2)}`;
	if (v < 100) return `$${v.toFixed(1)}`;
	if (v < 10_000) return `$${Math.round(v)}`;
	if (v < 1_000_000) return `$${(v / 1000).toFixed(1)}k`;
	return `$${(v / 1_000_000).toFixed(2)}M`;
}

function formatAxisCount(v: number): string {
	if (v === 0) return "0";
	if (v < 1000) return String(Math.round(v));
	if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k`;
	if (v < 1_000_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
	return `${(v / 1_000_000_000).toFixed(1)}B`;
}

// Use the host palette for both the lines and legend, including on light terminals.
const SERIES_COLORS = [
	"text",
	"accent",
	"syntaxKeyword",
	"warning",
	"success",
	"syntaxOperator",
	"error",
	"muted",
] as const;

function padLeft(s: string, len: number): string {
	const vis = visibleWidth(s);
	if (vis >= len) return s;
	return " ".repeat(len - vis) + s;
}

function padRight(s: string, len: number): string {
	const vis = visibleWidth(s);
	if (vis >= len) return s;
	return s + " ".repeat(len - vis);
}

function sumColumnWidths(columns: DataColumn[]): number {
	return columns.reduce((sum, col) => sum + col.width, 0);
}

function fitCell(s: string, len: number, align: "left" | "right" = "left"): string {
	if (len <= 0) return "";
	const truncated = truncateToWidth(s, len);
	return align === "right" ? padLeft(truncated, len) : padRight(truncated, len);
}

function pickFittingText(width: number, variants: string[]): string {
	for (const variant of variants) {
		if (visibleWidth(variant) <= width) return variant;
	}
	return variants[variants.length - 1] || "";
}

function getTableLayout(width: number): TableLayout {
	const safeWidth = Math.max(width, 0);

	for (const candidate of TABLE_LAYOUTS) {
		const columnsWidth = sumColumnWidths(candidate.columns);
		const nameWidth = Math.min(MAX_NAME_COL_WIDTH, Math.max(safeWidth - columnsWidth, 0));
		if (nameWidth >= candidate.minNameWidth) {
			return {
				columns: candidate.columns,
				nameWidth,
				tableWidth: nameWidth + columnsWidth,
				compact: candidate.compact ?? false,
			};
		}
	}

	const fallback = TABLE_LAYOUTS[TABLE_LAYOUTS.length - 1]!;
	const fallbackColumnsWidth = sumColumnWidths(fallback.columns);
	const fallbackNameWidth = Math.min(MAX_NAME_COL_WIDTH, Math.max(safeWidth - fallbackColumnsWidth, 0));
	return {
		columns: fallback.columns,
		nameWidth: fallbackNameWidth,
		tableWidth: fallbackNameWidth + fallbackColumnsWidth,
		compact: fallback.compact ?? false,
	};
}

// =============================================================================
// Component
// =============================================================================

const TAB_LABELS: Record<TabName, string> = {
	today: "Today",
	thisWeek: "This Week",
	lastWeek: "Last Week",
	thisMonth: "This Month",
	last30Days: "Last 30 Days",
	allTime: "All Time",
};

export class UsageComponent {
	private activeTab: TabName = "allTime";
	private viewMode: ViewMode = "graph";
	private readonly data: UsageData;
	private selectedIndex = 0;
	private readonly expanded = new Set<string>();
	private providerOrder: string[] = [];
	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly kb: KeybindingsManager;
	private readonly done: () => void;
	private readonly border: DynamicBorder;
	private scroll = 0;
	private pageSize = 1;
	private followSelection = true;
	private cached?: { width: number; rows: number; lines: string[] };

	// Graph explorer state.
	private graphMetric: GraphMetric = "cost";
	private graphGroupBy: GraphGroupBy = "provider";
	private graphCumulative = true;
	private exportNote: { text: string; ok: boolean } | null = null;
	private readonly tableHidden = new Set<string>();
	private readonly filter = new Input({ prompt: "/ " });
	private tableFilterEditing = false;
	private readonly graphHidden = new Set<string>();
	private graphLegendIndex = 0;

	constructor(tui: TUI, theme: Theme, kb: KeybindingsManager, data: UsageData, done: () => void) {
		this.tui = tui;
		this.theme = theme;
		this.kb = kb;
		this.border = new DynamicBorder((s) => theme.fg("border", s));
		this.done = done;
		this.data = data;
		this.updateProviderOrder();
	}

	private updateProviderOrder(): void {
		const stats = this.data[this.activeTab];
		this.providerOrder = Array.from(stats.providers.entries())
			.sort((a, b) => b[1].cost - a[1].cost)
			.map(([name]) => name);
		this.clampTableSelection();
	}

	private clampTableSelection(): void {
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.visibleTable().providers.size - 1));
	}

	/**
	 * The table slice after hides and the text filter. A filter matches a
	 * provider name (whole provider stays) or individual model names, in which
	 * case the provider row is synthesized from just the matching models so
	 * the totals row and exports reflect exactly what is on screen.
	 */
	private visibleTable(): { providers: Map<string, ProviderStats>; totals: TotalStats } {
		const stats = this.data[this.activeTab];
		const q = this.filter.getValue().trim().toLowerCase();
		// Always iterate providerOrder so the map is cost-sorted — selection
		// indexes and rendered rows must agree on ordering.
		const providers = new Map<string, ProviderStats>();
		for (const name of this.providerOrder) {
			if (this.tableHidden.has(name)) continue;
			const full = stats.providers.get(name)!;
			if (!q || name.toLowerCase().includes(q)) {
				providers.set(name, full);
				continue;
			}
			const models = new Map(Array.from(full.models).filter(([model]) => model.toLowerCase().includes(q)));
			if (models.size === 0) continue;
			const synth: ProviderStats = {
				messages: 0,
				cost: 0,
				tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				sessions: new Set<string>(),
				models,
			};
			for (const model of models.values()) {
				synth.messages += model.messages;
				synth.cost += model.cost;
				synth.tokens.total += model.tokens.total;
				synth.tokens.input += model.tokens.input;
				synth.tokens.output += model.tokens.output;
				synth.tokens.cacheRead += model.tokens.cacheRead;
				synth.tokens.cacheWrite += model.tokens.cacheWrite;
				for (const s of model.sessions) synth.sessions.add(s);
			}
			providers.set(name, synth);
		}
		if (!q && this.tableHidden.size === 0) return { providers, totals: stats.totals };

		const totals: TotalStats = {
			sessions: 0,
			messages: 0,
			cost: 0,
			tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const sessions = new Set<string>();
		for (const provider of providers.values()) {
			totals.messages += provider.messages;
			totals.cost += provider.cost;
			totals.tokens.total += provider.tokens.total;
			totals.tokens.input += provider.tokens.input;
			totals.tokens.output += provider.tokens.output;
			totals.tokens.cacheRead += provider.tokens.cacheRead;
			totals.tokens.cacheWrite += provider.tokens.cacheWrite;
			for (const s of provider.sessions) sessions.add(s);
		}
		totals.sessions = sessions.size;
		return { providers, totals };
	}

	handleInput(data: string): void {
		const kb = this.kb;
		this.cached = undefined;
		this.exportNote = null;
		if (this.tableFilterEditing) {
			// While typing a query, printable keys belong to the filter, not the dashboard.
			if (kb.matches(data, "tui.select.cancel")) {
				this.filter.setValue("");
				this.tableFilterEditing = false;
			} else if (kb.matches(data, "tui.select.confirm")) {
				this.tableFilterEditing = false;
			} else {
				this.filter.handleInput(data);
			}
			this.clampTableSelection();
		} else if (kb.matches(data, "tui.select.cancel") || kb.matches(data, "app.usage.close")) {
			this.done();
			return;
		} else if (kb.matches(data, "app.usage.view")) {
			this.viewMode = VIEW_CYCLE[(VIEW_CYCLE.indexOf(this.viewMode) + 1) % VIEW_CYCLE.length];
			this.scroll = 0;
			this.followSelection = true;
		} else if (kb.matches(data, "app.usage.nextPeriod") || kb.matches(data, "app.usage.previousPeriod")) {
			const step = kb.matches(data, "app.usage.nextPeriod") ? 1 : -1;
			this.activeTab = TAB_ORDER[(TAB_ORDER.indexOf(this.activeTab) + step + TAB_ORDER.length) % TAB_ORDER.length];
			this.graphLegendIndex = 0;
			this.updateProviderOrder();
			this.scroll = 0;
			this.followSelection = true;
		} else if (kb.matches(data, "app.usage.export")) {
			this.exportCurrentView();
		} else if (kb.matches(data, "tui.select.pageDown") || kb.matches(data, "tui.select.pageUp")) {
			this.scroll += kb.matches(data, "tui.select.pageDown") ? this.pageSize : -this.pageSize;
			this.followSelection = false;
		} else if (this.viewMode === "insights") {
			if (kb.matches(data, "tui.select.up")) this.scroll--;
			if (kb.matches(data, "tui.select.down")) this.scroll++;
		} else {
			this.followSelection = true;
			if (this.viewMode === "table") this.handleTableInput(data);
			else this.handleGraphInput(data);
		}
		this.tui.requestRender();
	}

	private handleTableInput(data: string): void {
		const kb = this.kb;
		if (kb.matches(data, "app.usage.filter")) {
			this.tableFilterEditing = true;
		} else if (kb.matches(data, "app.usage.reset")) {
			this.tableHidden.clear();
			this.filter.setValue("");
		} else if (kb.matches(data, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.selectedIndex++;
			this.clampTableSelection();
		} else {
			const provider = Array.from(this.visibleTable().providers.keys())[this.selectedIndex];
			if (!provider) return;
			if (kb.matches(data, "app.usage.hide")) {
				this.tableHidden.add(provider);
				this.clampTableSelection();
			} else if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "app.usage.toggle")) {
				if (!this.expanded.delete(provider)) this.expanded.add(provider);
			}
		}
	}

	private handleGraphInput(data: string): void {
		const kb = this.kb;
		if (kb.matches(data, "app.usage.metric")) {
			this.graphMetric = METRIC_ORDER[(METRIC_ORDER.indexOf(this.graphMetric) + 1) % METRIC_ORDER.length];
			this.graphLegendIndex = 0;
		} else if (kb.matches(data, "app.usage.group")) {
			this.graphGroupBy = GROUP_ORDER[(GROUP_ORDER.indexOf(this.graphGroupBy) + 1) % GROUP_ORDER.length];
			this.graphHidden.clear();
			this.graphLegendIndex = 0;
		} else if (kb.matches(data, "app.usage.cumulative")) {
			this.graphCumulative = !this.graphCumulative;
		} else if (kb.matches(data, "app.usage.reset")) {
			this.graphHidden.clear();
		} else if (kb.matches(data, "tui.select.up")) {
			this.graphLegendIndex = Math.max(0, this.graphLegendIndex - 1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.graphLegendIndex = Math.min(this.buildGraphModelForView().series.length - 1, this.graphLegendIndex + 1);
		} else if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "app.usage.toggle")) {
			const target = this.buildGraphModelForView().series[this.graphLegendIndex];
			if (target && !this.graphHidden.delete(target.key)) this.graphHidden.add(target.key);
		}
	}

	private exportCurrentView(): void {
		const now = new Date();
		let name: string;
		let content: string;
		const stats = this.data[this.activeTab];
		if (this.viewMode === "graph") {
			const slice = `${this.graphCumulative ? "cumulative" : "per-bucket"}-${this.graphMetric}-by-${this.graphGroupBy}`;
			name = exportFileName("graph", this.activeTab, slice, "csv", now);
			content = buildGraphCsv(this.buildGraphModelForView());
		} else if (this.viewMode === "insights") {
			name = exportFileName("insights", this.activeTab, null, "json", now);
			content = buildInsightsJson(this.activeTab, stats.totals, stats.insights.insights);
		} else {
			const visible = this.visibleTable();
			const sliced = this.filter.getValue().trim() !== "" || this.tableHidden.size > 0;
			name = exportFileName("table", this.activeTab, sliced ? "filtered" : null, "csv", now);
			content = buildTableCsv(visible.providers, visible.totals);
		}
		try {
			let configured: string | null = null;
			try {
				// Only the user's settings may redirect a report covering other projects.
				configured = parseExportDirSetting(stripBom(readFileSync(getSettingsPath(), "utf8")));
			} catch {
				// No settings file or unreadable: fall through to the default dir.
			}
			const dir = resolveExportDir(configured, homedir(), existsSync("/tmp"), tmpdir());
			mkdirSync(dir, { recursive: true });
			const path = join(dir, name);
			// Reports can include project names. Never follow an existing path in a shared temp directory.
			writeFileSync(path, content, { flag: "wx", mode: 0o600 });
			this.exportNote = { text: `Saved ${shortenHomePath(path)}`, ok: true };
		} catch (err) {
			this.exportNote = { text: `Export failed: ${err instanceof Error ? err.message : String(err)}`, ok: false };
		}
	}

	private buildGraphModelForView(): GraphModel {
		return buildGraphModel(this.data.hourly, {
			period: this.activeTab,
			metric: this.graphMetric,
			groupBy: this.graphGroupBy,
			cumulative: this.graphCumulative,
			hidden: this.graphHidden,
			bounds: this.data.bounds,
		});
	}

	// The editor dock sits above the footer. Keep the title and controls visible even for long reports.
	render(width: number): string[] {
		// A live turn may repaint the host many times per second. The report is a fixed snapshot.
		const rows = this.tui.terminal.rows;
		if (this.cached?.width === width && this.cached.rows === rows) return this.cached.lines;
		const layout = getTableLayout(width);
		const rule = this.border.render(width)[0];
		const header = [rule, ...this.renderTitle(width), ...this.renderTabs(width, layout)];
		const footer = this.exportNote
			? [this.theme.fg(this.exportNote.ok ? "success" : "error", oneLine(this.exportNote.text))]
			: [];
		this.pageSize = Math.max(1, rows - header.length - footer.length - 6);
		let body: string[];
		let selected: number | undefined;
		if (this.viewMode === "graph") {
			const graph = this.renderGraph(width);
			body = graph.lines;
			selected = graph.selected;
		} else if (this.viewMode === "table") {
			const { providers, totals } = this.visibleTable();
			const rows = this.renderRows(layout, providers);
			const columns = this.renderHeader(layout);
			body = [...columns, ...rows.lines, ...this.renderTotals(layout, totals), ...this.renderFormulaNote(width)];
			selected = columns.length + rows.selected;
		} else {
			body = this.renderInsights(width);
		}
		if (this.followSelection && selected !== undefined) {
			this.scroll = Math.min(selected, Math.max(this.scroll, selected - this.pageSize + 1));
		}
		this.scroll = Math.max(0, Math.min(this.scroll, body.length - this.pageSize));
		const visible = body.slice(this.scroll, this.scroll + this.pageSize);
		const range =
			body.length > this.pageSize ? `${this.scroll + 1}–${this.scroll + visible.length}/${body.length}` : "";
		footer.push(this.renderHelp(width, range), rule);
		const lines = [...header, ...visible, ...footer].map((line) => truncateToWidth(line, width, "…"));
		this.cached = { width, rows, lines };
		return lines;
	}

	private hint(label: string, ...actions: Keybinding[]): string {
		const keys = actions.map((id) => this.kb.getKeys(id)[0]).filter(Boolean);
		if (!keys.length) return "";
		const names = keys.map((key) => KEY_LABELS[key] ?? formatKeyText(key));
		return `[${names.join("/")}]${label ? ` ${label}` : ""}`;
	}

	private renderTitle(width: number): string[] {
		const th = this.theme;
		const title = th.fg("accent", th.bold("Usage"));
		const hint = th.fg("dim", this.hint("", "app.usage.view"));
		const fullStrip = VIEW_CYCLE.map((view) =>
			view === this.viewMode ? th.fg("accent", `[${VIEW_LABELS[view]}]`) : th.fg("dim", ` ${VIEW_LABELS[view]} `),
		).join(" ");
		const activeOnly = th.fg("accent", `[${VIEW_LABELS[this.viewMode]}]`);
		const line = pickFittingText(width, [
			`${title}   ${fullStrip}  ${hint}`,
			`${title}   ${activeOnly}  ${hint}`,
			`${title} ${activeOnly}`,
		]);
		return [line];
	}

	private renderGraph(width: number): { lines: string[]; selected?: number } {
		const th = this.theme;
		const model = this.buildGraphModelForView();
		const lines: string[] = [];

		const modeLabel = `${this.graphCumulative ? "Cumulative" : "Per bucket"} ${METRIC_LABELS[this.graphMetric]} · ${GROUP_LABELS[this.graphGroupBy]}`;
		lines.push(th.fg("muted", modeLabel));
		if (model.groupedTotal === 0 && model.series.every((s) => s.total === 0)) {
			lines.push(th.fg("dim", "  No usage data for this period"));
			return { lines };
		}

		const formatValue = this.graphMetric === "cost" ? formatAxisCost : formatAxisCount;
		const spanMs = model.domainEndMs - model.domainStartMs;
		const formatTime = (ms: number): string => {
			const d = new Date(ms);
			if (spanMs <= 26 * 3_600_000) {
				return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
			}
			return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
		};

		const chartHeight = Math.max(4, Math.min(12, this.pageSize - model.series.length - 3));
		const chart = renderChart(model, {
			width,
			height: chartHeight,
			formatValue,
			formatTime,
			colorize: (seriesIndex, text) => {
				if (seriesIndex < 0) return th.fg("dim", text);
				return th.fg(SERIES_COLORS[seriesIndex % SERIES_COLORS.length], text);
			},
		});
		lines.push(...chart);
		lines.push("");

		// Legend with selection cursor and hide/show state.
		const selected = lines.length + this.graphLegendIndex;
		for (let i = 0; i < model.series.length; i++) {
			const s = model.series[i]!;
			const cursor = i === this.graphLegendIndex ? th.fg("accent", "▸ ") : "  ";
			const marker = s.hidden ? th.fg("dim", "○") : th.fg(SERIES_COLORS[i % SERIES_COLORS.length], "●");
			const value = this.graphMetric === "cost" ? formatAxisCost(s.total) : formatAxisCount(s.total);
			const pct =
				s.key !== TOTAL_SERIES_KEY && model.groupedTotal > 0
					? ` ${th.fg("dim", `${Math.round((s.total / model.groupedTotal) * 100)}%`)}`
					: "";
			const name = oneLine(s.label);
			const label = s.hidden ? th.fg("dim", name) : s.key === TOTAL_SERIES_KEY ? th.bold(name) : name;
			const room = Math.max(1, Math.min(32, width - 13 - visibleWidth(pct)));
			lines.push(`${cursor}${marker} ${fitCell(label, room)} ${padLeft(value, 8)}${pct}`);
		}
		return { lines, selected };
	}

	private renderInsights(width: number): string[] {
		const th = this.theme;
		const stats = this.data[this.activeTab];
		const { insights } = stats.insights;
		const hasUsage =
			stats.totals.messages > 0 ||
			stats.totals.cost > 0 ||
			stats.totals.tokens.total > 0 ||
			stats.totals.tokens.cacheRead > 0;
		const hasCost = stats.totals.cost > 0;
		const lines: string[] = [];

		const contentWidth = Math.max(width, 1);

		lines.push(th.bold("What's contributing to your cost?"));
		const subtitle =
			"Approximate, based on local sessions on this machine (these are independent and don't sum to 100%).";
		for (const wrapped of wrapTextWithAnsi(subtitle, contentWidth)) {
			lines.push(th.fg("dim", wrapped));
		}
		lines.push("");

		if (!hasUsage) {
			lines.push(th.fg("dim", "  No usage recorded for this period."));
			lines.push("");
			return lines;
		}
		if (!hasCost) {
			lines.push(th.fg("dim", "  No cost data recorded for this period."));
			lines.push("");
			return lines;
		}
		if (insights.length === 0) {
			lines.push(th.fg("dim", "  Nothing notable for this period."));
			lines.push("");
			return lines;
		}

		// Columns: marker(2) + stat(6) + gap(1); advice aligns under the headline.
		const indent = width > 32 ? "         " : "";
		const adviceWidth = Math.max(contentWidth - indent.length, 1);

		const sectionHeader = (label: string, color: "warning" | "accent"): string => {
			const rule = "─".repeat(Math.max(contentWidth - label.length - 1, 4));
			return `${th.fg(color, th.bold(label))} ${th.fg("border", rule)}`;
		};

		const renderOne = (insight: (typeof insights)[number]): void => {
			const isAlarm = insight.kind === "alarm";
			const marker = isAlarm ? th.fg("warning", "! ") : "  ";
			const statText = padLeft(insight.stat, 6);
			const stat = isAlarm ? th.fg("warning", th.bold(statText)) : th.fg("accent", th.bold(statText));
			const headline = oneLine(insight.headline);
			lines.push(...wrapTextWithAnsi(`${marker}${stat} ${headline}`, contentWidth));
			if (insight.advice) {
				for (const wrapped of wrapTextWithAnsi(insight.advice, adviceWidth)) {
					lines.push(`${indent}${th.fg("dim", wrapped)}`);
				}
			}
			lines.push("");
		};

		const alarms = insights.filter((i) => i.kind === "alarm");
		const structure = insights.filter((i) => i.kind === "structure");
		// Facts first, flagged waste second.
		if (structure.length > 0) {
			lines.push(sectionHeader("Where it went", "accent"));
			for (const insight of structure) renderOne(insight);
		}
		lines.push(sectionHeader("Worth attention", "warning"));
		if (alarms.length > 0) {
			for (const insight of alarms) renderOne(insight);
		} else {
			lines.push(th.fg("success", "  No waste patterns flagged for this period."));
			lines.push("");
		}

		return lines;
	}

	private renderTabs(width: number, layout: TableLayout): string[] {
		const th = this.theme;
		const fullTabs = TAB_ORDER.map((tab) => {
			const label = TAB_LABELS[tab];
			return tab === this.activeTab ? th.fg("accent", `[${label}]`) : th.fg("dim", ` ${label} `);
		}).join("  ");

		const activeTabOnly = th.fg("accent", `[${TAB_LABELS[this.activeTab]}]`);
		const tabLine = pickFittingText(width, [
			fullTabs,
			`${activeTabOnly}  ${th.fg("dim", this.hint("", "app.usage.previousPeriod", "app.usage.nextPeriod"))}`,
			activeTabOnly,
		]);

		// Compact-note only applies to the table view — it's meaningless for insights.
		const infoLines =
			this.viewMode === "table" && layout.compact
				? [th.fg("dim", "Compact view. Widen the terminal for more columns.")]
				: [];

		if (this.viewMode === "table") {
			if (this.tableFilterEditing) {
				infoLines.push(...this.filter.render(width));
			} else if (this.filter.getValue().trim() !== "" || this.tableHidden.size > 0) {
				const parts: string[] = [];
				if (this.filter.getValue().trim() !== "") parts.push(`filter: “${oneLine(this.filter.getValue().trim())}”`);
				if (this.tableHidden.size > 0) parts.push(`${this.tableHidden.size} hidden`);
				infoLines.push(
					th.fg(
						"warning",
						`${parts.join(" · ")}  ·  totals reflect this slice · ${this.hint("reset", "app.usage.reset")}`,
					),
				);
			}
		}

		return [tabLine, ...infoLines];
	}

	private renderHeader(layout: TableLayout): string[] {
		const th = this.theme;

		let headerLine = fitCell("Provider / Model", layout.nameWidth);
		for (const col of layout.columns) {
			const label = fitCell(col.label, col.width, "right");
			headerLine += col.dimmed ? th.fg("dim", label) : label;
		}

		return [th.fg("muted", headerLine), th.fg("border", "─".repeat(layout.tableWidth))];
	}

	private renderDataRow(
		name: string,
		stats: ModelStats,
		layout: TableLayout,
		options: { indent?: number; selected?: boolean; dimAll?: boolean; prefix?: string } = {},
	): string {
		const th = this.theme;
		const { indent = 0, selected = false, dimAll = false, prefix } = options;

		const rawPrefix = prefix ?? " ".repeat(indent);
		const safePrefix = layout.nameWidth > 0 ? truncateToWidth(rawPrefix, layout.nameWidth, "") : "";
		const prefixWidth = visibleWidth(safePrefix);
		const innerNameWidth = Math.max(layout.nameWidth - prefixWidth, 0);
		const truncName = innerNameWidth > 0 ? truncateToWidth(oneLine(name), innerNameWidth) : "";
		const styledName = selected ? th.fg("accent", truncName) : dimAll ? th.fg("dim", truncName) : truncName;

		let row = safePrefix + (innerNameWidth > 0 ? padRight(styledName, innerNameWidth) : "");

		const counts = { ...stats, sessions: stats.sessions.size };
		for (const col of layout.columns) {
			const value = fitCell(col.getValue(counts), col.width, "right");
			const shouldDim = col.dimmed || dimAll;
			row += shouldDim ? th.fg("dim", value) : value;
		}

		return row;
	}

	private renderRows(
		layout: TableLayout,
		providers: Map<string, ProviderStats>,
	): { lines: string[]; selected: number } {
		const th = this.theme;
		const lines: string[] = [];
		let selected = 0;

		if (this.providerOrder.length === 0) {
			lines.push(th.fg("dim", "  No usage data for this period"));
			return { lines, selected };
		}

		const visible = Array.from(providers.entries());
		if (visible.length === 0) {
			lines.push(th.fg("dim", `  Nothing matches the current filter. ${this.hint("reset", "app.usage.reset")}`));
			return { lines, selected };
		}

		for (let i = 0; i < visible.length; i++) {
			const [providerName, providerStats] = visible[i]!;
			const isSelected = i === this.selectedIndex;
			if (isSelected) selected = lines.length;
			const isExpanded = this.expanded.has(providerName);
			const arrow = isExpanded ? "▾" : "▸";
			const prefix = isSelected ? th.fg("accent", `${arrow} `) : th.fg("dim", `${arrow} `);

			lines.push(
				this.renderDataRow(providerName, providerStats, layout, {
					selected: isSelected,
					prefix,
				}),
			);

			if (isExpanded) {
				const models = Array.from(providerStats.models.entries()).sort((a, b) => b[1].cost - a[1].cost);

				for (const [modelName, modelStats] of models) {
					lines.push(this.renderDataRow(modelName, modelStats, layout, { indent: 4, dimAll: true }));
				}
			}
		}

		return { lines, selected };
	}

	private renderTotals(layout: TableLayout, totals: TotalStats): string[] {
		const th = this.theme;

		let totalRow = fitCell(th.bold("Total"), layout.nameWidth);
		for (const col of layout.columns) {
			const value = fitCell(col.getValue(totals), col.width, "right");
			totalRow += col.dimmed ? th.fg("dim", value) : value;
		}

		return [th.fg("border", "─".repeat(layout.tableWidth)), totalRow];
	}

	private renderFormulaNote(width: number): string[] {
		const line = pickFittingText(width, [
			"Tokens = Input + Output + CacheWrite  ·  ↑In = Input + CacheWrite  ·  Cache reads excluded from Tokens",
			"Tokens = Input + Output + CacheWrite  ·  ↑In = Input + CacheWrite",
			"Tokens exclude cache reads",
		]);
		return [this.theme.fg("dim", line)];
	}

	private renderHelp(width: number, range: string): string {
		if (this.tableFilterEditing) {
			return this.theme.fg(
				"dim",
				`${this.hint("keep", "tui.select.confirm")}  ${this.hint("clear", "tui.select.cancel")}`,
			);
		}
		const hints = [this.hint("view", "app.usage.view"), this.hint("period", "app.usage.nextPeriod")];
		if (range) hints.unshift(range, this.hint("scroll", "tui.select.pageUp", "tui.select.pageDown"));
		if (this.viewMode === "graph") {
			hints.push(
				this.hint("metric", "app.usage.metric"),
				this.hint("group", "app.usage.group"),
				this.hint("cumulative", "app.usage.cumulative"),
			);
		} else if (this.viewMode === "table") {
			hints.push(this.hint("filter", "app.usage.filter"), this.hint("hide", "app.usage.hide"));
		}
		if (this.viewMode !== "insights") {
			hints.push(
				this.hint(
					this.viewMode === "graph" ? "toggle" : "expand",
					"tui.select.up",
					"tui.select.down",
					"tui.select.confirm",
				),
				this.hint("all", "app.usage.reset"),
			);
		}
		const close = this.hint("close", "app.usage.close") || this.hint("close", "tui.select.cancel");
		const end = [this.hint("export", "app.usage.export"), close].filter(Boolean);
		while (hints.length && visibleWidth([...hints, ...end].join("  ")) > width) hints.pop();
		const line = [...hints, ...end].filter(Boolean).join("  ");
		return this.theme.fg("dim", visibleWidth(line) > width ? close : line);
	}

	invalidate(): void {
		this.cached = undefined;
		this.border.invalidate();
		this.filter.invalidate();
	}
}
