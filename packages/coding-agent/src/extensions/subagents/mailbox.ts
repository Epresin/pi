// One mailbox per agent. Waiting observes undelivered mail; only delivery acknowledges it.
import { randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "../../core/agent-session.ts";
import type { BoundaryResult, BoundaryState } from "../../core/extensions/types.ts";
import { formatInterAgentEnvelope } from "./envelope.ts";

export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MIN_WAIT_TIMEOUT_MS = 10_000;
export const MAX_WAIT_TIMEOUT_MS = 3_600_000;

export const ACTIVITY_ENTRY_TYPE = "codex-subagents:activity";
export const MAILBOX_MESSAGE_TYPE = "codex-subagents:mailbox";

export type SubagentActivityData =
	| { kind: "completed"; taskName: string; summary?: string }
	| { kind: "failed"; taskName: string; error: string }
	| { kind: "message"; taskName: string; text: string };

export interface MailboxNotice {
	key: string;
	senderPath: string;
	kind: "message" | "task" | "final_answer" | "error";
	envelopeText: string;
	preview: string;
	timestamp: number;
}

export function noticeFor(
	senderPath: string,
	taskName: string,
	kind: MailboxNotice["kind"],
	payload: string,
): MailboxNotice {
	const messageType = kind === "message" ? "MESSAGE" : kind === "task" ? "NEW_TASK" : "FINAL_ANSWER";
	const preview = payload.replace(/\s+/g, " ").trim();
	return {
		key: randomUUID(),
		senderPath,
		kind,
		preview: preview.length > 220 ? `${preview.slice(0, 217)}...` : preview,
		envelopeText: formatInterAgentEnvelope({ messageType, taskName, sender: senderPath, payload }),
		timestamp: Date.now(),
	};
}

/** Validate notices crossing the persisted session boundary, not live IPC values. */
export function isMailboxNotice(value: unknown): value is MailboxNotice {
	if (!value || typeof value !== "object") return false;
	const n = value as Record<string, unknown>;
	return (
		typeof n.key === "string" &&
		typeof n.senderPath === "string" &&
		typeof n.timestamp === "number" &&
		typeof n.preview === "string" &&
		typeof n.envelopeText === "string" &&
		(n.kind === "task" || n.kind === "message" || n.kind === "error" || n.kind === "final_answer")
	);
}

export interface WaitResult {
	status: "updated" | "timeout" | "interrupted";
	timed_out: boolean;
	message: string;
	senders: string[];
}

export function noticeKeys(details: unknown): string[] {
	// Only persisted custom messages with our metadata acknowledge a queued batch.
	if (!details || typeof details !== "object" || !("notices" in details) || !Array.isArray(details.notices)) return [];
	return details.notices.flatMap((value: unknown) =>
		value && typeof value === "object" && "key" in value && typeof value.key === "string" ? [value.key] : [],
	);
}

export class AgentMailbox {
	private pending: MailboxNotice[] = [];
	private readonly waiters = new Set<(reason?: string) => void>();

	get messages(): readonly MailboxNotice[] {
		return this.pending;
	}

	get wakesRoot(): boolean {
		return this.pending.some((notice) => notice.kind === "final_answer" || notice.kind === "error");
	}

	enqueue(notice: MailboxNotice): void {
		// Snapshots are part of the session tree and must never change after append.
		this.pending = [...this.pending, notice];
		for (const resolve of this.waiters) resolve();
	}

	interrupt(reason: string): void {
		for (const resolve of this.waiters) resolve(reason);
	}

	acknowledge(keys: string[]): void {
		const delivered = new Set(keys);
		this.pending = this.pending.filter((notice) => !delivered.has(notice.key));
	}

	observe(event: AgentSessionEvent): void {
		if (
			event.type === "entry_appended" &&
			event.entry.type === "custom_message" &&
			event.entry.customType === MAILBOX_MESSAGE_TYPE
		) {
			this.acknowledge(noticeKeys(event.entry.details));
		} else if (
			event.type === "message_end" &&
			event.message.role === "custom" &&
			event.message.customType === MAILBOX_MESSAGE_TYPE
		) {
			this.acknowledge(noticeKeys(event.message.details));
		}
	}

	message() {
		return {
			customType: MAILBOX_MESSAGE_TYPE,
			content: this.pending.map((n) => n.envelopeText).join("\n\n---\n\n"),
			display: false,
			details: { notices: this.pending },
		};
	}

	/** Proposals may be replaced by later extensions. Acknowledge only the committed entry. */
	propose(event: BoundaryState, trigger: boolean): BoundaryResult | undefined {
		if (!this.pending.length || event.outcome !== "completed") return;
		return {
			entries: [...event.entries, { type: "custom_message", ...this.message() }],
			continue: event.continue || trigger,
		};
	}

	async wait(timeout: number = DEFAULT_WAIT_TIMEOUT_MS, signal?: AbortSignal): Promise<WaitResult> {
		if (!Number.isSafeInteger(timeout) || timeout <= 0)
			throw new Error(`Invalid timeout_ms "${timeout}": must be a positive integer.`);
		if (timeout > MAX_WAIT_TIMEOUT_MS)
			throw new Error(`timeout_ms (${timeout}) exceeds maximum allowed (${MAX_WAIT_TIMEOUT_MS} ms).`);
		const ms = Math.max(timeout, MIN_WAIT_TIMEOUT_MS);
		const prefix = timeout < ms ? `Adjusted timeout_ms from ${timeout} ms to minimum ${ms} ms. ` : "";
		return new Promise((resolve) => {
			const finish = (reason?: string) => {
				clearTimeout(timer);
				this.waiters.delete(finish);
				signal?.removeEventListener("abort", abort);
				if (reason) {
					resolve({ status: "interrupted", timed_out: false, message: prefix + reason, senders: [] });
				} else if (!this.pending.length) {
					resolve({
						status: "timeout",
						timed_out: true,
						message: `${prefix}No mailbox updates arrived within ${ms} ms.`,
						senders: [],
					});
				} else {
					const senders = [...new Set(this.pending.map((n) => n.senderPath))];
					const details = this.pending.map((n) => `${n.senderPath} (${n.kind})`).join(", ");
					resolve({
						status: "updated",
						timed_out: false,
						message: `${prefix}Mailbox update received from: ${details}.`,
						senders,
					});
				}
			};
			const abort = () => finish("Wait interrupted by caller.");
			const timer = setTimeout(finish, ms);
			if (signal?.aborted) abort();
			else if (this.pending.length) finish();
			else {
				this.waiters.add(finish);
				signal?.addEventListener("abort", abort, { once: true });
			}
		});
	}
}
