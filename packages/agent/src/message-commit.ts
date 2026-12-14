import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentEventSink } from "./agent-loop.ts";
import type { AgentLoopConfig, AgentMessage } from "./types.ts";

/** Accept a message into the host transcript and return its final, same-role value. */
export type CommitMessage = (draft: AgentMessage) => AgentMessage | Promise<AgentMessage>;

/** Distinguish a local host failure from a failed model request. */
export class AgentHostError extends Error {
	constructor(cause: unknown) {
		super("Agent host failed", { cause });
	}
}

/** The terminal response when the loop ends locally, without another provider request. */
export function localResponse(
	model: AgentLoopConfig["model"],
	stopReason: "error" | "aborted",
	error: unknown,
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

/** Only the accepted value is published and used for further loop decisions. */
export async function finishMessage<M extends AgentMessage>(
	draft: M,
	emit: AgentEventSink,
	commit?: CommitMessage,
	onAccepted?: (message: AgentMessage) => void,
): Promise<Extract<AgentMessage, { role: M["role"] }>> {
	let message: AgentMessage = draft;
	if (commit) {
		const role = draft.role;
		try {
			message = await commit(draft);
			// A host can replace content, but not turn an assistant response into a different protocol step.
			if (message.role !== role) throw new Error("Committed message must keep its original role");
		} catch (error) {
			throw new AgentHostError(error);
		}
	}
	// Once accepted, a failure in the ensuing notification cannot put the input back.
	onAccepted?.(message);
	await emit({ type: "message_end", message });
	return message as Extract<AgentMessage, { role: M["role"] }>;
}
