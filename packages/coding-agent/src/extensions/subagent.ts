// Delegation is one model-only tool. The task runtime decides whether a prompt joins a live run.
import { Type } from "typebox";
import { defineTool, type ExtensionFactory } from "../core/extensions/types.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { SUBAGENT_TOOL_NAME, subagentBindings } from "../core/subagents/binding.ts";
import { Subagents } from "../core/subagents/manager.ts";
import { SUBAGENT_TIERS, TIER_PURPOSE } from "../core/subagents/models.ts";
import { subagentRenderers } from "../core/subagents/renderer.ts";
import { openSubagentModelSelector } from "../modes/interactive/components/subagent-model.ts";

function modelDescription(settings?: SettingsManager): string {
	const tiers = SUBAGENT_TIERS.filter((tier) => settings?.getSubagentModel(tier) !== null);
	const choices = tiers.map((tier) => `${tier} (${TIER_PURPOSE[tier]})`);
	return [
		"New conversations only. Omit with task_id (null if required).",
		...(choices.length ? [`Tiers: ${choices.join(", ")}.`] : []),
		tiers.includes("balanced") ? "Defaults to balanced." : "No default; specify a model.",
		"If the user names a model, use provider/id, an ID or a unique name fragment, optionally with :effort (e.g. neon:high).",
	].join(" ");
}

const parameters = Type.Object(
	{
		prompt: Type.String({
			minLength: 1,
			description: "Instructions for the subagent. Include the context it needs.",
		}),
		model: Type.Optional(Type.String({ minLength: 1, description: modelDescription() })),
		task_id: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Subagent task ID. Omit to start a new conversation (null if required).",
			}),
		),
	},
	{ additionalProperties: false },
);

/** Register one entry for new assignments, live instructions and follow-up work. The CLI selects it by default. */
export function createSubagentExtension(): ExtensionFactory {
	return (pi) => {
		let children: Subagents | undefined;
		const tool = defineTool({
			name: SUBAGENT_TOOL_NAME,
			label: "Subagent",
			defaultActive: false,
			exposure: "model-only",
			constrainedSampling: { type: "json_schema", strict: "prefer" },
			promptSnippet: "Delegate work or follow up with a subagent",
			description:
				"Delegate work in a separate conversation in the same working directory. New runs start in the background and report their answer automatically. Pass a task_id to add instructions to a running subagent or continue from its last successful answer. Adding instructions returns an acknowledgement, not a second task.",
			parameters,
			...subagentRenderers,
			prepareLoadout() {
				return {
					parameterDescriptions: { subagent: { model: modelDescription(children?.parent.settingsManager) } },
				};
			},
			execute(args, ctx) {
				if (!children) throw new Error("Subagent requires a parent session");
				return children.run(ctx, args);
			},
		});
		subagentBindings.set(tool, (parent) => {
			children ??= new Subagents(parent, pi.appendUsage);
		});
		// Recent task records can retain this tool after reload. Don't retain its conversations too.
		pi.on("session_shutdown", () => {
			children = undefined;
		});
		pi.registerTool(tool);
		pi.registerCommand("subagent-model", {
			description: "Configure subagent models and thinking levels (fast / balanced / super)",
			async handler(_args, ctx) {
				if (ctx.mode !== "tui") return ctx.ui.notify("/subagent-model requires interactive mode.", "warning");
				if (!children) return ctx.ui.notify("The subagent tool is disabled in this session.", "warning");
				await openSubagentModelSelector(ctx, children.parent);
			},
		});
	};
}

export default createSubagentExtension();
