// Prompts submitted while agent_settled is running must start after the handlers, in arrival order.
import { AsyncLocalStorage } from "node:async_hooks";

// Never put the session in async context: a timer started by a hook can outlive it.
const caller = new AsyncLocalStorage<symbol>();

interface DeferredPrompt {
	start: () => Promise<void>;
	reject?: (error: Error) => void;
}

export class SettledPrompts {
	private readonly waiting: DeferredPrompt[] = [];
	private handler?: symbol;
	private current?: symbol;

	get busy(): boolean {
		return this.current !== undefined || this.waiting.length > 0;
	}

	/** A command at the front of the queue must not wait for itself or for the commands behind it. */
	get blocksCaller(): boolean {
		return this.busy && (this.current === undefined || caller.getStore() !== this.current);
	}

	/** Only awaited handlers need reentrant behavior. Public observers are not awaited. */
	async runHandlers(emit: () => Promise<void>): Promise<void> {
		this.handler = Symbol();
		try {
			await caller.run(this.handler, emit);
		} finally {
			this.handler = undefined;
		}
	}

	get inHandler(): boolean {
		return this.handler !== undefined && caller.getStore() === this.handler;
	}

	defer(start: () => Promise<void>): Promise<void> {
		if (this.inHandler) {
			// Waiting for the next run here would deadlock the handler that has to return first.
			this.waiting.push({
				start: () => start().catch((error: unknown) => console.error("Deferred prompt failed:", error)),
			});
			return Promise.resolve();
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.waiting.push({ start: () => start().then(resolve, reject), reject });
		return promise;
	}

	/** A stop cancels only requests submitted before it, not the next explicit prompt. */
	cancel(reason: string): void {
		for (const prompt of this.waiting) prompt.reject?.(new Error(reason));
		this.waiting.length = 0;
	}

	async drain(): Promise<void> {
		// A deferred prompt can itself reach agent_settled. Only the outer drain owns the queue.
		if (this.current) return;
		while (this.waiting.length) {
			this.current = Symbol();
			try {
				await caller.run(this.current, this.waiting.shift()!.start);
			} finally {
				this.current = undefined;
			}
		}
	}
}
