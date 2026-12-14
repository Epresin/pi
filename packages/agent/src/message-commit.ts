import type { AgentEventSink } from "./agent-loop.ts";
import type { AgentMessage } from "./types.ts";

/** Accept a message into the host transcript and return its final, same-role value. */
export type CommitMessage = (draft: AgentMessage) => AgentMessage | Promise<AgentMessage>;

/** Distinguish a local host failure from a failed model request. */
export class AgentHostError extends Error {
	constructor(cause: unknown) {
		super("Agent host failed", { cause });
	}
}

/** Only the accepted value is published and used for further loop decisions. */
export async function finishMessage<M extends AgentMessage>(
	draft: M,
	emit: AgentEventSink,
	commit?: CommitMessage,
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
	await emit({ type: "message_end", message });
	return message as Extract<AgentMessage, { role: M["role"] }>;
}
