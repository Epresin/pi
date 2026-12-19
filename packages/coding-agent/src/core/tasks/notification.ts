// Project committed task notifications without changing the session entry.
import { contentText, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import { escapeXml, escapeXmlText } from "../../utils/html.ts";
import type { CustomMessage } from "../messages.ts";

/** Only the two task message types have an envelope. Never infer task identity from the body. */
export function taskNotificationTag(message: CustomMessage): string | undefined {
	const { customType, details } = message;
	if (customType !== "task-input" && customType !== "task-result") return undefined;
	const type = customType === "task-input" ? "input" : "result";
	let tag = `<task-notification type="${type}"`;
	// Session files and message_end replacements may omit or redact details. Never project arbitrary fields.
	if (typeof details === "object" && details !== null) {
		const { taskId, tool, rootTaskId, status } = details as Record<string, unknown>;
		if (typeof taskId === "string") tag += ` task_id="${escapeXml(taskId)}"`;
		if (typeof tool === "string") tag += ` tool="${escapeXml(tool)}"`;
		if (type === "input" && typeof rootTaskId === "string" && rootTaskId !== taskId) {
			tag += ` root_task_id="${escapeXml(rootTaskId)}"`;
		}
		if (type === "result" && (status === "completed" || status === "failed" || status === "cancelled")) {
			tag += ` status="${status}"`;
		}
	}
	return `${tag}>`;
}

const END = "</task-notification>";

/** Wrap plain text identically for model requests and text-only summaries. */
export function taskNotificationText(tag: string, body: string): string {
	return `${tag}\n${escapeXmlText(body)}\n${END}`;
}

/** Keep images in place and escape every text block inside a single notification. */
export function taskNotificationContent(message: CustomMessage): (TextContent | ImageContent)[] | undefined {
	const tag = taskNotificationTag(message);
	if (!tag) return undefined;
	const { content } = message;
	if (typeof content === "string" || !content.some((block) => block.type === "image")) {
		return [{ type: "text", text: taskNotificationText(tag, contentText(content)) }];
	}
	return [
		{ type: "text", text: `${tag}\n` },
		...content.map((block) => (block.type === "image" ? block : { ...block, text: escapeXmlText(block.text) })),
		{ type: "text", text: `\n${END}` },
	];
}
