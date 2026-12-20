// Wait and cancel are ordinary foreground controls. A wait never owns the event it wakes for.
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type Component, Container, Text, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { ToolRenderContext, ToolRenderers } from "../extensions/types.ts";
import { formatToolDuration, str } from "../tools/render-utils.ts";
import { renderDelivery, taskLabel, taskText } from "./renderer.ts";
import { clampTaskWaitMs, TASK_WAIT_MS } from "./runtime.ts";
import { cancelConfirmation, NOTIFICATION_AVAILABLE, type WaitSection, waitHeading } from "./transcript.ts";

function waitCall(args: unknown, theme: Theme): string {
	const value = (args as { wait_ms?: unknown } | undefined)?.wait_ms ?? TASK_WAIT_MS.default;
	const ms =
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? clampTaskWaitMs(value) : undefined;
	return theme.fg("toolTitle", theme.bold("wait")) + theme.fg("muted", ms === undefined ? " …" : ` ${ms / 1000}s`);
}

function cancelCall(args: unknown, theme: Theme): string {
	const id = str((args as { task_id?: unknown } | undefined)?.task_id);
	return theme.fg("toolTitle", theme.bold("cancel")) + theme.fg("muted", ` ${taskLabel(id || "…")}`);
}

/** In a compact layout a successful control and its summary share a single line. */
function inline(context: ToolRenderContext): boolean {
	return !!context.unframed && !context.expanded && !context.isPartial && !context.isError;
}

/** Sample only the visible progress renderer, never a tool's private details or uncommitted output. */
function progressLine(label: string, progress: Component, theme: Theme): Component {
	return {
		render(width) {
			const last = progress.render(width).at(-1)?.trimEnd();
			return [truncateToWidth(last ? label + theme.fg("dim", " · ") + last : label, width)];
		},
		invalidate: () => progress.invalidate(),
	};
}

export const waitRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		return new Text(inline(context) ? "" : waitCall(args, theme), 0, 0);
	},
	renderResult(result, _options, theme, context) {
		const view = new Container();
		const prefix = inline(context) ? waitCall(context.args, theme) : "";
		const { reason, waitMs, running, finishing, sections } = (result.details ?? {}) as Record<string, unknown>;
		const first = result.content[0];
		if (!context.isError && first?.type === "text") {
			if (reason === "notification" && result.content.length === 1 && first.text === NOTIFICATION_AVAILABLE) {
				return new Text(
					prefix + theme.fg("muted", prefix ? " · notification received" : "Notification received."),
					0,
					0,
				);
			}
			if (
				reason === "timeout" &&
				typeof waitMs === "number" &&
				typeof running === "number" &&
				typeof finishing === "number" &&
				first.text === waitHeading(waitMs, running, finishing) &&
				validSections(result, sections, running + finishing)
			) {
				const summary = `${running} running${finishing ? ` · ${finishing} finishing` : ""}`;
				const brief = !context.expanded && sections.length > 1;
				const hint =
					brief && context.keyText("app.tools.expand")
						? ` · ${context.keyHint("app.tools.expand", "to expand")}`
						: "";
				view.addChild(
					new Text(prefix + theme.fg("muted", `${prefix ? " · " : ""}timed out · ${summary}`) + hint, 0, 0),
				);
				for (const [i, section] of sections.entries()) {
					const state = section.needsInput
						? "needs input"
						: section.status === "running"
							? "running"
							: "finishing";
					const content = result.content.slice(section.index + 1, sections[i + 1]?.index);
					const compact = brief && !section.needsInput && !content.some((block) => block.type === "image");
					const status = compact && state === "running" ? "" : ` · ${state}`;
					const label = theme.fg(
						section.needsInput ? "warning" : "muted",
						`${taskLabel(section.tool)} ${taskLabel(section.taskId)}${status} · ${formatToolDuration(section.elapsedMs)}`,
					);
					const progress = content.length
						? renderDelivery(
								context.getTaskRenderer?.(section.tool),
								"progress",
								{ content, details: section.progress },
								theme,
								context,
							)
						: undefined;
					if (compact) {
						view.addChild(progress ? progressLine(label, progress, theme) : new TruncatedText(label));
					} else {
						view.addChild(new Text(label, 0, 0));
						if (progress) view.addChild(progress);
					}
				}
				return view;
			}
		}
		if (prefix) view.addChild(new Text(prefix, 0, 0));
		view.addChild(taskText(result, theme, context));
		return view;
	},
};

/** Session files, hooks and image normalization can change block boundaries. On mismatch, show the accepted text. */
function validSections(result: AgentToolResult<unknown>, sections: unknown, count: number): sections is WaitSection[] {
	if (!Array.isArray(sections) || sections.length !== count) return false;
	if (!sections.length) return result.content.length === 1;
	let previous = 0;
	for (const section of sections) {
		if (
			!Number.isSafeInteger(section?.index) ||
			section.index <= previous ||
			(!previous && section.index !== 1) ||
			typeof section.tool !== "string" ||
			typeof section.taskId !== "string" ||
			typeof section.elapsedMs !== "number" ||
			typeof section.status !== "string" ||
			typeof section.needsInput !== "boolean"
		)
			return false;
		const heading = result.content[section.index];
		if (heading?.type !== "text" || heading.text !== section.heading) return false;
		previous = section.index;
	}
	return true;
}

export const cancelRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		return new Text(inline(context) ? "" : cancelCall(args, theme), 0, 0);
	},
	renderResult(result, _options, theme, context) {
		const prefix = inline(context) ? cancelCall(context.args, theme) : "";
		const { taskId, status, already, cancelledByUser } = (result.details ?? {}) as Record<string, unknown>;
		const byUser = status === "cancelled" && cancelledByUser === true;
		const first = result.content[0];
		if (
			!context.isError &&
			typeof taskId === "string" &&
			typeof status === "string" &&
			typeof already === "boolean" &&
			result.content.length === 1 &&
			first.type === "text" &&
			first.text === cancelConfirmation(taskId, status, already, byUser)
		) {
			const summary = `${already ? "already " : ""}${taskLabel(status)}${byUser ? " by user" : ""}`;
			return new Text(prefix + theme.fg("muted", (prefix ? " · " : "") + summary), 0, 0);
		}
		const view = new Container();
		if (prefix) view.addChild(new Text(prefix, 0, 0));
		view.addChild(taskText(result, theme, context));
		return view;
	},
};
