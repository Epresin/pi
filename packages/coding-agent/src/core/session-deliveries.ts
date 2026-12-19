// Pending session notifications are not user steering. A tree change can hide them, not redirect them.
import type { CustomMessage } from "./messages.ts";
import type { SessionManager } from "./session-manager.ts";

type WakeReason = "notification" | "interrupted" | "timeout";

export class SessionDeliveries {
	private readonly pending = new Map<CustomMessage, string | null>();
	private readonly selected = new Set<CustomMessage>();
	private readonly waiters = new Set<(reason: WakeReason) => void>();
	private readonly history: SessionManager;
	paused = false;

	constructor(history: SessionManager) {
		this.history = history;
	}

	enqueue(message: CustomMessage, source: string | null): void {
		if (source !== null && !this.history.getEntry(source)) throw new Error("Unknown notification source entry");
		this.pending.set(message, source);
		if (this.waiters.size && this.preview()) {
			for (const wake of this.waiters) wake("notification");
		}
	}

	/** Wait for news without reserving or taking a message. Never used by a tool's initial wait. */
	async wait(ms: number, signal?: AbortSignal): Promise<WakeReason> {
		signal?.throwIfAborted();
		// No await between checking the queue and registering: a notification cannot slip past.
		if (this.preview()) return "notification";
		const { promise, resolve } = Promise.withResolvers<WakeReason>();
		const stop = () => resolve("interrupted");
		const timer = setTimeout(() => resolve("timeout"), ms);
		this.waiters.add(resolve);
		signal?.addEventListener("abort", stop, { once: true });
		try {
			const reason = await promise;
			signal?.throwIfAborted();
			return reason;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
			this.waiters.delete(resolve);
		}
	}

	/** Steering ends the idle wait, not the work or the current tool batch. */
	interruptWait(): void {
		for (const wake of this.waiters) wake("interrupted");
	}

	/** Preview in arrival order. A snapshot does not remove entries or authorize a wakeup. */
	preview(): CustomMessage[] | undefined {
		if (this.paused || !this.pending.size) return undefined;
		const leaf = this.history.getLeafId();
		let branch: Set<string> | undefined;
		const messages: CustomMessage[] = [];
		for (const [message, source] of this.pending) {
			if (source !== null && source !== leaf) {
				branch ??= new Set(this.history.getBranch().map((entry) => entry.id));
				if (!branch.has(source)) continue;
			}
			messages.push(message);
		}
		return messages.length ? messages : undefined;
	}

	/** Reserve the drafts that are actually going into a turn, not those seen by finishTurn. */
	select(): CustomMessage[] | undefined {
		const messages = this.preview();
		if (messages) for (const message of messages) this.selected.add(message);
		return messages;
	}

	/** Withdraw an obsolete input request unless it is already entering a turn. */
	withdraw(draft: CustomMessage): boolean {
		return !this.selected.has(draft) && this.pending.delete(draft);
	}

	/** An interrupted turn leaves its uncommitted suffix pending. */
	release(): void {
		this.selected.clear();
	}

	/** Commit by draft identity even if an extension supplied a replacement. */
	accept(draft: CustomMessage): void {
		this.selected.delete(draft);
		this.pending.delete(draft);
	}

	clear(): void {
		this.selected.clear();
		this.pending.clear();
	}
}
