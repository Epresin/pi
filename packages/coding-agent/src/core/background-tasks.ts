// A session owns the execution after a model-facing call yields. Tools never have to restart.
import { randomUUID } from "node:crypto";
import type { AgentMessage, AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { NestedToolCalls } from "@earendil-works/pi-ai";
import { BackgroundProgress } from "./background-progress.ts";
import {
	BACKGROUND_ACK,
	BACKGROUND_COMPLETION,
	BACKGROUND_RESULT,
	type BackgroundResult,
	type BackgroundTaskInfo,
	backgroundMessage,
	deliveredTasks,
	limitBackgroundContent,
	restoreBackgroundResults,
} from "./background-results.ts";
import type { SessionEntry } from "./session-manager.ts";

export { type BackgroundTaskInfo, isBackgroundReceipt } from "./background-results.ts";

type TaskSource = { provider: string; model: string } | undefined;

interface BackgroundHost {
	source(): TaskSource;
	steering(): boolean;
	canPreview(): boolean;
	activate(): void;
	finalize(
		task: BackgroundTaskInfo,
		args: Record<string, unknown>,
		result: AgentToolResult<unknown>,
		source: TaskSource,
	): Promise<{
		content: AgentToolResult["content"];
		isError: boolean;
		nestedCalls?: NestedToolCalls;
	}>;
	persist(type: string, result: BackgroundResult | { backgroundTasks: BackgroundTaskInfo[] }): void;
	ready(): void;
	error(error: unknown): void;
}

const MAX_RUNNING = 32;
const RECENT_LIMIT = 32;

function failure(error: unknown): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
		details: {},
		isError: true,
	};
}

export class BackgroundTasks {
	private readonly host: BackgroundHost;
	private readonly tasks = new Map<string, BackgroundTaskInfo>();
	private readonly running = new Map<string, { controller: AbortController; progress: BackgroundProgress }>();
	private readonly pending = new Map<string, BackgroundResult>();
	// Only one delivery can be committing at a time: wait runs sequentially, auto-delivery between batches.
	private proposal?: { target: AgentMessage | string; tasks: BackgroundTaskInfo[] };
	/** Only receipts we actually issued bypass the final output hook, never matching extension data. */
	private readonly receipts = new WeakSet<AgentToolResult<unknown>>();
	private readonly listeners = new Set<() => void>();
	private readonly steerListeners = new Set<() => void>();
	private readonly waiters = new Set<() => void>();

	constructor(host: BackgroundHost) {
		this.host = host;
	}

	get hasRunning(): boolean {
		return this.running.size > 0;
	}
	get hasPending(): boolean {
		return this.pending.size > 0;
	}
	get hasTasks(): boolean {
		return this.tasks.size > 0;
	}

	isRunning(id: string): boolean {
		return this.running.has(id);
	}

	isReceipt(result: AgentToolResult<unknown>): boolean {
		return this.receipts.has(result);
	}

	list(): readonly BackgroundTaskInfo[] {
		return [...this.tasks.values()];
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** A steering message ends only the foreground wait, not the underlying work. */
	steer(): void {
		for (const notify of this.steerListeners) notify();
		for (const notify of this.waiters) notify();
	}

	/** Run once, forwarding abort and updates only until control returns to the model. */
	async run(
		tool: AgentTool,
		yieldMs: number,
		toolCallId: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
	): Promise<AgentToolResult<unknown>> {
		signal?.throwIfAborted();
		if (this.running.size + this.steerListeners.size >= MAX_RUNNING) {
			throw new Error(`Background task limit reached (${MAX_RUNNING}). Wait for a task to finish or cancel one.`);
		}
		const startedAt = Date.now();
		const source = this.host.source();
		const controller = new AbortController();
		const abort = () => controller.abort(signal?.reason);
		const yieldNow = Promise.withResolvers<undefined>();
		const detach = () => yieldNow.resolve(undefined);
		const immediate = yieldMs === 0 || this.host.steering();
		const timer = immediate ? undefined : setTimeout(detach, yieldMs);
		this.steerListeners.add(detach);
		signal?.addEventListener("abort", abort, { once: true });
		const progress = new BackgroundProgress(onUpdate);
		try {
			const completion = tool.execute(toolCallId, args, controller.signal, progress.update).catch(failure);
			const result = immediate ? undefined : await Promise.race([completion, yieldNow.promise]);
			if (result) return result;
			if (signal?.aborted) return await completion;
			const first = !this.hasTasks;
			const id = randomUUID().slice(0, 12);
			const task: BackgroundTaskInfo = { id, toolName: tool.name, toolCallId, status: "running", startedAt };
			this.tasks.set(id, task);
			this.running.set(id, { controller, progress });
			void this.finish(task, args, completion, source).catch(this.host.error);
			if (first) this.host.activate();
			this.changed();
			const receipt: AgentToolResult<unknown> = {
				content: [
					{
						type: "text",
						text: `[Background task ${id} (${tool.name}) running. Its result will be delivered automatically.]`,
					},
				],
				details: { backgroundTask: task },
			};
			this.receipts.add(receipt);
			return receipt;
		} finally {
			progress.detach();
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			this.steerListeners.delete(detach);
		}
	}

	private async finish(
		task: BackgroundTaskInfo,
		args: Record<string, unknown>,
		completion: Promise<AgentToolResult<unknown>>,
		source: TaskSource,
	): Promise<void> {
		const result = await completion;
		const active = this.running.get(task.id);
		if (!active) return;
		try {
			const { content, isError, nestedCalls } = await this.host.finalize(task, args, result, source);
			this.complete({
				task: { ...task, status: isError ? "failed" : "completed" },
				content: active.progress.remaining(await limitBackgroundContent(content)),
				nestedCalls,
			});
		} catch (error) {
			this.complete({ task: { ...task, status: "failed" }, content: failure(error).content });
		}
	}

	private complete(result: BackgroundResult): void {
		const { task } = result;
		// Cancellation and a late tool resolution compete for one terminal transition.
		if (!this.running.delete(task.id)) return;
		this.tasks.set(task.id, task);
		this.pending.set(task.id, result);
		try {
			this.host.persist(BACKGROUND_COMPLETION, result);
		} catch (error) {
			this.host.error(error);
		}
		this.changed();
		for (const notify of this.waiters) notify();
		this.host.ready();
	}

	cancel(id: string): boolean {
		const active = this.running.get(id);
		const task = this.tasks.get(id);
		if (!active || !task) return false;
		active.controller.abort();
		this.complete({
			task: { ...task, status: "cancelled" },
			content: [{ type: "text", text: "Cancellation requested." }],
		});
		return true;
	}

	private changed(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (error) {
				this.host.error(error);
			}
		}
	}

