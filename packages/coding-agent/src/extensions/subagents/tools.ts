/**
 * Codex V2 subagent tool definitions (`spawn_agent`, `send_message`,
 * `followup_task`, `wait_agent`, `interrupt_agent`, `list_agents`).
 *
 * Shared between `/root` (registered via `pi.registerTool`) and every child
 * subagent session (injected via `customTools` with `selfPath = childPath`).
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { buildSpawnAgentDescription } from "./envelope.ts";
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, MIN_WAIT_TIMEOUT_MS, type WaitResult } from "./mailbox.ts";
import type { CodexAgentStatusWire } from "./persistence.ts";
import type { AgentListWireItem, CodexSubagentRuntime } from "./runtime.ts";

export const CODEX_V2_TOOL_NAMES = [
	"spawn_agent",
	"send_message",
	"followup_task",
	"wait_agent",
	"interrupt_agent",
	"list_agents",
] as const;

export const spawnAgentSchema = Type.Object(
	{
		task_name: Type.String({
			description: "Task name for the new agent. Use lowercase letters, digits, and underscores.",
		}),
		message: Type.String({
			description: "Self-contained plain-text task for the new agent (include relevant background and file paths).",
		}),
		model: Type.Optional(
			Type.String({
				description:
					"Optional semantic tier name (if configured) or explicit model name requested by the user. Omit by default.",
			}),
		),
		reasoning_effort: Type.Optional(
			Type.String({
				description: "Reasoning effort override (off, minimal, low, medium, high, xhigh). Omit to inherit parent effort.",
			}),
		),
	},
	{ additionalProperties: false },
);

export const sendMessageSchema = Type.Object(
	{
		target: Type.String({
			description: "Relative or canonical task name to message (from spawn_agent, e.g. task_3, /root/task_1/task_3, or /root).",
		}),
		message: Type.String({
			description: "Message text to queue on the target agent.",
		}),
	},
	{ additionalProperties: false },
);

export const followupTaskSchema = Type.Object(
	{
		target: Type.String({
			description: "Relative or canonical task name of a non-root agent to send a follow-up task to.",
		}),
		message: Type.String({
			description: "Task text to send to the target agent.",
		}),
	},
	{ additionalProperties: false },
);

export const waitAgentSchema = Type.Object(
	{
		timeout_ms: Type.Optional(
			Type.Number({
				description: `Timeout in milliseconds. Defaults to ${DEFAULT_WAIT_TIMEOUT_MS}, min ${MIN_WAIT_TIMEOUT_MS}, max ${MAX_WAIT_TIMEOUT_MS}.`,
			}),
		),
	},
	{ additionalProperties: false },
);

export const interruptAgentSchema = Type.Object(
	{
		target: Type.String({
			description: "Relative or canonical task name to interrupt (from spawn_agent).",
		}),
	},
	{ additionalProperties: false },
);

export const listAgentsSchema = Type.Object(
	{
		path_prefix: Type.Optional(
			Type.String({
				description: "Relative or canonical task-path prefix filter without a trailing slash. Omit to list all agents in the tree.",
			}),
		),
	},
	{ additionalProperties: false },
);

const agentStatusWireSchema = Type.Union([
	Type.Literal("pending_init"),
	Type.Literal("running"),
	Type.Literal("interrupted"),
	Type.Literal("shutdown"),
	Type.Literal("not_found"),
	Type.Object({ completed: Type.Union([Type.String(), Type.Null()]) }),
	Type.Object({ errored: Type.String() }),
]);

const spawnAgentOutputSchema = Type.Object({
	task_name: Type.String({ description: "Canonical task path of the spawned agent (e.g. /root/task_1)." }),
});

const waitAgentOutputSchema = Type.Object({
	message: Type.String({ description: "Summary of the mailbox update or timeout reason." }),
	timed_out: Type.Boolean({ description: "Whether the wait reached timeout_ms without an update." }),
});

const interruptAgentOutputSchema = Type.Object({
	previous_status: agentStatusWireSchema,
});

const listAgentsOutputSchema = Type.Object({
	agents: Type.Array(
		Type.Object({
			agent_name: Type.String(),
			agent_status: agentStatusWireSchema,
		}),
	),
});

type SpawnAgentInput = Static<typeof spawnAgentSchema>;
type SendMessageInput = Static<typeof sendMessageSchema>;
type FollowupTaskInput = Static<typeof followupTaskSchema>;
type WaitAgentInput = Static<typeof waitAgentSchema>;
type InterruptAgentInput = Static<typeof interruptAgentSchema>;
type ListAgentsInput = Static<typeof listAgentsSchema>;

function formatShortModel(model: string | undefined): string | undefined {
	if (!model) return undefined;
	return model.includes("/") ? model.split("/").pop() : model;
}

function formatDisplayTarget(selfPath: string, rawTarget: string | undefined): string {
	const trimmed = rawTarget?.trim();
	if (!trimmed) return "...";
	return trimmed.startsWith("/") ? trimmed : `${selfPath}/${trimmed}`;
}

function formatWaitTimeoutSec(raw: unknown): string {
	const ms = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WAIT_TIMEOUT_MS;
	return `${Math.round(ms / 1000)}s`;
}

function formatWireStatus(status: CodexAgentStatusWire | undefined): string {
	if (!status) return "unknown";
	if (typeof status === "string") return status;
	if ("completed" in status) return "completed";
	if ("errored" in status) return `errored: ${status.errored}`;
	return "unknown";
}

export interface CreateCodexV2ToolsOptions {
	runtime: CodexSubagentRuntime;
	selfPath: string;
	getCallerSessionManager?: () => ReadonlySessionManager | undefined;
	getCallerModel?: () => Model<any> | undefined;
	getCallerThinking?: () => ThinkingLevel | undefined;
}

export function createCodexV2Tools(options: CreateCodexV2ToolsOptions): ToolDefinition<any, any>[] {
	const { runtime, selfPath } = options;

	const spawnAgentTool: ToolDefinition<typeof spawnAgentSchema> = {
		name: "spawn_agent",
		label: "spawn_agent",
		description: buildSpawnAgentDescription(runtime.getTiersConfig()),
		promptSnippet: "Spawn a hierarchical subagent under the current agent path (/root/...)",
		promptGuidelines: [
			"Use spawn_agent for parallelizable, bounded subtasks or independent exploration. Each spawned agent starts with a clean context, runs asynchronously in the background, and delivers its FINAL_ANSWER to your mailbox when done.",
			"Call wait_agent sparingly — only when your very next step is blocked on a running agent's result. While agents run in the background, continue with non-overlapping local work or respond to the user.",
		],
		parameters: spawnAgentSchema,
		outputSchema: spawnAgentOutputSchema,
		prepareLoadout: () => ({
			descriptions: {
				spawn_agent: buildSpawnAgentDescription(runtime.getTiersConfig()),
			},
		}),
		async execute(_toolCallId, params: SpawnAgentInput, _signal, _onUpdate, ctx) {
			const callerSessionManager = options.getCallerSessionManager?.() ?? ctx.sessionManager;
			const callerModel = options.getCallerModel?.() ?? ctx.model;
			const callerThinking = options.getCallerThinking?.() ?? ctx.thinkingLevel ?? "medium";

			const result = await runtime.spawnAgent({
				callerPath: selfPath,
				callerCtx: ctx,
				callerSessionManager,
				callerModel,
				callerThinking,
				taskNameSegment: params.task_name,
				message: params.message,
				model: params.model,
				reasoningEffort: params.reasoning_effort,
			});

			const wire = { task_name: result.task_name };
			return {
				content: [{ type: "text", text: JSON.stringify(wire) }],
				structuredContent: wire,
				details: {
					task_name: result.task_name,
					model: result.resolved_model ?? params.model,
					tier: result.tier,
				},
			};
		},
		renderCall(args, theme, context) {
			const a = args as Partial<SpawnAgentInput> | undefined;
			const name = a?.task_name ? `${selfPath}/${a.task_name}` : `${selfPath}/...`;
			const modelShort = formatShortModel(a?.model);
			const suffix = modelShort ? theme.fg("muted", ` (${modelShort})`) : "";
			const verb = context.isPartial ? "Starting" : "Started";
			return new Text(`${theme.fg("toolTitle", theme.bold(verb))} ${theme.fg("accent", name)}${suffix}`, 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const a = context.args as Partial<SpawnAgentInput> | undefined;
			const details = result.details as { task_name?: string; model?: string; tier?: string } | undefined;
			const lines: string[] = [];
			if (details?.model) {
				lines.push(theme.fg("muted", `model: ${details.model}${details.tier ? ` (${details.tier})` : ""}`));
			}
			if (expanded && a?.message?.trim()) {
				lines.push(theme.fg("toolOutput", a.message.trim()));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	};

	const sendMessageTool: ToolDefinition<typeof sendMessageSchema> = {
		name: "send_message",
		label: "send_message",
		description:
			"Send a message to an existing agent. The message will be delivered promptly. Does not trigger a new turn.",
		promptSnippet: "Queue a message on another agent's mailbox without triggering a new turn",
		parameters: sendMessageSchema,
		async execute(_toolCallId, params: SendMessageInput) {
			const res = await runtime.sendMessage(selfPath, params.target, params.message);
			return {
				// Pi write/edit-style concise confirmation (avoids Pi's "(no tool output)" fallback on empty string).
				content: [{ type: "text", text: res.text }],
				details: { target: res.target, delivery: res.delivery },
			};
		},
		renderCall(args, theme, context) {
			const a = args as Partial<SendMessageInput> | undefined;
			const target = formatDisplayTarget(selfPath, a?.target);
			const verb = context.isPartial ? "Interacting with" : "Interacted with";
			return new Text(`${theme.fg("toolTitle", theme.bold(verb))} ${theme.fg("accent", target)}`, 0, 0);
		},
		renderResult(_result, { expanded }, theme, context) {
			const a = context.args as Partial<SendMessageInput> | undefined;
			const body = expanded && a?.message?.trim() ? theme.fg("toolOutput", a.message.trim()) : "";
			return new Text(body, 0, 0);
		},
	};

	const followupTaskTool: ToolDefinition<typeof followupTaskSchema> = {
		name: "followup_task",
		label: "followup_task",
		description:
			"Send a follow-up task to an existing non-root target agent and trigger a turn if it is idle. If the target is already running, deliver the task promptly after the pending tool call completes.",
		promptSnippet: "Send a follow-up task to an existing subagent (wakes it if idle, steers it if running)",
		parameters: followupTaskSchema,
		async execute(_toolCallId, params: FollowupTaskInput, _signal, _onUpdate, ctx) {
			const res = await runtime.followupTask(selfPath, ctx, params.target, params.message);
			return {
				content: [{ type: "text", text: res.text }],
				details: { target: res.target, delivery: res.delivery },
			};
		},
		renderCall(args, theme, context) {
			const a = args as Partial<FollowupTaskInput> | undefined;
			const target = formatDisplayTarget(selfPath, a?.target);
			const verb = context.isPartial ? "Interacting with" : "Interacted with";
			return new Text(`${theme.fg("toolTitle", theme.bold(verb))} ${theme.fg("accent", target)}`, 0, 0);
		},
		renderResult(_result, { expanded }, theme, context) {
			const a = context.args as Partial<FollowupTaskInput> | undefined;
			const body = expanded && a?.message?.trim() ? theme.fg("toolOutput", a.message.trim()) : "";
			return new Text(body, 0, 0);
		},
	};

	const waitAgentTool: ToolDefinition<typeof waitAgentSchema> = {
		name: "wait_agent",
		label: "wait_agent",
		description:
			"Wait for a mailbox update from any live agent, including queued messages and final-status notifications. The wait also ends early if interrupted. Does not return message content; returns `{ message, timed_out }`.",
		promptSnippet: "Wait for a mailbox update from running subagents",
		parameters: waitAgentSchema,
		outputSchema: waitAgentOutputSchema,
		async execute(_toolCallId, params: WaitAgentInput, signal) {
			const result = await runtime.waitAgent(selfPath, params.timeout_ms, signal);
			const wire = {
				message: result.message,
				timed_out: result.timed_out,
			};
			return {
				content: [{ type: "text", text: JSON.stringify(wire) }],
				structuredContent: wire,
				details: result,
			};
		},
		renderCall(args, theme, context) {
			if (context.isPartial) {
				const a = args as Partial<WaitAgentInput> | undefined;
				const timeoutLabel = formatWaitTimeoutSec(a?.timeout_ms);
				return new Text(
					`${theme.fg("toolTitle", theme.bold("Waiting for agents"))} ${theme.fg("muted", `(${timeoutLabel})`)}`,
					0,
					0,
				);
			}
			return new Text(theme.fg("toolTitle", theme.bold("Finished waiting")), 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as WaitResult | undefined;
			const lines: string[] = [];
			if (details?.status === "interrupted") {
				lines.push(theme.fg("warning", "interrupted"));
			} else if (details?.timed_out) {
				lines.push(theme.fg("warning", "timed out"));
			}
			if (expanded && details?.message) {
				lines.push(theme.fg("toolOutput", details.message));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	};

	const interruptAgentTool: ToolDefinition<typeof interruptAgentSchema> = {
		name: "interrupt_agent",
		label: "interrupt_agent",
		description:
			"Interrupt an agent's current turn, if any, and return its previous status. The agent remains available for messages and follow-up tasks.",
		promptSnippet: "Interrupt a running subagent without closing it",
		parameters: interruptAgentSchema,
		outputSchema: interruptAgentOutputSchema,
		async execute(_toolCallId, params: InterruptAgentInput) {
			const res = await runtime.interruptAgent(selfPath, params.target);
			const wire = { previous_status: res.previous_status };
			return {
				content: [{ type: "text", text: JSON.stringify(wire) }],
				structuredContent: wire,
				details: res,
			};
		},
		renderCall(args, theme, context) {
			const a = args as Partial<InterruptAgentInput> | undefined;
			const target = formatDisplayTarget(selfPath, a?.target);
			const verb = context.isPartial ? "Interrupting" : "Interrupted";
			return new Text(`${theme.fg("toolTitle", theme.bold(verb))} ${theme.fg("accent", target)}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as { previous_status?: CodexAgentStatusWire } | undefined;
			const body =
				expanded && details?.previous_status !== undefined
					? theme.fg("muted", `previous status: ${formatWireStatus(details.previous_status)}`)
					: "";
			return new Text(body, 0, 0);
		},
	};

	const listAgentsTool: ToolDefinition<typeof listAgentsSchema> = {
		name: "list_agents",
		label: "list_agents",
		description: "List live and persisted agents in the current /root thread tree. Optionally filter by task-path prefix.",
		promptSnippet: "List subagents in the current /root agent tree",
		parameters: listAgentsSchema,
		outputSchema: listAgentsOutputSchema,
		async execute(_toolCallId, params: ListAgentsInput) {
			const { agents, telemetry } = runtime.listAgents(selfPath, params.path_prefix);
			const wire = { agents };
			return {
				content: [{ type: "text", text: JSON.stringify(wire) }],
				structuredContent: wire,
				details: { count: agents.length, path_prefix: params.path_prefix, agents, telemetry },
			};
		},
		renderCall(args, theme, context) {
			const prefix = (args as Partial<ListAgentsInput> | undefined)?.path_prefix;
			const suffix = prefix ? ` ${theme.fg("muted", prefix)}` : "";
			const verb = context.isPartial ? "Listing agents" : "Listed agents";
			return new Text(`${theme.fg("toolTitle", theme.bold(verb))}${suffix}`, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as { count?: number; agents?: AgentListWireItem[] } | undefined;
			const lines: string[] = [];
			if (expanded && details?.agents && details.agents.length > 0) {
				for (const item of details.agents) {
					lines.push(`  ${theme.fg("accent", item.agent_name)} ${theme.fg("muted", `[${formatWireStatus(item.agent_status)}]`)}`);
				}
			} else if (details?.count !== undefined) {
				lines.push(theme.fg("muted", `${details.count} agent(s)`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	};

	return [
		spawnAgentTool,
		sendMessageTool,
		followupTaskTool,
		waitAgentTool,
		interruptAgentTool,
		listAgentsTool,
	];
}
