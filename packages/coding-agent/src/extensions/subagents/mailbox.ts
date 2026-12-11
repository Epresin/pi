/**
 * Mailbox and coalesced parent notification delivery.
 */

export const IDLE_HOLD_MS = 200;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MIN_WAIT_TIMEOUT_MS = 10_000;
export const MAX_WAIT_TIMEOUT_MS = 3_600_000;

export const ACTIVITY_ENTRY_TYPE = "codex-subagents:activity";

export type SubagentActivityData =
	| { kind: "completed"; taskName: string; summary?: string }
	| { kind: "failed"; taskName: string; error: string }
	| { kind: "message"; taskName: string; text: string };

export interface MailboxNotice {
	key: string;
	senderPath: string;
	kind: "message" | "final_answer" | "error" | "interrupted";
	envelopeText: string;
	preview: string;
	timestamp: number;
}

/**
 * Codex V2 `wait_agent` output shape:
 * - `message` + `timed_out` go to the model (no duplicate content previews);
 * - `status` + `senders` stay in Pi `details` for TUI rendering.
 */
export interface WaitResult {
	status: "updated" | "timeout" | "interrupted";
	timed_out: boolean;
	message: string;
	senders: string[];
}

export interface CombinedDelivery {
	content: string;
	notices: MailboxNotice[];
}

/**
 * Coalesces mailbox notices destined for `/root`:
 * - `wakeIdle: true` (e.g. FINAL_ANSWER): flushes at `turn_end` when busy, or
 *   after a short idle hold when idle (triggering a root turn).
 * - `wakeIdle: false` (e.g. QueueOnly `send_message` to `/root`): flushes at
 *   `turn_end` when busy, or stays queued while `/root` is idle until the next
 *   turn / `wait_agent` (matching Codex V2 default `QueueOnly` semantics).
 */
export class RootOutbox {
	private pending: MailboxNotice[] = [];
	private hasWakeTrigger = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private readonly deliver: (delivery: CombinedDelivery, triggerTurn: boolean) => void;
	private readonly isRootRunning: () => boolean;

	constructor(
		deliver: (delivery: CombinedDelivery, triggerTurn: boolean) => void,
		isRootRunning: () => boolean,
	) {
		this.deliver = deliver;
		this.isRootRunning = isRootRunning;
	}

	enqueue(notice: MailboxNotice, options: { wakeIdle?: boolean } = {}): void {
		if (this.disposed) return;
		const wakeIdle = options.wakeIdle ?? true;
		this.pending.push(notice);
		if (wakeIdle) {
			this.hasWakeTrigger = true;
		}
		if (!this.isRootRunning() && this.hasWakeTrigger) {
			this.arm();
		}
	}

	onTurnEnd(stopReason: string | undefined): void {
		if (stopReason !== "aborted" && stopReason !== "error") {
			this.flush();
		}
	}

	onAgentEnd(): void {
		if (this.pending.length > 0 && this.hasWakeTrigger) {
			this.arm();
		}
	}

	hasPending(): boolean {
		return this.pending.length > 0;
	}

	takeAll(): CombinedDelivery | undefined {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (this.pending.length === 0) return undefined;
		const notices = this.pending;
		this.pending = [];
		this.hasWakeTrigger = false;
		return {
			content: notices.map((n) => n.envelopeText).join("\n\n---\n\n"),
			notices,
		};
	}

	flush(): void {
		const triggerTurn = this.hasWakeTrigger;
		const combined = this.takeAll();
		if (combined) {
			this.deliver(combined, triggerTurn);
		}
	}

	reset(): void {
		this.disposed = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.pending = [];
		this.hasWakeTrigger = false;
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.pending = [];
		this.hasWakeTrigger = false;
	}

	private arm(): void {
		this.timer ??= setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, IDLE_HOLD_MS);
	}
}

interface Waiter {
	resolve: (result: WaitResult) => void;
	cleanup: () => void;
}

/**
 * Per-agent mailbox update tracker used by `wait_agent`.
 */
export class AgentMailboxHub {
	private readonly waitersByRecipient = new Map<string, Set<Waiter>>();
	private readonly unseenByRecipient = new Map<string, MailboxNotice[]>();

	recordUpdate(recipientPath: string, notice: MailboxNotice): void {
		const waiters = this.waitersByRecipient.get(recipientPath);
		if (waiters && waiters.size > 0) {
			const snapshot = [...waiters];
			waiters.clear();
			const result = this.buildUpdateResult([notice]);
			for (const w of snapshot) {
				w.cleanup();
				w.resolve(result);
			}
			return;
		}

		let queue = this.unseenByRecipient.get(recipientPath);
		if (!queue) {
			queue = [];
			this.unseenByRecipient.set(recipientPath, queue);
		}
		queue.push(notice);
	}

	interruptWaiters(recipientPath: string, reason = "Wait interrupted by new input."): void {
		const waiters = this.waitersByRecipient.get(recipientPath);
		if (!waiters || waiters.size === 0) return;
		const snapshot = [...waiters];
		waiters.clear();
		const result: WaitResult = {
			status: "interrupted",
			timed_out: false,
			message: reason,
			senders: [],
		};
		for (const w of snapshot) {
			w.cleanup();
			w.resolve(result);
		}
	}

	waitForUpdate(
		recipientPath: string,
		timeoutMs: number,
		signal?: AbortSignal,
		adjustmentNote?: string,
	): Promise<WaitResult> {
		const unseen = this.unseenByRecipient.get(recipientPath);
		if (unseen && unseen.length > 0) {
			this.unseenByRecipient.delete(recipientPath);
			return Promise.resolve(this.buildUpdateResult(unseen, adjustmentNote));
		}

		if (signal?.aborted) {
			return Promise.resolve({
				status: "interrupted",
				timed_out: false,
				message: "Wait interrupted by caller.",
				senders: [],
			});
		}

		return new Promise<WaitResult>((resolve) => {
			let settled = false;
			let waiters = this.waitersByRecipient.get(recipientPath);
			if (!waiters) {
				waiters = new Set();
				this.waitersByRecipient.set(recipientPath, waiters);
			}

			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({
					status: "interrupted",
					timed_out: false,
					message: "Wait interrupted by caller.",
					senders: [],
				});
			};

			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				const base = `No mailbox updates arrived within ${timeoutMs} ms.`;
				resolve({
					status: "timeout",
					timed_out: true,
					message: adjustmentNote ? `${adjustmentNote} ${base}` : base,
					senders: [],
				});
			}, timeoutMs);

			const cleanup = () => {
				clearTimeout(timer);
				waiters?.delete(waiter);
				signal?.removeEventListener("abort", onAbort);
			};

			const waiter: Waiter = {
				resolve: (res) => {
					if (settled) return;
					settled = true;
					resolve(adjustmentNote ? { ...res, message: `${adjustmentNote} ${res.message}` } : res);
				},
				cleanup,
			};

			waiters.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	clearAll(): void {
		for (const path of [...this.waitersByRecipient.keys()]) {
			this.interruptWaiters(path, "Session shut down.");
		}
		this.waitersByRecipient.clear();
		this.unseenByRecipient.clear();
	}

	private buildUpdateResult(notices: MailboxNotice[], adjustmentNote?: string): WaitResult {
		const senders = [...new Set(notices.map((n) => n.senderPath))];
		const details = notices.map((n) => `${n.senderPath} (${n.kind})`).join(", ");
		const base = `Mailbox update received from: ${details}.`;
		return {
			status: "updated",
			timed_out: false,
			message: adjustmentNote ? `${adjustmentNote} ${base}` : base,
			senders,
		};
	}
}
