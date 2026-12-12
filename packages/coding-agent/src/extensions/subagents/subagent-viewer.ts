/**
 * `/subagent` live list panel + native read-only session preview (`ctx.ui.previewSession`).
 *
 * - List panel: Pi-native bottom panel with Codex-style status dots (blinking while running,
 *   green completed, yellow interrupted, red errored) that can be opened while `/root` is streaming.
 * - Transcript preview: calls Pi's built-in `ctx.ui.previewSession(...)` so subagent history
 *   renders identically to the main chat (including `ExploringGroupComponent`, Codex tool lines,
 *   Mermaid, theme, and native terminal scrolling/selection) while `/root` continues running.
 */

import {
	type Component,
	getKeybindings,
	Key,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionCommandContext } from "../../core/extensions/types.ts";
import { DynamicBorder } from "../../modes/interactive/components/dynamic-border.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { agentDepth, ROOT_AGENT_PATH } from "./agent-path.ts";
import type { CodexSubagentRuntime, LiveAgentNode } from "./runtime.ts";

const BLINK_INTERVAL_MS = 500;
const LIST_MAX_VISIBLE = 10;

function formatShortModel(modelId: string): string {
	return modelId.includes("/") ? modelId.split("/").pop()! : modelId;
}

function formatElapsed(startedAt: number, updatedAt: number, running: boolean): string {
	const ms = Math.max(0, (running ? Date.now() : updatedAt) - startedAt);
	const totalSec = Math.floor(ms / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const min = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	return `${min}m${sec > 0 ? ` ${sec}s` : ""}`;
}

function statusDot(status: LiveAgentNode["status"], blinkOn: boolean, theme: Theme): string {
	switch (status) {
		case "running":
			return blinkOn ? theme.fg("toolTitle", "•") : theme.fg("muted", "◦");
		case "completed":
			return theme.fg("success", theme.bold("•"));
		case "interrupted":
			return theme.fg("warning", theme.bold("•"));
		case "errored":
			return theme.fg("error", theme.bold("•"));
	}
}

function formatStatusLabel(node: LiveAgentNode, theme: Theme): string {
	switch (node.status) {
		case "running": {
			const tool = node.currentTool ? ` · ${node.currentTool}` : "";
			const elapsed = formatElapsed(node.startedAt, node.updatedAt, true);
			return theme.fg("accent", `running${tool}`) + theme.fg("dim", ` · ${elapsed}`);
		}
		case "completed": {
			const elapsed = formatElapsed(node.startedAt, node.updatedAt, false);
			return theme.fg("success", "completed") + theme.fg("dim", ` · ${elapsed}`);
		}
		case "interrupted":
			return theme.fg("warning", "interrupted");
		case "errored":
			return theme.fg("error", "errored");
	}
}

function padRightLine(left: string, right: string, width: number): string {
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (leftW + rightW + 2 <= width) {
		return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
	}
	return truncateToWidth(`${left}  ${right}`, width);
}

class SubagentListPanel implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly runtime: CodexSubagentRuntime;
	private readonly onInspect: (taskName: string) => void;
	private readonly onClose: () => void;
	private selectedIndex = 0;
	private scrollTop = 0;
	private blinkOn = true;
	private blinkTimer?: ReturnType<typeof setInterval>;
	private readonly unsubRuntime: () => void;
	private readonly border: DynamicBorder;
	private nodes: LiveAgentNode[] = [];

	constructor(
		tui: TUI,
		theme: Theme,
		runtime: CodexSubagentRuntime,
		onInspect: (taskName: string) => void,
		onClose: () => void,
		initialSelectedTaskName?: string,
	) {
		this.tui = tui;
		this.theme = theme;
		this.runtime = runtime;
		this.onInspect = onInspect;
		this.onClose = onClose;
		this.border = new DynamicBorder((s: string) => this.theme.fg("accent", s));
		this.refreshNodes(initialSelectedTaskName);
		this.syncBlinkTimer();

		this.unsubRuntime = this.runtime.onChange(() => {
			const prevName = this.nodes[this.selectedIndex]?.taskName;
			this.refreshNodes(prevName);
			this.syncBlinkTimer();
			this.tui.requestRender();
		});
	}

	private refreshNodes(preferredTaskName?: string): void {
		this.nodes = [...this.runtime.nodes.values()].sort((a, b) => a.taskName.localeCompare(b.taskName));
		if (this.nodes.length === 0) {
			this.selectedIndex = 0;
			this.scrollTop = 0;
			return;
		}
		if (preferredTaskName) {
			const idx = this.nodes.findIndex((n) => n.taskName === preferredTaskName);
			if (idx !== -1) {
				this.selectedIndex = idx;
			}
		}
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.nodes.length - 1));
		this.ensureSelectedVisible();
	}

	private ensureSelectedVisible(): void {
		if (this.selectedIndex < this.scrollTop) {
			this.scrollTop = this.selectedIndex;
		} else if (this.selectedIndex >= this.scrollTop + LIST_MAX_VISIBLE) {
			this.scrollTop = this.selectedIndex - LIST_MAX_VISIBLE + 1;
		}
		const maxScroll = Math.max(0, this.nodes.length - LIST_MAX_VISIBLE);
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScroll));
	}

	private syncBlinkTimer(): void {
		const anyRunning = this.nodes.some((n) => n.status === "running");
		if (anyRunning && !this.blinkTimer) {
			this.blinkOn = true;
			this.blinkTimer = setInterval(() => {
				this.blinkOn = !this.blinkOn;
				this.tui.requestRender();
			}, BLINK_INTERVAL_MS);
			this.blinkTimer.unref?.();
		} else if (!anyRunning && this.blinkTimer) {
			clearInterval(this.blinkTimer);
			this.blinkTimer = undefined;
			this.blinkOn = true;
		}
	}

	dispose(): void {
		this.unsubRuntime();
		if (this.blinkTimer) {
			clearInterval(this.blinkTimer);
			this.blinkTimer = undefined;
		}
	}

	invalidate(): void {
		this.border.invalidate();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel") || matchesKey(data, Key.escape) || data === "q") {
			this.onClose();
			return;
		}
		if (this.nodes.length === 0) return;

		if (kb.matches(data, "tui.select.up") || data === "k") {
			this.selectedIndex = this.selectedIndex > 0 ? this.selectedIndex - 1 : this.nodes.length - 1;
			this.ensureSelectedVisible();
			this.tui.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down") || data === "j") {
			this.selectedIndex = this.selectedIndex < this.nodes.length - 1 ? this.selectedIndex + 1 : 0;
			this.ensureSelectedVisible();
			this.tui.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter)) {
			const target = this.nodes[this.selectedIndex];
			if (target) {
				this.onInspect(target.taskName);
			}
			return;
		}
		if (data === "x") {
			const target = this.nodes[this.selectedIndex];
			if (target && target.status === "running") {
				void this.runtime.interruptAgent(ROOT_AGENT_PATH, target.taskName).catch((error) => {
					this.runtime.report(error);
				});
			}
		}
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, width);
		const lines: string[] = [];
		const borderLine = this.border.render(safeWidth)[0] ?? "";
		lines.push(borderLine);

		const runningCount = this.nodes.filter((n) => n.status === "running").length;
		const completedCount = this.nodes.filter((n) => n.status === "completed").length;
		const erroredCount = this.nodes.filter((n) => n.status === "errored").length;
		const countParts: string[] = [];
		if (runningCount > 0) countParts.push(this.theme.fg("accent", `${runningCount} running`));
		if (completedCount > 0) countParts.push(this.theme.fg("success", `${completedCount} completed`));
		if (erroredCount > 0) countParts.push(this.theme.fg("error", `${erroredCount} errored`));
		const rightHeader =
			countParts.length > 0
				? countParts.join(this.theme.fg("dim", " · "))
				: this.theme.fg("muted", `${this.nodes.length} agents`);

		lines.push(
			padRightLine(` ${this.theme.bold(this.theme.fg("accent", "Subagents"))}`, `${rightHeader} `, safeWidth),
		);
		lines.push("");

		if (this.nodes.length === 0) {
			lines.push(truncateToWidth(`  ${this.theme.fg("muted", "No subagents in this session yet.")}`, safeWidth));
			lines.push("");
			lines.push(truncateToWidth(`  ${this.theme.fg("dim", "Esc close")}`, safeWidth));
			lines.push(borderLine);
			return lines;
		}

		const visibleNodes = this.nodes.slice(this.scrollTop, this.scrollTop + LIST_MAX_VISIBLE);
		for (let i = 0; i < visibleNodes.length; i++) {
			const idx = this.scrollTop + i;
			const node = visibleNodes[i]!;
			const isSelected = idx === this.selectedIndex;
			const depth = Math.max(0, agentDepth(node.taskName) - 1);
			const indent = "  ".repeat(depth);
			const pointer = isSelected ? this.theme.fg("accent", this.theme.bold("›")) : " ";
			const dot = statusDot(node.status, this.blinkOn, this.theme);
			const nameText = isSelected
				? this.theme.fg("accent", this.theme.bold(node.taskName))
				: this.theme.fg("text", node.taskName);
			const left = ` ${pointer} ${indent}${dot} ${nameText}`;

			const modelShort = formatShortModel(node.modelId);
			const toolsText = `${node.toolUses} tool${node.toolUses === 1 ? "" : "s"}`;
			const statusText = formatStatusLabel(node, this.theme);
			const right = `${this.theme.fg("muted", modelShort)} ${this.theme.fg("dim", "·")} ${this.theme.fg("muted", toolsText)} ${this.theme.fg("dim", "·")} ${statusText} `;

			lines.push(padRightLine(left, right, safeWidth));
		}

		if (this.nodes.length > LIST_MAX_VISIBLE) {
			const start = this.scrollTop + 1;
			const end = Math.min(this.nodes.length, this.scrollTop + LIST_MAX_VISIBLE);
			lines.push(
				truncateToWidth(`  ${this.theme.fg("dim", `showing ${start}–${end} of ${this.nodes.length}`)}`, safeWidth),
			);
		}

		const selected = this.nodes[this.selectedIndex];
		if (selected) {
			const preview = selected.lastError
				? this.theme.fg("error", selected.lastError.replace(/\s+/g, " ").trim())
				: selected.lastSummary
					? this.theme.fg("dim", selected.lastSummary.replace(/\s+/g, " ").trim())
					: undefined;
			if (preview) {
				lines.push("");
				lines.push(truncateToWidth(`  ${preview}`, safeWidth));
			}
		}

		lines.push("");
		const interruptHint = selected?.status === "running" ? " · x interrupt" : "";
		lines.push(
			truncateToWidth(`  ${this.theme.fg("dim", `↑/↓ move · Enter view${interruptHint} · Esc close`)}`, safeWidth),
		);
		lines.push(borderLine);
		return lines;
	}
}

