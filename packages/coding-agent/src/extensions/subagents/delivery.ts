// Route child reports to the root at committed turn boundaries or after a short idle hold.
import type { AgentSession } from "../../core/agent-session.ts";
import type { BoundaryState } from "../../core/extensions/types.ts";
import {
	ACTIVITY_ENTRY_TYPE,
	AgentMailbox,
	isMailboxNotice,
	MAILBOX_MESSAGE_TYPE,
	type MailboxNotice,
	noticeKeys,
} from "./mailbox.ts";
import type { AgentRegistry } from "./registry.ts";

const IDLE_HOLD_MS = 200;

function storedNotice(data: unknown): MailboxNotice | undefined {
	return data && typeof data === "object" && "notice" in data && isMailboxNotice(data.notice)
		? data.notice
		: undefined;
}

export class RootDelivery {
	readonly mailbox = new AgentMailbox();
	private readonly session: AgentSession;
	private readonly registry: AgentRegistry;
	private readonly unsubscribe: () => void;
	private timer?: ReturnType<typeof setTimeout>;
	private closed = false;
	private interrupted = false;

	constructor(session: AgentSession, registry: AgentRegistry) {
		this.session = session;
		this.registry = registry;
		// Activity entries form the outbox. The corresponding custom message is the receipt.
		for (const entry of session.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ACTIVITY_ENTRY_TYPE) {
				const notice = storedNotice(entry.data);
				if (notice) this.mailbox.enqueue(notice);
			} else if (entry.type === "custom_message" && entry.customType === MAILBOX_MESSAGE_TYPE) {
				this.mailbox.acknowledge(noticeKeys(entry.details));
			}
		}
		this.unsubscribe = session.subscribe((event) => this.mailbox.observe(event));
	}

	enqueue(notice: MailboxNotice): void {
		this.mailbox.enqueue(notice);
		this.registry.changed();
		this.arm();
	}

	onSettled(aborted: boolean): void {
		// A late child result is mail, not authority to undo the user's interrupt.
		this.interrupted = aborted;
		if (aborted) {
			clearTimeout(this.timer);
			this.timer = undefined;
		} else {
			this.arm();
		}
	}

	private get canWake(): boolean {
		return !this.closed && !this.interrupted && !this.session.isStreaming && this.mailbox.wakesRoot;
	}

	private arm(): void {
		if (this.timer || !this.canWake) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!this.canWake) return;
			// Navigation and manual compaction own the context. A successful branch switch
			// closes this delivery; a cancelled navigation still needs to process the mail.
			if (!this.session.isIdle) {
				void this.session.waitForIdle().then(() => this.arm());
				return;
			}
			void this.session
				.sendCustomMessage(this.mailbox.message(), { triggerTurn: true, deliverAs: "steer" })
				.catch((error) => {
					if (!this.closed)
						this.session.extensionRunner.emitError({
							extensionPath: "builtin:subagents",
							event: "send_message",
							error: String(error),
						});
				});
		}, IDLE_HOLD_MS);
	}

	async settle(event: BoundaryState, signal?: AbortSignal) {
		if (event.outcome !== "completed") return;
		while (!this.closed && !signal?.aborted && !this.mailbox.wakesRoot && this.registry.runningCount()) {
			await this.registry.waitForChange(signal);
		}
		if (!this.closed && !signal?.aborted) return this.mailbox.propose(event, this.mailbox.wakesRoot);
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.timer);
		this.unsubscribe();
		this.mailbox.interrupt("Session shut down.");
		this.registry.changed();
	}
}
