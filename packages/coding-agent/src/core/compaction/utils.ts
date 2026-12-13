/**
 * Shared utilities for compaction and branch summarization.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { BACKGROUND_RESULT, isBackgroundReceipt } from "../background-results.ts";
import { type CustomMessage, convertToLlm } from "../messages.ts";
import { sliceHead } from "../tools/truncate.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}

/** Recognize tool output before conversion to a provider's user-role message loses its provenance. */
export function isBackgroundResult(
	message: AgentMessage,
): message is CustomMessage & { customType: typeof BACKGROUND_RESULT } {
	return message.role === "custom" && message.customType === BACKGROUND_RESULT;
}

/** Collect confirmed file operations while walking projected messages from newest to oldest. */
export function createFileOpCollector(fileOps: FileOperations): (message: AgentMessage) => void {
	const successfulResults = new Map<string, string>();
	return (message) => {
		if (message.role === "toolResult" && isBackgroundReceipt(message.details)) return;
		if (isBackgroundResult(message) || (message.role === "toolResult" && message.toolName === "wait")) {
			const details = message.details;
			if (
				details &&
				typeof details === "object" &&
				"backgroundNestedCalls" in details &&
				Array.isArray(details.backgroundNestedCalls)
			) {
				for (const record of details.backgroundNestedCalls) addNestedFileOps(record, fileOps);
			}
		}
		if (message.role === "toolResult") {
			addNestedFileOps(message.nestedCalls, fileOps);
			if (message.isError === false) successfulResults.set(message.toolCallId, message.toolName);
			return;
		}
		if (message.role !== "assistant") return;
		for (const block of message.content) {
			if (block.type === "toolCall" && successfulResults.get(block.id) === block.name) {
				addFileOp(block.name, block.arguments, fileOps);
			}
		}
		// Call IDs can repeat across assistant turns. Missing or omitted results prove nothing.
		successfulResults.clear();
	};
}

// Records come from unvalidated session files or extension details. A failed script can have successful calls.
function addNestedFileOps(record: unknown, fileOps: FileOperations): void {
	if (!record || typeof record !== "object" || !("calls" in record) || !Array.isArray(record.calls)) return;
	for (const call of record.calls) {
		if (call?.status === "ok") addFileOp(call.name, call.arguments, fileOps);
	}
}

function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: FileOperations): void {
	const path = typeof args?.path === "string" ? args.path : undefined;
	if (!path) return;
	switch (toolName) {
		case "read":
			fileOps.read.add(path);
			break;
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
	}
}

/**
 * Compute final file lists from file operations.
 * Returns readFiles (files only read, not modified) and modifiedFiles.
 */
export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readOnly = [...fileOps.read].filter((f) => !modified.has(f)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles: readOnly, modifiedFiles };
}

/**
 * Format file operations as XML tags for summary.
 */
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) {
		sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	}
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}
	if (sections.length === 0) return "";
	return `\n\n${sections.join("\n\n")}`;
}

// ============================================================================
// Message Serialization
// ============================================================================

/** Maximum characters for a tool result in serialized summaries. */
const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * Truncate text to a maximum character length for summarization.
 * Keeps the beginning and appends a truncation marker.
 */
function truncateForSummary(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const truncatedChars = text.length - maxChars;
	return `${sliceHead(text, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/**
 * Serialize messages to text for summarization.
 * This prevents the model from treating it as a conversation to continue.
 * Pass agent messages directly so background results retain their tool attribution.
 *
 * Tool results are truncated to keep the summarization request within
 * reasonable token budgets. Full content is not needed for summarization.
 *
 * Thinking is omitted. Providers return summaries of the real reasoning, and
 * replayed thinking is often not part of the model's live context: for example,
 * a block that does not match its request is dropped. Including it can make the
 * summarization request larger than the context it summarizes. Visible text,
 * tool calls, and tool results record what happened.
 */
export function serializeConversation(messages: AgentMessage[]): string {
	const parts: string[] = [];

	for (const msg of messages) {
		if (msg.role === "assistant") {
			const toolCalls: string[] = [];

			for (const block of msg.content) {
				if (block.type === "toolCall") {
					const args = block.arguments as Record<string, unknown>;
					const argsStr = Object.entries(args)
						.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
						.join(", ");
					toolCalls.push(`${block.name}(${argsStr})`);
				}
			}

			if (msg.content.some((block) => block.type === "text")) {
				parts.push(`[Assistant]: ${contentText(msg.content)}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			}
		} else if (msg.role === "toolResult" || isBackgroundResult(msg)) {
			const content = contentText(msg.content, "");
			if (content) {
				parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`);
			}
		} else {
			const user = msg.role === "user" ? msg : convertToLlm([msg])[0];
			if (user?.role !== "user") continue;
			const content = contentText(user.content, "");
			if (content) parts.push(`[User]: ${content}`);
		}
	}

	return parts.join("\n\n");
}

// ============================================================================
// Summarization System Prompt
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
