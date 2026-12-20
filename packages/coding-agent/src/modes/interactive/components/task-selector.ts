// /tasks replaces the editor, keeping the current receipt selected when other work starts or finishes.
import {
	type Component,
	getKeybindings,
	getSelectPageIndex,
	isKeyRepeat,
	type Keybinding,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { TaskInspection } from "../../../core/tasks/runtime.ts";
import type { BackgroundTaskInfo } from "../../../core/tasks/session-tasks.ts";
import { formatToolDuration, oneLine } from "../../../core/tools/render-utils.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { formatKeyText } from "./keybinding-hints.ts";
import type { SessionPreview } from "./session-preview.ts";

type TaskSession = Pick<
	AgentSession,
	"getBackgroundTasks" | "subscribeBackgroundTasks" | "inspectBackgroundTask" | "cancelBackgroundTask"
>;
const colors = {
	running: "accent",
	stopping: "warning",
	completed: "success",
	failed: "error",
	cancelled: "muted",
} as const;

export class TaskSelector implements Component {
	private readonly session: TaskSession;
	private readonly ui: TUI;
	private readonly done: () => void;
	private readonly open: (source: TaskInspection) => SessionPreview;
	private readonly unsubscribe: () => void;
	private readonly border = new DynamicBorder();
	private timer?: ReturnType<typeof setInterval>;
	private tasks: BackgroundTaskInfo[] = [];
	private rows: BackgroundTaskInfo[] = [];
	private filters: (string | undefined)[] = [];
	private filter?: string;
	private index = 0;
	private selectionReplaced = false;
	private preview?: SessionPreview;
	private error?: string;
	private disposed = false;

	constructor(session: TaskSession, ui: TUI, done: () => void, open: (source: TaskInspection) => SessionPreview) {
		this.session = session;
		this.ui = ui;
		this.done = done;
		this.open = open;
		this.unsubscribe = session.subscribeBackgroundTasks(() => this.refresh());
		this.refresh();
	}

	get capturesViewportInput(): boolean {
		return !this.preview;
	}

	private get pageSize(): number {
		return Math.max(1, Math.min(10, this.ui.terminal.rows - 10));
	}

	private refresh(): void {
		if (this.disposed) return;
		const selected = this.rows[this.index]?.receiptId;
		this.tasks = this.session.getBackgroundTasks();
		// A finish reorders rows, not the tool tabs the operator is navigating.
		const tools = new Set(this.tasks.map((task) => task.tool));
		this.filters = [undefined, ...Array.from(tools).sort()];
		if (!this.filters.includes(this.filter)) this.filter = undefined;
		this.applyFilter(selected);
		const current = this.rows[this.index];
		// A branch switch, eviction or ID reuse can replace a row before the next frame is painted.
		if (selected && selected !== current?.receiptId) {
			this.selectionReplaced = true;
			this.error = undefined;
		}
		if (this.preview) {
			if (current?.receiptId !== selected || !current?.inspectable) this.closePreview();
			else if (current.endedAt !== undefined) this.preview.settle();
		}
		// Only the open list needs a clock for elapsed times and live summaries.
		if (this.tasks.some((task) => task.endedAt === undefined)) {
			this.timer ??= setInterval(() => this.refresh(), 1000).unref();
		} else {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		this.ui.requestRender();
	}

	private applyFilter(selected?: string): void {
		this.rows = this.tasks.filter((task) => !this.filter || task.tool === this.filter);
		this.index = Math.max(
			0,
			this.rows.findIndex((task) => task.receiptId === selected),
		);
	}

	private closePreview(): void {
		this.preview?.dispose();
		this.preview = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribe();
		clearInterval(this.timer);
		this.closePreview();
	}

	invalidate(): void {
		this.border.invalidate();
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const kb = getKeybindings();
		const selected = this.rows[this.index];
		this.error = undefined;
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.preview) this.closePreview();
			else this.done();
		} else if (kb.matches(data, "app.tasks.cancel")) {
			if (selected?.status === "running" && !this.selectionReplaced && !isKeyRepeat(data)) {
				this.session.cancelBackgroundTask(selected);
			}
		} else if (this.preview) {
			this.preview.handleInput(data);
		} else if (kb.matches(data, "app.tasks.previousFilter") || kb.matches(data, "app.tasks.nextFilter")) {
			const step = kb.matches(data, "app.tasks.nextFilter") ? 1 : -1;
			this.filter =
				this.filters[(this.filters.indexOf(this.filter) + step + this.filters.length) % this.filters.length];
			this.applyFilter(selected?.receiptId);
		} else if (selected) {
			if (kb.matches(data, "tui.select.confirm")) {
				if (!selected.inspectable || this.selectionReplaced) return;
				try {
					const source = this.session.inspectBackgroundTask(selected);
					if (source) this.preview = this.open(source);
				} catch (error) {
					this.error = oneLine(error instanceof Error ? error.message : String(error));
				}
			} else if (kb.matches(data, "tui.select.up"))
				this.index = (this.index + this.rows.length - 1) % this.rows.length;
			else if (kb.matches(data, "tui.select.down")) this.index = (this.index + 1) % this.rows.length;
			else this.index = getSelectPageIndex(kb, data, this.index, this.rows.length, this.pageSize) ?? this.index;
		}
		this.ui.requestRender();
	}

	render(width: number): string[] {
		this.selectionReplaced = false;
		const selected = this.rows[this.index];
		const rule = this.border.render(width)[0];
		const now = performance.now();
		const lines: string[] = [rule];
		const hints: string[] = [];
		if (this.preview && selected) {
			lines.push(renderRow(selected, width, now, false, true));
			hints.push("read-only", hint("tools", "app.tools.expand"), hint("thinking", "app.thinking.toggle"));
		} else {
			const running = this.rows.filter((row) => row.status === "running").length;
			const counts = [`${running} running`];
			for (const status of ["stopping", "completed", "failed", "cancelled"]) {
				const count = this.rows.filter((row) => row.status === status).length;
				if (count) counts.push(`${count} ${status}`);
			}
			const title = theme.bold(theme.fg("accent", " Tasks"));
			lines.push(columns(title, theme.fg("muted", counts.join(" · ")), width));
			if (this.tasks.length) {
				const tabs = this.filters.map((tool) => {
					const count = tool ? this.tasks.filter((t) => t.tool === tool).length : this.tasks.length;
					const label = `${tool ? oneLine(tool) : "All"} ${count}`;
					return tool === this.filter ? theme.fg("accent", `[${label}]`) : theme.fg("muted", label);
				});
				const allTabs = tabs.join("   ");
				const active = tabs[this.filters.indexOf(this.filter)];
				lines.push(` ${visibleWidth(allTabs) < width ? allTabs : `‹ ${active} ›`}`, "");
				const size = this.pageSize;
				const start = Math.max(0, Math.min(this.index - Math.floor(size / 2), this.rows.length - size));
				for (let i = start; i < Math.min(this.rows.length, start + size); i++) {
					lines.push(renderRow(this.rows[i], width, now, i === this.index, !this.filter));
				}
				if (this.rows.length > size) lines.push(theme.fg("dim", `  ${this.index + 1}/${this.rows.length}`));
				hints.push(hint("move", "tui.select.up", "tui.select.down"));
				hints.push(hint("filter", "app.tasks.previousFilter", "app.tasks.nextFilter"));
				if (selected?.inspectable) hints.push(hint("view", "tui.select.confirm"));
			} else {
				lines.push(theme.fg("muted", " No background tasks on this branch."));
			}
			lines.push("");
		}
		// Keep cancel and exit discoverable even in a narrow terminal.
		const help = hints.filter(Boolean);
		const actions = [
			selected?.status === "running" ? hint("cancel", "app.tasks.cancel") : "",
			hint(this.preview ? "back" : "close", "tui.select.cancel"),
		].filter(Boolean);
		while (help.length && visibleWidth([...help, ...actions].join(" · ")) >= width) {
			if (this.preview) help.pop();
			else help.shift();
		}
		if (this.error) lines.push(theme.fg("error", ` ${this.error}`));
		lines.push(theme.fg("dim", ` ${[...help, ...actions].join(" · ")}`), rule);
		return lines.map((line) => truncateToWidth(line, width, "…"));
	}
}

