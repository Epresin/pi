// Pending session notifications are not user steering. A tree change can hide them, not redirect them.
import type { CustomMessage } from "./messages.ts";
import type { SessionManager } from "./session-manager.ts";

export class SessionDeliveries {
	private readonly pending = new Map<CustomMessage, string | null>();
	private readonly history: SessionManager;
	paused = false;

	constructor(history: SessionManager) {
		this.history = history;
	}

	enqueue(message: CustomMessage, source: string | null): void {
		if (source !== null && !this.history.getEntry(source)) throw new Error("Unknown notification source entry");
		this.pending.set(message, source);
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

	/** Commit by draft identity even if an extension supplied a replacement. */
	accept(draft: CustomMessage): void {
		this.pending.delete(draft);
	}

	clear(): void {
		this.pending.clear();
	}
}
