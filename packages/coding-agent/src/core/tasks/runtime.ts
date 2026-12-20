// Start one piece of work. Waiting, user-facing receipts and transcript ownership live in the session.
import type {
	AgentMessage,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import type { AgentSessionEventListener } from "../agent-session.ts";
import type { ExecuteToolOptions } from "../extensions/types.ts";
import type { SessionEntry } from "../session-manager.ts";

/** Fixed foreground window chosen by Bash and Codemode, independent of subsequent wait calls. */
export const TASK_INITIAL_WAIT_MS = 30_000;

/** Model-requested waits share bounds. The default here is for wait; starters choose their own. */
export const TASK_WAIT_MS = { min: 5_000, default: 30_000, max: 300_000 } as const;

/** Bounds the foreground cancellation call, never the lifetime of the work it stops. */
export const TASK_CANCEL_TIMEOUT_MS = 60_000;

/** Limit a model's wait_ms, not an internal policy such as immediate yield. */
export function clampTaskWaitMs(ms: number): number {
	if (!Number.isSafeInteger(ms) || ms < 0) throw new Error("Invalid task wait duration");
	return Math.min(TASK_WAIT_MS.max, Math.max(TASK_WAIT_MS.min, ms));
}

/** A nested invocation always waits for completion, regardless of the requested window. */
export interface TaskPolicy {
	/** Wait after startup in ms. Zero yields immediately; omit to wait for completion. */
	readonly yieldMs?: number;
	/** Reuse this object's ID, not its execution. Direct model calls on the same tool and branch only. */
	readonly key?: object;
}

interface TaskCallOptions extends ExecuteToolOptions {
	/** Observe the ID of this exact child, only if it starts managed work. Does not detach the call. */
	onTaskStarted?(taskId: string): void;
}

/** The capabilities that outlive the creating tool invocation. */
export interface TaskWork<Details = unknown> {
	readonly taskId: string;
	readonly signal: AbortSignal;
	/** Forward progress only while the invocation is still waiting. */
	update: AgentToolUpdateCallback<Details>;
	/** Use the work's lifetime, not the initiating turn's signal. */
	executeTool(name: string, args: unknown, options?: TaskCallOptions): Promise<AgentToolCallOutcome>;
	/** Announce a prompt. If an action is specified, its tool must be available to the model. Withdraw when answered. */
	requestInput(message: string, action?: string): () => void;
}

/** An operation can publish a change after the session commits its reply. */
export interface TaskReply {
	result: AgentToolResult<unknown>;
	accept?: () => void;
}

export type TaskAction = (input: unknown, signal?: AbortSignal) => TaskReply | Promise<TaskReply>;

/** Model-safe output only. Capture the range now; advance its cursor only in accept. */
export interface TaskProgress {
	content: AgentToolResult<unknown>["content"];
	/** Display metadata for this snapshot only. Never duplicate the output or store a live cursor here. */
	details?: unknown;
	accept?(): void;
}

/** Read-only transcript for one execution. Only live transcripts have an event source. */
export interface TaskInspection {
	readonly kind: "session";
	readonly entries: readonly SessionEntry[];
	readonly streamingMessage?: AgentMessage;
	subscribe?(listener: AgentSessionEventListener): () => void;
}

/** Local presentation only. Never sample progress or use a result cursor to populate this view. */
export interface TaskView {
	readonly title: string;
	summary?(): string;
	inspect?(): TaskInspection;
}

/** Returning this object confirms startup. Settle `done` after cleanup; reject with work.signal.reason on cancellation. */
export interface StartedTask<T> {
	/** For keyed work, report recoverable errors through finish(). A rejection other than cancellation blocks reuse. */
	done: Promise<T>;
	/** Bound to this run, not to the reusable task ID. Release live state when done settles. */
	view?: TaskView;
	/** The host samples a root on yield and wait timeout. No new output means no snapshot. */
	progress?(signal: AbortSignal): TaskProgress | undefined | Promise<TaskProgress | undefined>;
	/** Project the one business value after any outstanding progress delivery is resolved. */
	finish(value: T): TaskResult | Promise<TaskResult>;
	/** Live operations: the starter may add or withdraw a handler as the work changes state. */
	actions?: Readonly<Record<string, TaskAction>>;
	/** Additional input through the starter itself, not a separately advertised control. */
	onInput?: TaskAction;
}

export type TaskStarter<T, Details = unknown> = (work: TaskWork<Details>) => StartedTask<T> | Promise<StartedTask<T>>;

/** The callback is private to the host, never part of a message or tool hook. */
type TaskResult = AgentToolResult<unknown> & {
	/** Persist tool-local changes only when the session accepts the successful result, not its receipt. */
	onCommit?: () => void;
};

/** Bound to one invocation and its actual tool definition, not the provider's call id. */
export interface ToolTasks<Details = unknown> {
	/** Return this promise as the tool's result. The host chooses the caller's waiting policy. */
	run<T>(policy: TaskPolicy, start: TaskStarter<T, Details>): Promise<AgentToolResult<unknown>>;
	/** Call a live task's action as its starter or the exact tool designated by the starter's taskControls. */
	act(taskId: string, action: string, input?: unknown): Promise<AgentToolResult<unknown>>;
	/** Deliver to this keyed starter's current run, or synchronously return undefined to check saved history. */
	actIfRunning(taskId: string, input: unknown): Promise<AgentToolResult<unknown>> | undefined;
	/** Internal inspection for direct tool invocations; not a registered model tool. */
	list(): AgentToolResult<unknown>;
	/** Wait for this task's cleanup, independently of notification delivery. */
	cancel(taskId: string): Promise<AgentToolResult<unknown>>;
	/** Wait for a visible event. Only a timeout samples progress; notifications stay queued. */
	wait(waitMs: number): Promise<AgentToolResult<unknown>>;
}

export type TaskOutcome<T> =
	| { kind: "completed"; value: T }
	| { kind: "failed"; error: unknown }
	| { kind: "cancelled" };

export interface TaskHandle<T> {
	readonly started: Promise<StartedTask<T>>;
	readonly done: Promise<TaskOutcome<T>>;
}

/** A scope closes to new calls before cancelling and joining even the calls its owner did not await. */
export class TaskChildren {
	readonly signal: AbortSignal;
	private readonly controller = new AbortController();
	private readonly pending = new Set<Promise<AgentToolCallOutcome>>();

	constructor(parent: AbortSignal) {
		this.signal = AbortSignal.any([parent, this.controller.signal]);
	}

	/** Closing cancels child calls immediately, but the owner can still yield while they clean up. */
	get drained(): boolean {
		return this.controller.signal.aborted && this.pending.size === 0;
	}

	execute(
		signal: AbortSignal | undefined,
		invoke: (signal: AbortSignal) => Promise<AgentToolCallOutcome>,
	): Promise<AgentToolCallOutcome> {
		this.signal.throwIfAborted();
		const call = invoke(signal ? AbortSignal.any([signal, this.signal]) : this.signal);
		this.pending.add(call);
		const release = () => this.pending.delete(call);
		void call.then(release, release);
		return call;
	}

	async close(): Promise<void> {
		this.controller.abort();
		if (this.pending.size) await Promise.allSettled(this.pending);
	}
}

/** The caller registers the scope synchronously, before startup can acquire any resources. */
export function startTask<T, Details>(
	work: TaskWork<Details>,
	start: TaskStarter<T, Details>,
	children: TaskChildren,
): TaskHandle<T> {
	const started = (async () => {
		work.signal.throwIfAborted();
		return start(work);
	})();
	// Observe failure from the start. Cleanup belongs to the job, not to whomever waits for it.
	const done = started
		.then((task) => task.done)
		.then(
			(value): TaskOutcome<T> => ({ kind: "completed", value }),
			(error: unknown): TaskOutcome<T> => {
				// Node's abortable timers wrap the signal reason. A cleanup error can also arrive after abort.
				const { signal } = work;
				if (
					signal.aborted &&
					(error === signal.reason ||
						(error instanceof Error && error.name === "AbortError" && error.cause === signal.reason))
				) {
					return { kind: "cancelled" };
				}
				return { kind: "failed", error };
			},
		)
		.finally(() => children.close());
	return { started, done };
}
