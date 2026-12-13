// /agents keeps the parent running while the user browses a child's read-only transcript.
import { getSelectPageIndex, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionCommandContext, SessionPreviewOptions } from "../../../core/extensions/types.ts";
import type { SubagentInfo, SubagentManager } from "../../../core/subagents/manager.ts";
import { formatToolDuration } from "../../../core/tools/render-utils.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyText } from "./keybinding-hints.ts";

type Agents = Pick<SubagentManager, "list" | "subscribe" | "cancel" | "preview">;

export async function openAgentViewer(ctx: ExtensionCommandContext, manager: Agents): Promise<void> {
	if (!ctx.hasUI) return;
	let name: string | undefined;
	while (true) {
		name = await selectAgent(ctx, manager, name);
		if (name === undefined) return;
		let preview: SessionPreviewOptions | undefined;
		try {
			preview = manager.preview(name);
		} catch (error) {
			// A saved child transcript can disappear independently of the parent session.
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			continue;
		}
		if (preview) await ctx.ui.previewSession(preview);
	}
}

const MAX_VISIBLE = 10;
const BLINK_MS = 500;

function selectAgent(ctx: ExtensionCommandContext, manager: Agents, initial?: string): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, kb, done) => {
		const border = new DynamicBorder((s) => theme.fg("accent", s));
		let agents: readonly SubagentInfo[] = [];
		let index = 0;
		let timer: ReturnType<typeof setInterval> | undefined;
		const refresh = () => {
			// A spawn can insert a row above the current selection, even during a keypress.
			const selected = agents[index]?.name ?? initial;
			agents = manager.list().toSorted((a, b) => a.name.localeCompare(b.name));
			index = Math.max(
				0,
				agents.findIndex((agent) => agent.name === selected),
			);
			if (agents.some((agent) => agent.status === "running")) {
				timer ??= setInterval(() => tui.requestRender(), BLINK_MS).unref();
			} else {
				clearInterval(timer);
				timer = undefined;
			}
			tui.requestRender();
		};
		const unsubscribe = manager.subscribe(refresh);
		refresh();
		return {
			capturesViewportInput: true,
			dispose() {
				unsubscribe();
				clearInterval(timer);
			},
			invalidate: () => border.invalidate(),
			handleInput(data: string) {
				if (kb.matches(data, "tui.select.cancel") || kb.matches(data, "app.agents.close")) return done(undefined);
				const selected = agents[index];
				if (!selected) return;
				if (kb.matches(data, "tui.select.confirm")) return done(selected.name);
				if (kb.matches(data, "app.agents.interrupt")) {
					if (selected.status === "running") manager.cancel(selected.name);
					return;
				}
				const count = agents.length;
				if (kb.matches(data, "tui.select.up") || kb.matches(data, "app.agents.previous"))
					index = (index + count - 1) % count;
				else if (kb.matches(data, "tui.select.down") || kb.matches(data, "app.agents.next"))
					index = (index + 1) % count;
				else index = getSelectPageIndex(kb, data, index, count, MAX_VISIBLE) ?? index;
			},
			render(width: number) {
				const [rule] = border.render(width);
				return [rule, ...renderAgents(agents, index, width), rule];
			},
		};
	});
}

const statusColors = { running: "accent", completed: "success", interrupted: "warning", errored: "error" } as const;

function renderAgents(agents: readonly SubagentInfo[], index: number, width: number): string[] {
	const counts: string[] = [];
	for (const status of ["running", "completed", "interrupted", "errored"] as const) {
		const count = agents.filter((agent) => agent.status === status).length;
		if (count) counts.push(theme.fg(statusColors[status], `${count} ${status}`));
	}
	const lines = [columns(theme.bold(theme.fg("accent", " Subagents")), counts.join(" · "), width), ""];
	const start = Math.max(0, Math.min(index - Math.floor(MAX_VISIBLE / 2), agents.length - MAX_VISIBLE));
	const end = Math.min(agents.length, start + MAX_VISIBLE);
	const now = Date.now();
	for (let i = start; i < end; i++) {
		const agent = agents[i];
		const running = agent.status === "running";
		const dot = running && Math.floor(now / BLINK_MS) % 2 ? "◦" : "•";
		const color = statusColors[agent.status];
		const name = i === index ? theme.bold(theme.fg("accent", agent.name)) : agent.name;
		const left = ` ${i === index ? "›" : " "} ${theme.fg(color, dot)} ${name}`;
		const model = agent.modelId.slice(agent.modelId.lastIndexOf("/") + 1);
		const tools = `${agent.toolUses} tool${agent.toolUses === 1 ? "" : "s"}`;
		const status = running && agent.currentTool ? `running · ${agent.currentTool}` : agent.status;
		const duration = formatToolDuration(Math.max(0, (running ? now : agent.updatedAt) - agent.startedAt));
		const right = `${theme.fg("muted", `${model} · ${tools}`)} · ${theme.fg(color, status)} · ${duration}`;
		lines.push(columns(left, right, width));
	}
	if (agents.length > MAX_VISIBLE) lines.push(theme.fg("dim", `  showing ${start + 1}–${end} of ${agents.length}`));
	const selected = agents[index];
	const hints: string[] = [];
	if (selected) {
		const summary = selected.lastError || selected.lastSummary;
		if (summary) {
			const line = stripAnsi(summary).replace(/\s+/g, " ").trim();
			lines.push("", theme.fg(selected.lastError ? "error" : "dim", `  ${line}`));
		}
		hints.push(
			`${keyText("tui.select.up")}/${keyText("tui.select.down")} move`,
			`${keyText("tui.select.confirm")} view`,
		);
		const interrupt = keyText("app.agents.interrupt");
		if (selected.status === "running" && interrupt) hints.push(`${interrupt} interrupt`);
	} else {
		lines.push(theme.fg("muted", "  No subagents in this session yet."));
	}
	hints.push(`${keyText("tui.select.cancel")} close`);
	lines.push("", theme.fg("dim", `  ${hints.join(" · ")}`));
	return lines.map((line) => truncateToWidth(line, width));
}

function columns(left: string, right: string, width: number): string {
	const space = Math.max(2, width - visibleWidth(left) - visibleWidth(right) - 1);
	return `${left}${" ".repeat(space)}${right}`;
}
