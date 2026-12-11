/**
 * Codex V2 inter-agent message envelopes and static tool prompt descriptions.
 */

import { getTierNote, SUBAGENT_TIER_KEYS, type SubagentTiersConfig } from "./model-tiers.ts";

export type InterAgentMessageType = "NEW_TASK" | "MESSAGE" | "FINAL_ANSWER";

export function formatInterAgentEnvelope(params: {
	messageType: InterAgentMessageType;
	taskName: string;
	sender: string;
	payload: string;
}): string {
	return [
		`Message Type: ${params.messageType}`,
		`Task name: ${params.taskName}`,
		`Sender: ${params.sender}`,
		"Payload:",
		params.payload,
	].join("\n");
}

/**
 * Format configured semantic model tiers for `spawn_agent`.
 * Intentionally omits concrete model IDs so the model chooses purely by role
 * and prompt prefixes remain cache-stable when backing models change.
 */
export function formatModelTiersPrompt(tiersConfig: SubagentTiersConfig): string {
	const configured = SUBAGENT_TIER_KEYS.filter((key) => Boolean(tiersConfig.tiers[key]?.model));
	const hasBalanced = Boolean(tiersConfig.tiers.balanced?.model);

	if (configured.length === 0) {
		return "Model selection: omit `model` by default to use the current model. Only pass `model` if the user explicitly asks for a specific model.";
	}

	const defaultLine = hasBalanced
		? "Model selection: omit `model` by default to use the `balanced` tier."
		: "Model selection: omit `model` by default to fall back to the current model.";

	const lines = configured.map((key) => `- \`${key}\`: ${getTierNote(key, tiersConfig.tiers[key])}`);
	return [
		defaultLine,
		"Available semantic tiers for `model` (you may also pass an explicit model name if the user asks for one):",
		...lines,
	].join("\n");
}

export function buildSpawnAgentDescription(tiersConfig: SubagentTiersConfig): string {
	const modelSection = formatModelTiersPrompt(tiersConfig);
	return [
		'Spawns a fresh subagent with its own clean context to work on a delegated task. If your current task is `/root/task1` and you call `spawn_agent` with `task_name` `"task_3"`, the agent will have canonical task name `/root/task1/task_3`.',
		"You can refer to this agent as `task_3` or `/root/task1/task_3` interchangeably. An agent at `/root/task2/task_3` communicates with it via its canonical name `/root/task1/task_3`.",
		"The spawned agent has the same tools as you, can spawn its own subagents, can send messages to live agents, and automatically delivers its final answer to you when finished.",
		"Because subagents start with a fresh context (no parent conversation history), include all relevant background, goals, constraints, and file paths in `message`.",
		"",
		modelSection,
	].join("\n");
}

export function buildSubagentSystemAddendum(selfPath: string, parentPath: string): string {
	return [
		"## Subagent Context",
		`You are a subagent running at canonical task path \`${selfPath}\` (spawned by \`${parentPath}\`).`,
		"- Focus on the delegated task delivered in your mailbox (`Message Type: NEW_TASK`).",
		"- Your final assistant response is automatically delivered back to your parent as `Message Type: FINAL_ANSWER`.",
		`- You may communicate with other live agents (including \`${parentPath}\` or \`/root\`) using \`send_message\`, or spawn child subagents with \`spawn_agent\` if genuinely needed.`,
		"- Do not re-delegate the core task you were assigned when you can complete it directly.",
		"- Report concrete findings, file paths, and actual changes made clearly and concisely.",
	].join("\n");
}
