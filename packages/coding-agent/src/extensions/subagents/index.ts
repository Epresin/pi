// One operator-facing identity per conversation; only a new direct run needs a background receipt.
import { Type } from "typebox";
import type { AgentSession } from "../../core/agent-session.ts";
import type { BuiltinToolDefinition, ExtensionAPI } from "../../core/extensions/types.ts";
import { type SubagentHost, subagentBindings } from "../../core/subagents/binding.ts";
import { AGENT_NAME } from "../../core/subagents/history.ts";
import { type AgentCall, SubagentManager } from "../../core/subagents/manager.ts";
import { openSubagentModelsSelector } from "../../modes/interactive/components/agents-model.ts";
import { openAgentViewer } from "../../modes/interactive/components/agents-selector.ts";

const name = Type.String({
	pattern: AGENT_NAME.source,
	description: "Unique agent name in this session (letters, digits, _ or -).",
});
const create = Type.Object({
	name,
	message: Type.String({ description: "Task and relevant context. The agent does not see the parent conversation." }),
	model: Type.Optional(
		Type.String({
			description:
				"Configured tier (fast, balanced, super) or provider/model. Defaults to balanced, inheriting the parent model if unset.",
		}),
	),
	reasoning_effort: Type.Optional(
		Type.String({ description: "Override the tier or inherited reasoning effort for this agent." }),
	),
});
const control = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("status"), Type.Literal("send"), Type.Literal("cancel")]),
	name: Type.Optional(name),
	message: Type.Optional(Type.String({ description: "Required for send." })),
});

export default function subagents(pi: ExtensionAPI) {
	let manager: SubagentManager;
	let session: AgentSession;
	const connect = (host: SubagentHost) => {
		session = host.session;
		manager = new SubagentManager(host);
		return manager;
	};
	const agent = (mode: AgentCall["mode"]): BuiltinToolDefinition<typeof create> => ({
		name: "agent",
		label: "Agent",
		parameters: create,
		description:
			mode === "direct"
				? "Start a named agent in a separate context. Returns immediately; its answer arrives automatically or through wait. Use agent_control to contact an existing agent. In Codemode, await tools.agent(...) for the final answer instead."
				: "Run a new named agent in a separate context and return its final answer.",
		background: { mode: "always" },
		execute: (id, args, signal) => manager.create({ id, mode, signal }, args),
	});
	const agentControl = (mode: AgentCall["mode"]): BuiltinToolDefinition<typeof control> => ({
		name: "agent_control",
		label: "Agent control",
		parameters: control,
		description: `List agents, inspect status, send instructions, or cancel a run. All actions except list require name. Send steers a running agent or continues an idle conversation. ${mode === "direct" ? "A new run reports back automatically." : "A new run returns its final answer; steering returns an acknowledgement."}`,
		background: { mode: "disabled" },
		execute: (id, args, signal) => manager.control({ id, mode, signal }, args),
	});
	const launch = agent("nested");
	const manage = agentControl("nested");
	subagentBindings.set(launch, { connect, model: agent("direct") });
	subagentBindings.set(manage, { connect, model: agentControl("direct") });
	pi.registerTool(launch);
	pi.registerTool(manage);
	pi.registerCommand("agents", {
		description: "View active and saved agents, inspect their conversations or interrupt a run",
		handler: async (_args, ctx) => openAgentViewer(ctx, manager),
	});
	pi.registerCommand("agents-model", {
		description: "Configure subagent model tiers and reasoning effort (fast / balanced / super)",
		handler: async (_args, ctx) => openSubagentModelsSelector(ctx, session, manager),
	});
	pi.on("session_shutdown", () => manager?.shutdown());
}