const keyLabels: Readonly<Record<string, string>> = { up: "↑", down: "↓", left: "←", right: "→", escape: "esc" };

function hint(action: string, ...bindings: Keybinding[]): string {
	const keys = bindings.map((binding) => getKeybindings().getKeys(binding)[0]).filter(Boolean);
	if (!keys.length) return "";
	const separator = keys.every((key) => keyLabels[key]) ? "" : "/";
	return `${keys.map((key) => keyLabels[key] ?? formatKeyText(key)).join(separator)} ${action}`;
}

function renderRow(task: BackgroundTaskInfo, width: number, now: number, selected: boolean, showTool: boolean): string {
	const color = colors[task.status];
	const dot = theme.fg(color, task.endedAt === undefined ? "●" : "○");
	const tool = showTool ? `${oneLine(task.tool).padEnd(width < 52 ? 0 : 10)} ` : "";
	const title = `${tool}${oneLine(task.title).trim()}`;
	const prefix = selected ? theme.fg("accent", " › ") : "   ";
	const left = `${prefix}${dot} ${selected ? theme.bold(theme.fg("accent", title)) : title}`;
	const elapsed = formatToolDuration((task.endedAt ?? now) - task.startedAt);
	let right =
		width < 40
			? theme.fg(color, task.status)
			: `${theme.fg(color, task.status.padEnd(9))} ${theme.fg("dim", elapsed.padStart(8))}`;
	if (task.summary && visibleWidth(right) + visibleWidth(task.summary) + 28 <= width) {
		right = `${theme.fg("muted", oneLine(task.summary))}  ${right}`;
	}
	return columns(left, right, width);
}

function columns(left: string, right: string, width: number): string {
	const room = width - visibleWidth(right);
	if (room < 10) return truncateToWidth(left, width, "…");
	return `${truncateToWidth(left, room - 2, "…", true)}  ${right}`;
}
