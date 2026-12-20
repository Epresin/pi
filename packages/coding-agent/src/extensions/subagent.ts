// Delegation is one model-only tool. The task runtime decides whether a prompt joins a live run.
import { Type } from "typebox";
import { defineTool, type ExtensionFactory } from "../core/extensions/types.ts";
import { SUBAGENT_TOOL_NAME, subagentBindings } from "../core/subagents/binding.ts";
import { Subagents } from "../core/subagents/manager.ts";
import { subagentRenderers } from "../core/subagents/renderer.ts";

const parameters = Type.Object(
	{
		prompt: Type.String({
			minLength: 1,
			description: "Instructions for the subagent. Include the context it needs.",
		}),
		task_id: Type.Optional(
			Type.String({
				minLength: 1,
				description: "Subagent task ID. Omit to start a new conversation (null if required).",
			}),
		),
	},
	{ additionalProperties: false },
);

/** Register one opt-in entry for new assignments, live instructions and follow-up work. */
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
			execute({ prompt, task_id }, ctx) {
				if (!children) throw new Error("Subagent requires a parent session");
				return children.run(ctx, prompt, task_id);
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
	};
}

export default createSubagentExtension();
