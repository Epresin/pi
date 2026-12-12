// Agent identities outlive individual turns. Each turn owns its slot until its own teardown finishes.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "../../core/agent-session.ts";
import { AgentMailbox } from "./mailbox.ts";
import type { AgentNodeStatus, PersistedAgentNode } from "./persistence.ts";

export const DEFAULT_MAX_CONCURRENT_AGENTS = 4;
export const DEFAULT_MAX_DEPTH = 3;

type IdleStatus = Exclude<AgentNodeStatus, "running">;
type Turn = {
	kind: "opening" | "running" | "stopping";
	finished: Promise<void>;
	response?: AssistantMessage;
	release: () => void;
};

export class LiveAgentNode {
	readonly taskName: string;
	readonly parentPath: string;
	readonly mailbox = new AgentMailbox();
	readonly snapshot: PersistedAgentNode;
	turn?: Turn;
	session?: AgentSession;
	unsubscribe?: () => void;
	currentTool?: string;
	private idleStatus: IdleStatus;

	constructor(snapshot: PersistedAgentNode) {
		this.taskName = snapshot.taskName;
		this.parentPath = snapshot.parentPath;
		this.snapshot = { ...snapshot, pending: undefined };
		this.idleStatus = snapshot.status === "running" ? "interrupted" : snapshot.status;
		for (const notice of snapshot.pending ?? []) this.mailbox.enqueue(notice);
	}

	get status(): AgentNodeStatus {
		return this.turn ? "running" : this.idleStatus;
	}
	get modelId() {
		return this.snapshot.modelId ?? "unknown";
	}
	get startedAt() {
		return this.snapshot.startedAt;
	}
	get updatedAt() {
		return this.snapshot.updatedAt;
	}
	get toolUses() {
		return this.snapshot.toolUses;
	}
	get lastError() {
		return this.snapshot.lastError;
	}
	get lastSummary() {
		return this.snapshot.lastSummary;
	}
	get sessionFile() {
		return this.snapshot.sessionFile;
	}
	get sessionLeafId() {
		return this.snapshot.sessionLeafId;
	}

	reserve() {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.turn = { kind: "opening", finished: promise, release: resolve };
		this.snapshot.updatedAt = Date.now();
		return this.turn;
	}

	finish(status: IdleStatus): void {
		this.idleStatus = status;
		this.currentTool = undefined;
		this.snapshot.updatedAt = Date.now();
		this.turn?.release();
		this.turn = undefined;
	}

	checkpoint(): PersistedAgentNode {
		if (this.session) this.snapshot.sessionLeafId = this.session.sessionManager.getLeafId();
		return {
			...this.snapshot,
			status: this.status,
			// Setup alone does not materialize a session file, e.g. cancellation during startup.
			sessionFile: this.session && !this.session.messages.length ? undefined : this.sessionFile,
			pending: this.mailbox.messages.length ? this.mailbox.messages : undefined,
		};
	}

	async interrupt(): Promise<void> {
		const turn = this.turn;
		if (!turn) return;
		turn.kind = "stopping";
		this.mailbox.interrupt("Agent interrupted.");
		await this.session?.abort();
		await turn.finished;
	}
}

export class AgentRegistry {
	readonly nodes = new Map<string, LiveAgentNode>();
	private readonly listeners = new Set<() => void>();

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	changed(): void {
		for (const listener of this.listeners) listener();
	}

	runningCount(): number {
		let count = 0;
		for (const node of this.nodes.values()) if (node.turn) count++;
		return count;
	}

	/** Reserve synchronously, before any loader or extension can yield. */
	reserve(node: LiveAgentNode): void {
		if (node.turn) throw new Error(`Agent "${node.taskName}" is already busy.`);
		if (this.runningCount() >= DEFAULT_MAX_CONCURRENT_AGENTS) {
			throw new Error(
				`Concurrent subagent limit reached (${DEFAULT_MAX_CONCURRENT_AGENTS} running). Wait for an active agent to finish or interrupt one first.`,
			);
		}
		node.reserve();
		this.nodes.set(node.taskName, node);
		this.changed();
	}

	waitForChange(signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				unsubscribe();
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const unsubscribe = this.onChange(done);
			if (signal?.aborted) done();
			else signal?.addEventListener("abort", done, { once: true });
		});
	}
}
