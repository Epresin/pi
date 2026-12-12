// A transcript follows the selected branch, not the compacted projection sent to the model.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "../../core/session-manager.ts";

/** Select a chronological suffix without splitting an assistant's tool batch. */
export function getTranscriptWindow(entries: SessionEntry[], maxMessages: number) {
	const { start, hiddenMessages, messageCount } = windowBounds(entries, maxMessages, (entry) => {
		if (entry.type === "message") return transcriptRole(entry.message);
		if (entry.type === "custom_message" && entry.display) return "custom";
		return undefined;
	});
	return { entries: start ? entries.slice(start) : entries, hiddenMessages, messageCount };
}

/** Apply the same limit to a read-only preview, which receives messages rather than entries. */
export function getMessageWindow(messages: readonly AgentMessage[], maxMessages: number) {
	const { start, hiddenMessages } = windowBounds(messages, maxMessages, transcriptRole);
	return { messages: start ? messages.slice(start) : messages, hiddenMessages };
}

export function hiddenHistoryText(count: number): string {
	return `── ${count} earlier ${count === 1 ? "message" : "messages"} hidden ──`;
}

// Checkpoints, system messages and invisible extension state don't spend the user's display budget.
function transcriptRole(message: AgentMessage) {
	switch (message.role) {
		case "user":
		case "assistant":
		case "toolResult":
		case "bashExecution":
			return message.role;
		case "custom":
			return message.display ? message.role : undefined;
		default:
			return undefined;
	}
}

function windowBounds<T>(items: readonly T[], limit: number, roleOf: (item: T) => AgentMessage["role"] | undefined) {
	let messageCount = 0;
	for (const item of items) {
		if (roleOf(item)) messageCount++;
	}
	if (messageCount <= limit) return { start: 0, hiddenMessages: 0, messageCount };

	// Replay the same batches as a growing transcript. A tool group can move a cut, so calculating
	// the number of batches from the total alone would give a different answer after a reload.
	const batch = limit + 1 - Math.max(1, Math.floor(limit * 0.8));
	let start = 0;
	let hiddenMessages = 0;
	let seen = 0;
	let previousEnd = 0;
	for (let i = 0; i < items.length; i++) {
		const role = roleOf(items[i]);
		if (!role) continue;
		const before = seen++;
		if (role === "assistant") {
			// Parallel results can have extension messages and internal entries between them.
			let count = seen;
			for (let j = i + 1; j < items.length; j++) {
				const next = roleOf(items[j]);
				if (next === "assistant") break;
				if (next) count++;
				if (next === "toolResult") {
					i = j;
					seen = count;
				}
			}
		}
		// Prefer a smaller batch to cutting through a tool group. If the group alone exceeds
		// the budget, drop it as a unit only once something newer can be displayed.
		if (seen - hiddenMessages > batch && before > hiddenMessages) {
			start = previousEnd;
			hiddenMessages = before;
			if (messageCount - hiddenMessages <= limit) break;
		}
		previousEnd = i + 1;
		if (seen - hiddenMessages >= batch && seen < messageCount) {
			start = previousEnd;
			hiddenMessages = seen;
			if (messageCount - hiddenMessages <= limit) break;
		}
	}
	return { start, hiddenMessages, messageCount };
}
