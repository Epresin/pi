// Join receipts, actions and automatic notifications to the exact drafts the session accepts.
import { statSync } from "node:fs";
import type { AgentMessage, AgentToolResult, ToolExecution } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { CustomMessage } from "../messages.ts";
import type { SessionDeliveries } from "../session-deliveries.ts";
import type { SessionManager } from "../session-manager.ts";

interface PendingCall {
	kind: "receipt" | "action" | "result";
	result: AgentToolResult<unknown>;
	/** Add the address to a keyed foreground result after the original tool's result hooks. */
	heading?: string;
	accept(message: ToolResultMessage, entryId: string): void;
	abandon(): void;
}

/** Two parallel calls can finish before either has a message. */
export class TaskCommits {
	private readonly calls = new Map<ToolExecution, PendingCall>();
	private readonly drafts = new WeakMap<ToolResultMessage, ToolExecution>();
	private readonly automatic = new WeakMap<CustomMessage, { accept(entryId: string): void; unconfirmed(): void }>();

	stage(execution: ToolExecution, call: PendingCall): AgentToolResult<unknown> {
		if (this.calls.has(execution)) {
			// A wait batch is one draft. Two independently staged replies cannot share a commit.
			call.abandon();
			throw new Error("This invocation already has a pending task result");
		}
		this.calls.set(execution, call);
		return call.result;
	}

	/** A receipt isn't the originating tool's result. Its hook runs when the work finishes. */
	skipHooks(execution: ToolExecution, result: AgentToolResult<unknown>): boolean {
		const call = this.calls.get(execution);
		if (!call) return false;
		if (call.result !== result) {
			this.calls.delete(execution);
			call.abandon();
			return false;
		}
		return call.kind === "receipt";
	}

	/** A yielded call's nested summary belongs on the final delivery, not the receipt. */
	prepare(execution: ToolExecution, draft: ToolResultMessage): boolean {
		const call = this.calls.get(execution);
		if (!call) return false;
		if (call.heading) draft.content = [{ type: "text", text: call.heading }, ...draft.content];
		this.drafts.set(draft, execution);
		return call.kind === "receipt";
	}

	track(message: CustomMessage, accept: (entryId: string) => void, unconfirmed: () => void): void {
		this.automatic.set(message, { accept, unconfirmed });
	}

	/**
	 * Only a terminal delivery needs this guard. _persist can throw AFTER an append, rolling
	 * back the in-memory leaf even though the JSONL grew. Never retry that body blindly.
	 */
	guardWrite(draft: AgentMessage, history: SessionManager, queue: SessionDeliveries): (() => void) | undefined {
		if (draft.role !== "custom") return;
		const delivery = this.automatic.get(draft);
		if (!delivery) return;
		const leaf = history.getLeafId();
		const path = history.getSessionFile();
		const size = path ? fileSize(path) : undefined;
		return () => {
			if (leaf === history.getLeafId() && (!path || (size !== undefined && size === fileSize(path)))) return;
			this.automatic.delete(draft);
			queue.accept(draft);
			delivery.unconfirmed();
		};
	}

	accept(draft: AgentMessage, message: AgentMessage, entryId: string): void {
		if (draft.role === "custom") {
			const acknowledge = this.automatic.get(draft);
			this.automatic.delete(draft);
			acknowledge?.accept(entryId);
		} else if (draft.role === "toolResult" && message.role === "toolResult") {
			const execution = this.drafts.get(draft);
			if (!execution) return;
			this.drafts.delete(draft);
			const call = this.calls.get(execution);
			this.calls.delete(execution);
			call?.accept(message, entryId);
		}
	}

	/** A failed prefix write can prevent even the preparation of later drafts. */
	abandon(): void {
		for (const call of this.calls.values()) call.abandon();
		this.calls.clear();
	}
}

function fileSize(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}