	/** Only model-issued waits have a deadline. A print host draining jobs waits for an actual event. */
	async wait(signal?: AbortSignal, timeoutMs?: number): Promise<"event" | "timeout"> {
		if (!this.hasRunning || this.hasPending || this.host.steering() || signal?.aborted) return "event";
		if (timeoutMs === 0) return "timeout";
		const { promise, resolve } = Promise.withResolvers<"event" | "timeout">();
		const notify = () => resolve("event");
		const timer = timeoutMs === undefined ? undefined : setTimeout(() => resolve("timeout"), timeoutMs);
		this.waiters.add(notify);
		signal?.addEventListener("abort", notify, { once: true });
		try {
			return await promise;
		} finally {
			clearTimeout(timer);
			this.waiters.delete(notify);
			signal?.removeEventListener("abort", notify);
		}
	}

	/** Share a bounded progress budget across running tasks. Reading a preview never acknowledges completion. */
	readProgress() {
		const now = Date.now();
		const limit = Math.floor(32_768 / Math.max(1, this.running.size));
		const canPreview = this.host.canPreview();
		return Array.from(this.running, ([id, { progress }]) => {
			const task = this.tasks.get(id)!;
			const last = progress.lastOutputAt;
			return {
				info: {
					...task,
					elapsedMs: Math.max(0, now - task.startedAt),
					lastOutputAgoMs: last === undefined ? null : Math.max(0, now - last),
				},
				text: canPreview ? progress.read(limit) : undefined,
			};
		});
	}

	/** A proposal is not a receipt. Only persisting the message consumes its results. */
	message(waitId?: string): ReturnType<typeof backgroundMessage> | undefined {
		if (!this.pending.size) return undefined;
		const results = [...this.pending.values()];
		const message = backgroundMessage(results);
		this.proposal = { target: waitId ?? message, tasks: results.map((result) => result.task) };
		return message;
	}

	acknowledge(message: AgentMessage): void {
		const proposal = this.proposal;
		if (!proposal || (message.role !== "custom" && message.role !== "toolResult")) return;
		if (proposal.target !== (message.role === "toolResult" ? message.toolCallId : message)) return;
		this.proposal = undefined;
		for (const task of proposal.tasks) this.pending.delete(task.id);
		// Extensions may replace a wait result or a custom message, including its metadata. Never
		// retry the original output in that case: it could contain data a hook deliberately removed.
		const recorded = deliveredTasks(message.details);
		if (
			(message.role === "custom" ? message.customType !== BACKGROUND_RESULT : message.toolName !== "wait") ||
			proposal.tasks.some((task, i) => recorded[i]?.id !== task.id || recorded[i].status !== task.status)
		) {
			this.host.persist(BACKGROUND_ACK, { backgroundTasks: proposal.tasks });
		}
		for (const [id, task] of this.tasks) {
			if (this.tasks.size <= RECENT_LIMIT) break;
			if (task.status !== "running" && !this.pending.has(id)) this.tasks.delete(id);
		}
	}

	/** A branch switch invalidates every old controller, even if its tool ignores abort. */
	reset(branch?: readonly SessionEntry[]): void {
		const previous = this.hasTasks;
		for (const { controller } of this.running.values()) controller.abort();
		this.running.clear();
		this.tasks.clear();
		this.pending.clear();
		this.proposal = undefined;
		for (const notify of this.waiters) notify();
		if (branch) {
			const { recent, pending } = restoreBackgroundResults(branch);
			for (const task of recent.slice(-RECENT_LIMIT)) this.tasks.set(task.id, task);
			for (const result of pending) {
				this.tasks.set(result.task.id, result.task);
				this.pending.set(result.task.id, result);
			}
		} else {
			this.listeners.clear();
		}
		if (previous || this.hasTasks) this.changed();
	}
}