export async function openSubagentViewer(ctx: ExtensionCommandContext, runtime: CodexSubagentRuntime): Promise<void> {
	if (!ctx.hasUI) return;

	let selectedTaskName: string | undefined;

	while (true) {
		const picked = await ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => {
			return new SubagentListPanel(
				tui,
				theme,
				runtime,
				(taskName) => done(taskName),
				() => done(undefined),
				selectedTaskName,
			);
		});

		if (!picked) {
			return;
		}
		selectedTaskName = picked;

		const node = runtime.nodes.get(picked);
		if (!node) {
			continue;
		}

		await ctx.ui.previewSession({
			label: `${node.taskName} (${formatShortModel(node.modelId)})`,
			cwd: ctx.cwd,
			messages: runtime.history(node),
			subscribe: (listener) => {
				let session: AgentSession | undefined;
				let unsubscribeSession: (() => void) | undefined;
				const attach = () => {
					if (session === node.session) return;
					unsubscribeSession?.();
					session = node.session;
					unsubscribeSession = session?.subscribe(listener);
					const message = session?.state.streamingMessage;
					if (message) listener({ type: "message_start", message });
				};
				// The viewer can open before the child's session finishes initialization.
				const unsubscribeRuntime = runtime.onChange(attach);
				attach();
				return () => {
					unsubscribeRuntime();
					unsubscribeSession?.();
				};
			},
			isRunning: () => runtime.nodes.get(picked)?.status === "running",
			onInterrupt: async () => {
				await runtime.interruptAgent(ROOT_AGENT_PATH, picked);
			},
		});
	}
}
