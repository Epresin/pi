/**
 * @epi/pi-codex-subagents — Codex V2-style hierarchical subagents for Pi.
 */

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { Text } from "@earendil-works/pi-tui";
import { ROOT_AGENT_PATH } from "./agent-path.ts";
import { inChildSessionContext } from "./child-context.ts";
import { ACTIVITY_ENTRY_TYPE, type MailboxNotice, type SubagentActivityData } from "./mailbox.ts";
import { CodexSubagentRuntime } from "./runtime.ts";
import { openSubagentViewer } from "./subagent-viewer.ts";
import { createCodexV2Tools } from "./tools.ts";
import { openSubagentModelsSelector } from "./ui.ts";

const MAILBOX_MESSAGE_TYPE = "codex-subagents:mailbox";

export default function (pi: ExtensionAPI) {
	// Child subagent sessions receive their own scoped Codex V2 tools via customTools.
	if (inChildSessionContext()) {
		return;
	}

	const runtime = new CodexSubagentRuntime(pi, (content, notices, triggerTurn) => {
		pi.sendMessage(
			{
				customType: MAILBOX_MESSAGE_TYPE,
				content,
				display: false,
				details: { notices },
			},
			{
				triggerTurn,
				deliverAs: "steer",
			},
		);
	});

	pi.registerEntryRenderer<SubagentActivityData>(ACTIVITY_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = entry.data;
		if (!data) return undefined;

		const lines: string[] = [];

		switch (data.kind) {
			case "completed": {
				lines.push(
					`${theme.fg("success", theme.bold("•"))} ${theme.fg("toolTitle", theme.bold("Completed"))} ${theme.fg("accent", data.taskName)}`,
				);
				if (expanded && data.summary?.trim()) {
					lines.push(theme.fg("toolOutput", data.summary.trim()));
				}
				break;
			}
			case "failed": {
				const firstLine = data.error.split(/\r?\n/)[0] ?? data.error;
				lines.push(
					`${theme.fg("error", theme.bold("•"))} ${theme.fg("error", theme.bold("Failed"))} ${theme.fg("accent", data.taskName)} ${theme.fg("error", `— ${firstLine}`)}`,
				);
				if (expanded && data.error.includes("\n")) {
					lines.push(theme.fg("error", data.error));
				}
				break;
			}
			case "message": {
				lines.push(
					`${theme.fg("accent", theme.bold("•"))} ${theme.fg("toolTitle", theme.bold("Message from"))} ${theme.fg("accent", data.taskName)}`,
				);
				if (expanded && data.text.trim()) {
					lines.push(theme.fg("toolOutput", data.text.trim()));
				}
				break;
			}
		}

		return new Text(lines.join("\n"), 1, 0);
	});

	pi.registerMessageRenderer<{ notices?: MailboxNotice[] }>(MAILBOX_MESSAGE_TYPE, (message, { expanded }, theme) => {
		const notices = message.details?.notices ?? [];
		if (notices.length === 0) {
			const fallback = typeof message.content === "string" ? message.content : "";
			return new Text(theme.fg("muted", fallback), 0, 0);
		}
		if (expanded) {
			const body = typeof message.content === "string" ? message.content : "";
			return new Text(theme.fg("toolOutput", body), 0, 0);
		}
		const lines = notices.map((n) => {
			const tag =
				n.kind === "final_answer"
					? theme.fg("success", "✓")
					: n.kind === "error"
						? theme.fg("error", "✗")
						: theme.fg("accent", "✉");
			return `${tag} ${theme.fg("accent", n.senderPath)} ${theme.fg("muted", `(${n.kind}):`)} ${n.preview}`;
		});
		return new Text(lines.join("\n"), 0, 0);
	});

	const rootTools = createCodexV2Tools({
		runtime,
		selfPath: ROOT_AGENT_PATH,
	});
	for (const tool of rootTools) {
		pi.registerTool(tool);
	}

	pi.registerCommand("subagent", {
		description: "View live and saved subagents and inspect their full transcripts",
		handler: async (_args, ctx) => {
			await openSubagentViewer(ctx, runtime);
		},
	});

	pi.registerCommand("subagent-models", {
		description: "Configure subagent model tiers (fast / balanced / super)",
		handler: async (_args, ctx) => {
			await openSubagentModelsSelector(ctx, runtime);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		await runtime.rebindRootContext(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Isolate `/tree` branch switches: abort live agents from the old branch and reload
		// persisted snapshots belonging strictly to the newly selected branch.
		await runtime.rebindRootContext(ctx);
	});

	pi.on("agent_start", () => {
		runtime.setRootRunning(true);
		runtime.mailboxHub.interruptWaiters(ROOT_AGENT_PATH, "Interrupted by new user input.");
	});

	pi.on("turn_end", (event) => {
		const stopReason = (event.message as { stopReason?: string } | undefined)?.stopReason;
		runtime.rootOutbox.onTurnEnd(stopReason);
	});

	pi.on("agent_before_settle", async (_event, ctx) => {
		if (!ctx.hasUI) {
			while (!runtime.rootOutbox.hasPending() && runtime.hasRunningAgents()) {
				await runtime.waitForAnyRunningToSettle();
			}
			const combined = runtime.rootOutbox.takeAll();
			if (combined) {
				return {
					entries: [
						{
							type: "custom_message",
							customType: MAILBOX_MESSAGE_TYPE,
							content: combined.content,
							display: false,
							details: { notices: combined.notices },
						},
					],
					continue: true,
				};
			}
		}
		return undefined;
	});

	pi.on("agent_end", () => {
		runtime.setRootRunning(false);
		runtime.rootOutbox.onAgentEnd();
	});

	pi.on("agent_settled", () => {
		runtime.setRootRunning(false);
		runtime.rootOutbox.onAgentEnd();
	});

	pi.on("session_shutdown", async () => {
		await runtime.disposeAll();
	});
}
