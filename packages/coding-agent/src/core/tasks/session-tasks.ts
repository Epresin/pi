// Session-local work registry. A tool invocation may start one job or operate an existing one.
import { randomBytes } from "node:crypto";
import type { AgentMessage, AgentToolCallOutcome, AgentToolResult, ToolExecution } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, NestedToolCalls, Usage } from "@earendil-works/pi-ai";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { createEventBus, type EventBusController } from "../event-bus.ts";
import type { ExtensionToolContext, ToolDefinition } from "../extensions/types.ts";
import type { CustomMessage } from "../messages.ts";
import type { NestedToolCallOptions } from "../nested-tool-calls.ts";
import type { SessionDeliveries } from "../session-deliveries.ts";
import type { CompactionEntry, SessionManager, SessionProjection } from "../session-manager.ts";
import { formatToolDuration } from "../tools/render-utils.ts";
import { TaskCommits } from "./delivery.ts";
import { ProgressBatch } from "./progress.ts";
import {
	type StartedTask,
	startTask,
	TASK_CANCEL_TIMEOUT_MS,
	TASK_WAIT_TIMEOUT_MS,
	type TaskAction,
	TaskChildren,
	type TaskInspection,
	type TaskOutcome,
	type TaskPolicy,
	type TaskProgress,
	type TaskReply,
	type TaskStarter,
	type TaskView,
	type TaskWork,
	type ToolTasks,
} from "./runtime.ts";
import {
	cancelConfirmation,
	inputPrefix,
	NOTIFICATION_AVAILABLE,
	receiptHeading,
	resultHeading,
	type TaskReceipt,
	type WaitSection,
	waitHeading,
} from "./transcript.ts";

type Result = AgentToolResult<unknown>;
type Status = "starting" | "running" | "stopping" | TaskOutcome<unknown>["kind"];

/** The receipt identifies this run even when the tool reuses the task ID for a later run. */
export interface BackgroundTaskInfo {
	readonly taskId: string;
	readonly receiptId: string;
	readonly toolCallId: string;
	readonly tool: string;
	readonly status: Exclude<Status, "starting">;
	readonly deliveryState: TaskDelivery["state"];
	readonly startedAt: number;
	readonly endedAt?: number;
	readonly title: string;
	readonly summary?: string;
	readonly provider?: string;
	readonly model?: string;
	readonly thinkingLevel?: string;
	readonly inspectable: boolean;
}

interface SessionTaskHost {
	history: SessionManager;
	queue: SessionDeliveries;
	hasSteering(): boolean;
	wake(): void;
	definition(name: string): ToolDefinition | undefined;
	declared(name: string): boolean;
	execute(
		parent: ToolExecution,
		name: string,
		args: unknown,
		options: NestedToolCallOptions,
	): Promise<AgentToolCallOutcome>;
	finalize(execution: ToolExecution, result: Result): Promise<Result & { nestedCalls?: NestedToolCalls }>;
	usage(usage: Usage, taskId: string, provider: string, model: string): void;
}

interface TaskDelivery {
	source: string;
	state: "pending" | "delivered" | "unconfirmed";
	withdrawCancellation?: () => void;
}

// Keep only the last admission per key, independently of the recent-task cache. A new record
// each time prevents late callbacks from changing a later execution's eligibility.
interface TaskSlot {
	readonly id: string;
	readonly tool: ToolDefinition;
	lastSuccess?: string;
	state: "busy" | "ready" | "blocked";
}

interface Task {
	id: string;
	readonly toolCallId: string;
	slot?: TaskSlot;
	nested: boolean;
	tool: ToolDefinition;
	parent?: Task;
	status: Status;
	startedAt: number;
	endedAt?: number;
	controller: AbortController;
	scope: TaskChildren;
	canYield: boolean;
	actions?: StartedTask<unknown>["actions"];
	onInput?: TaskAction;
	progress?: StartedTask<unknown>["progress"];
	view?: TaskView;
	stoppedByUser?: boolean;
	resultError?: boolean;
	input?: CustomMessage;
	action?: Promise<void>;
	delivery?: TaskDelivery;
	/** Only while working. Do not retain a completed tool's full result in recent history. */
	done?: Promise<TaskOutcome<unknown>>;
	failedChild?: string;
	joined: Promise<void>;
}

// Pending deliveries don't occupy live slots and must never be evicted as recent history.
const MAX_RUNNING = 32;
const MAX_NESTED = 128;
const RECENT_LIMIT = 32;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_SUMMARY_CHARS = 4096;
const CANCELLED_TEXT = "Task cancelled.";
const NO_BACKGROUND_WORK = { running: 0, pending: false };

export class SessionTasks {
	readonly commits = new TaskCommits();
	private readonly host: SessionTaskHost;
	private readonly tasks = new Map<string, Task>();
	private readonly slots = new WeakMap<object, TaskSlot>();
	private readonly reservedIds = new Set<string>();
	private readonly batches = new WeakMap<AssistantMessage, Set<string>>();
	private readonly calls = new WeakMap<ToolExecution, { provider: string; model: string; batch?: Set<string> }>();
	private readonly owners = new WeakMap<ToolExecution, Task>();
	private readonly startObservers = new WeakMap<ToolExecution, (taskId: string) => void>();
	private readonly callers = new WeakMap<ToolExecution, ToolExecution>();
	private readonly children = new WeakMap<ToolExecution, Set<Task>>();
	private readonly started = new WeakSet<ToolExecution>();
	private readonly abandoned = new Set<Promise<void>>();
	private readonly summaries = new WeakMap<CompactionEntry, string>();
	private backgroundEvents?: EventBusController;
	private cachedBackgroundActivity?: { leaf: string | null; running: number; pending: boolean };
	private nextProgress?: string;
	private closed = false;
	private cleanupFailed = false;

	constructor(host: SessionTaskHost) {
		this.host = host;
	}

	/** Only a model invocation has a transcript commit point. A direct SDK call must not yield. */
	register(execution: ToolExecution, message: AssistantMessage): void {
		if (execution.parentToolCallId !== undefined) return;
		const { provider, model, content } = message;
		// Count the submitted calls, not just those that pass validation or have distinct IDs.
		let batch = this.batches.get(message);
		if (!batch) {
			let count = 0;
			if (content.some((part) => part.type === "toolCall" && ++count > 1)) {
				batch = new Set();
				this.batches.set(message, batch);
			}
		}
		this.calls.set(execution, { provider, model, batch });
	}

	/** A late summary may still need the nested call recorder after agent_end. */
	get hasWork(): boolean {
		for (const task of this.tasks.values()) if (!task.delivery || task.delivery.state === "pending") return true;
		return false;
	}

	/** Only committed roots have a delivery. A finished task stays pending until its result is acknowledged. */
	get backgroundActivity(): { readonly running: number; readonly pending: boolean } {
		if (this.closed || !this.tasks.size) return NO_BACKGROUND_WORK;
		const leaf = this.host.history.getLeafId();
		if (this.cachedBackgroundActivity?.leaf === leaf) return this.cachedBackgroundActivity;
		let branch: Set<string> | undefined;
		let running = 0;
		let pending = false;
		for (const task of this.tasks.values()) {
			if (task.delivery?.state !== "pending") continue;
			if (task.delivery.source !== leaf) {
				branch ??= this.branch();
				if (!branch.has(task.delivery.source)) continue;
			}
			pending = true;
			if (task.status === "running") running++;
		}
		this.cachedBackgroundActivity = { leaf, running, pending };
		return this.cachedBackgroundActivity;
	}

	/** A task can finish without a new transcript entry, e.g. while its result hook is running. */
	subscribeBackgroundTasks(listener: () => void): () => void {
		this.backgroundEvents ??= createEventBus();
		return this.backgroundEvents.on("change", listener);
	}

	private backgroundChanged(): void {
		this.cachedBackgroundActivity = undefined;
		this.backgroundEvents?.emit("change", undefined);
	}

	branchChanged(): void {
		if (this.tasks.size) this.backgroundChanged();
	}

	/** Only roots with committed receipts appear in the operator's list, including recent results. */
	backgroundTasks(): BackgroundTaskInfo[] {
		if (this.closed || !this.tasks.size) return [];
		const branch = this.branch();
		const rows: BackgroundTaskInfo[] = [];
		for (const task of this.tasks.values()) {
			if (!task.delivery || task.status === "starting" || !this.visible(task, branch)) continue;
			let summary: string | undefined;
			try {
				summary = task.view?.summary?.();
			} catch {
				// A broken tool summary must not disable cancellation of that tool.
			}
			rows.push({
				taskId: task.id,
				receiptId: task.delivery.source,
				toolCallId: task.toolCallId,
				tool: task.tool.name,
				status: task.resultError ? "failed" : task.status,
				deliveryState: task.delivery.state,
				startedAt: task.startedAt,
				endedAt: task.endedAt,
				title: task.view?.title ?? task.tool.label,
				summary,
				...(task.view?.provider ? { provider: task.view.provider } : {}),
				...(task.view?.model ? { model: task.view.model } : {}),
				...(task.view?.thinkingLevel ? { thinkingLevel: task.view.thinkingLevel } : {}),
				inspectable: !!task.view?.inspect,
			});
		}
		rows.sort((a, b) => {
			if (a.endedAt === undefined) return b.endedAt === undefined ? 0 : -1;
			return b.endedAt === undefined ? 1 : b.endedAt - a.endedAt;
		});
		// Pending deliveries stay in the registry, but a large batch must not grow the history in the picker.
		const recent = rows.findIndex((row) => row.endedAt !== undefined);
		if (recent !== -1 && rows.length > recent + RECENT_LIMIT) rows.length = recent + RECENT_LIMIT;
		return rows;
	}

	private selected(row: BackgroundTaskInfo): Task | undefined {
		const task = this.tasks.get(row.taskId);
		if (this.closed || !task || task.delivery?.source !== row.receiptId || !this.visible(task, this.branch())) return;
		return task;
	}

	inspectBackgroundTask(row: BackgroundTaskInfo): TaskInspection | undefined {
		return this.selected(row)?.view?.inspect?.();
	}

	/** Unlike the model's cancel tool, a keypress has no tool result that could acknowledge delivery. */
	cancelBackgroundTask(row: BackgroundTaskInfo): boolean {
		const task = this.selected(row);
		if (task?.status !== "running") return false;
		task.stoppedByUser = true;
		this.stop(task);
		return true;
	}

	/** Freeze the task snapshot per compaction without persisting it or changing the cached prefix each turn. */
	project({ entries, messages }: SessionProjection): AgentMessage[] {
		const checkpoint = entries[0]?.sourceEntry;
		if (checkpoint?.type !== "compaction") return messages;
		let summary = this.summaries.get(checkpoint);
		if (summary === undefined) {
			summary = this.compactionSummary(checkpoint.id);
			this.summaries.set(checkpoint, summary);
		}
		if (!summary) return messages;
		return messages.map((message) =>
			message.role === "compactionSummary" ? { ...message, summary: `${message.summary}\n\n${summary}` } : message,
		);
	}

	private compactionSummary(checkpoint: string): string {
		if (!this.hasWork) return "";
		const branch = this.branch(checkpoint);
		const tasks = [...this.tasks.values()].filter((task) => active(task) && this.visible(task, branch));
		if (!tasks.length) return "";
		const priority = (task: Task) => (!task.parent ? 0 : task.input ? 1 : 2);
		tasks.sort((a, b) => priority(a) - priority(b));
		let summary = "Active tasks at compaction (later notifications supersede this snapshot):";
		for (const task of tasks) {
			const line = describe(snapshot(task, this.host));
			if (summary.length + line.length + 1 > MAX_SUMMARY_CHARS) return `${summary}\n[More tasks omitted.]`;
			summary += `\n${line}`;
		}
		return summary;
	}

	/** The registry binding is captured by the wrapper, not looked up by name after a replacement. */
	bind<Details>(execution: ExtensionToolContext<Details>["execution"], tool: ToolDefinition): ToolTasks<Details> {
		const check = () => {
			if (this.closed || execution.phase !== "running" || this.host.definition(tool.name) !== tool) {
				throw new Error("Task operation outside its active tool binding");
			}
			execution.signal?.throwIfAborted();
		};
		const control = () => {
			check();
			const call = this.calls.get(execution);
			if (!call) throw new Error("Task controls require a direct model call");
			return call;
		};
		return {
			run: (policy, start) => {
				check();
				return this.run(execution, tool, policy, start);
			},
			act: (id, name, input) => {
				control();
				return this.act(execution, tool, this.lookup(id), name, input);
			},
			actIfRunning: (id, input) => {
				control();
				const task = this.tasks.get(id);
				// An idle checkpoint outlives the recent-task cache. Only run() can authorize its reuse.
				if (!task || task.slot?.state === "ready") return;
				if (
					task.tool !== tool ||
					!task.slot ||
					!this.visible(task, this.branch()) ||
					!this.host.declared(tool.name)
				)
					throw new Error(`Unknown ${tool.name} task: ${id}`);
				if (task.slot.state === "blocked")
					throw new Error(`Task ${id} cannot continue: cleanup or delivery unconfirmed`);
				if (task.status !== "running" || task.scope.signal.aborted || !task.onInput)
					throw new Error(`Task ${id} is finishing. Message not sent.`);
				// Bind the live instance before yielding. A failed send must never turn into a restart.
				return this.performAction(execution, task, task.onInput, input);
			},
			list: () => {
				control();
				const branch = this.branch();
				const tasks = [...this.tasks.values()]
					.filter((task) => this.visible(task, branch))
					.map((task) => snapshot(task, this.host));
				return {
					content: [{ type: "text", text: tasks.map(describe).join("\n") || "No tasks." }],
					details: { tasks },
				};
			},
			cancel: (id) => {
				control();
				return this.cancel(execution, this.lookup(id));
			},
			wait: async () => {
				const call = control();
				// The loop commits a parallel batch together. Never delay a sibling's receipt or action.
				if (call.batch) return waitReply("batched", "Wait skipped. Call wait alone to wait.");
				return this.wait(execution);
			},
		};
	}

	private async cancel(execution: ToolExecution, task: Task): Promise<Result> {
		if (task.slot) this.claimBatch(execution, task.id);
		const done = task.done;
		const label = `Task ${task.id}`;
		if (done) {
			this.stop(task);
			// joined can depend on an action being committed in this same parallel batch.
			const outcome = await waitWindow(done, TASK_CANCEL_TIMEOUT_MS, execution.signal);
			if (!outcome) {
				return failure(
					`${label} is still stopping. Cleanup could not be confirmed within ${TASK_CANCEL_TIMEOUT_MS / 1000} seconds.`,
				);
			}
			if (outcome.kind === "failed") {
				// Only the original tool's result hook may expose the failure details.
				return failure(`${label} failed during cancellation. Cleanup could not be confirmed.`);
			}
		}
		const byUser = task.status === "cancelled" && task.stoppedByUser;
		const already = !done || task.status !== "cancelled" || !!byUser;
		const confirmation = cancelConfirmation(task.id, task.status, already, byUser);
		const result: Result = {
			content: [{ type: "text", text: confirmation }],
			details: { ...snapshot(task, this.host), already },
		};
		const delivery = task.delivery;
		if ((!done && !byUser) || task.status !== "cancelled" || !delivery || delivery.state !== "pending") return result;
		// Only a committed confirmation replaces the automatic notice. A lost reply leaves it due.
		return this.commits.stage(execution, {
			kind: "action",
			result,
			accept: (message) => {
				if (message.isError || delivery.state !== "pending") return;
				if (byUser && !message.content.some((part) => part.type === "text" && part.text === confirmation)) return;
				delivery.state = "delivered";
				delivery.withdrawCancellation?.();
				this.backgroundChanged();
			},
			abandon: () => {},
		});
	}

	private async wait(execution: ToolExecution): Promise<Result> {
		if (this.host.hasSteering()) return waitReply("interrupted", "Wait interrupted by a message.");
		const branch = this.branch();
		let pending = false;
		for (const task of this.tasks.values()) {
			if (!this.visible(task, branch)) continue;
			if (task.input) {
				const owner = task.parent?.parent ? `; root=${root(task).id}` : "";
				return waitReply("input", `Task ${describe(snapshot(task, this.host))}${owner}`);
			}
			// Include a finished root whose result hook hasn't put its notification on the queue yet.
			if (task.delivery?.state === "pending") pending = true;
		}
		if (!pending) return waitReply("idle", "No background tasks to wait for.");
		const reason = await this.host.queue.wait(TASK_WAIT_TIMEOUT_MS, execution.signal);
		if (reason === "interrupted") return waitReply(reason, "Wait interrupted by a message.");
		if (reason === "notification") return waitReply(reason, NOTIFICATION_AVAILABLE);
		return this.reportProgress(execution);
	}

	private async reportProgress(execution: ToolExecution): Promise<Result> {
		const branch = this.branch();
		const pending = [...this.tasks.values()].filter(
			(task) => task.delivery?.state === "pending" && this.visible(task, branch),
		);
		// If two streams fill the shared budget, give the deferred one first choice next time.
		const first = pending.findIndex((task) => task.id === this.nextProgress);
		if (first > 0) pending.push(...pending.splice(0, first));
		const running = pending.filter((task) => task.status === "running");
		const finishing = pending.length - running.length;
		const batch = new ProgressBatch();
		const sections: WaitSection[] = [];
		batch.content.push({ type: "text", text: waitHeading(TASK_WAIT_TIMEOUT_MS, running.length, finishing) });
		const result = {
			content: batch.content,
			details: {
				kind: "task-progress",
				reason: "timeout",
				waitMs: TASK_WAIT_TIMEOUT_MS,
				running: running.length,
				finishing,
				sections,
			},
		};
		// Reserve before starting any asynchronous formatting. Work can finish meanwhile but cannot
		// render its tail until the one wait reply has either committed or been abandoned.
		const reserved = new Set(running.filter((task) => task.progress && !task.action && !task.scope.signal.aborted));
		const barrier = Promise.withResolvers<void>();
		for (const task of reserved) task.action = barrier.promise;
		const release = () => {
			for (const task of reserved) task.action = undefined;
			barrier.resolve();
		};
		try {
			const statuses = pending.map((task) => {
				const info = snapshot(task, this.host);
				const heading = `Task ${describe(info)}${active(task) ? "" : "; notification pending"}`;
				return { info, heading };
			});
			const items = await Promise.all(
				pending.map((task) => (reserved.has(task) ? sample(task, execution.signal) : undefined)),
			);
			execution.signal?.throwIfAborted();
			for (const [i, { info, heading }] of statuses.entries()) {
				const { taskId, tool, status, elapsedMs, needsInput } = info;
				const index = batch.content.length;
				const progress = batch.add(taskId, heading, items[i]);
				sections.push({ index, heading, tool, taskId, status, elapsedMs, needsInput, progress });
			}
			if (!reserved.size || this.closed) {
				release();
				return result;
			}
			return this.commits.stage(execution, {
				kind: "action",
				result,
				accept: (message) => {
					try {
						if (message.isError || message.toolName !== execution.toolName) return;
						batch.accept(message);
						this.nextProgress = batch.firstDeferred;
					} finally {
						release();
					}
				},
				abandon: release,
			});
		} catch (error) {
			release();
			throw error;
		}
	}

	/** An ordinary tool between two managed calls does not break the enclosing lifetime. */
	link(parent: ToolExecution, child: ToolExecution): void {
		this.callers.set(child, parent);
		const owner = this.owners.get(parent);
		if (owner) this.owners.set(child, owner);
	}

	/** Track only managed work. Ordinary nested calls retain the caller's exact signal. */
	private attach(execution: ToolExecution, task: Task): void {
		const scopes: Set<Task>[] = [];
		let caller = this.callers.get(execution);
		while (caller && !this.started.has(caller)) {
			if (caller.phase !== "running") throw new Error("The calling tool has already returned");
			let scope = this.children.get(caller);
			if (!scope) {
				scope = new Set();
				this.children.set(caller, scope);
			}
			scopes.push(scope);
			caller = this.callers.get(caller);
		}
		for (const scope of scopes) {
			scope.add(task);
			void task.joined.then(() => scope.delete(task));
		}
	}

	closeChildren(execution: ToolExecution): Promise<void> | undefined {
		const tasks = this.children.get(execution);
		if (!tasks?.size) return;
		this.children.delete(execution);
		return this.stopAndJoin(tasks);
	}

	// A sequential batch can already see a sibling's new receipt. Don't let a control intended
	// for the previous run hit the new one, or let two quick foreground runs share one batch.
	private claimBatch(execution: ToolExecution, id: string): void {
		const batch = this.calls.get(execution)?.batch;
		if (batch?.has(id)) throw new Error(`Only one operation on ${id} is allowed per batch`);
		batch?.add(id);
	}

	private previousSlot(execution: ToolExecution, tool: ToolDefinition, key: object): TaskSlot | undefined {
		if (!this.calls.has(execution)) throw new Error("Keyed tasks require a direct model call");
		const slot = this.slots.get(key);
		if (!slot) return;
		if (slot.tool !== tool) throw new Error("Task key belongs to a different tool binding");
		if (slot.lastSuccess && !this.branch().has(slot.lastSuccess))
			throw new Error("Task is outside the active branch");
		if (slot.state === "busy") throw new Error(`Task ${slot.id} is still running or awaiting delivery`);
		if (slot.state === "blocked") throw new Error(`Task ${slot.id} cannot continue: cleanup or delivery unconfirmed`);
		if (!slot.lastSuccess) throw new Error(`Task ${slot.id} has no committed success to continue`);
		return slot;
	}

	private newId(): string {
		let id: string;
		do {
			id = `task_${randomBytes(8).toString("hex")}`;
		} while (this.tasks.has(id) || this.reservedIds.has(id));
		return id;
	}

	private async run<T, Details>(
		execution: ExtensionToolContext<Details>["execution"],
		tool: ToolDefinition,
		{ yieldMs, key }: TaskPolicy,
		start: TaskStarter<T, Details>,
	): Promise<Result> {
		if (this.started.has(execution)) throw new Error("A tool call can start only one task");
		if (yieldMs !== undefined && (!Number.isInteger(yieldMs) || yieldMs < 0 || yieldMs > MAX_TIMER_MS)) {
			throw new Error("Invalid task wait duration");
		}
		const nested = execution.parentToolCallId !== undefined;
		const parent = this.owners.get(execution);
		const canYield = this.calls.has(execution) && yieldMs !== undefined;
		// An intermediate ordinary tool can supply its own invocation signal. It still cannot
		// detach managed descendants from the surrounding work's close/cancel boundary.
		const owner = parent?.scope.signal;
		const signal =
			owner && execution.signal && owner !== execution.signal
				? AbortSignal.any([owner, execution.signal])
				: (owner ?? execution.signal);
		signal?.throwIfAborted();
		if (canYield && tool.executionMode === "sequential")
			throw new Error("An exclusive tool must wait for completion");
		const previous = key === undefined ? undefined : this.previousSlot(execution, tool, key);
		this.admit(nested);
		const id = previous?.id ?? this.newId();
		let slot: TaskSlot | undefined;
		if (key !== undefined) {
			this.claimBatch(execution, id);
			slot = { id, tool, lastSuccess: previous?.lastSuccess, state: "busy" };
			this.slots.set(key, slot);
			if (previous) {
				// A fresh insertion belongs at the end of the eviction order, not at the old ID's position.
				this.tasks.delete(id);
				this.backgroundChanged();
				if (this.nextProgress === id) this.nextProgress = undefined;
			} else this.reservedIds.add(id);
		}
		this.started.add(execution);
		const joined = Promise.withResolvers<void>();
		const controller = new AbortController();
		const task: Task = {
			id,
			toolCallId: execution.toolCallId,
			slot,
			nested,
			tool,
			parent,
			status: "starting",
			startedAt: performance.now(),
			canYield,
			controller,
			scope: new TaskChildren(controller.signal),
			joined: joined.promise,
		};
		if (nested) this.attach(execution, task);
		this.tasks.set(task.id, task);
		this.owners.set(execution, task);
		const abort = () => this.stop(task);
		signal?.addEventListener("abort", abort, { once: true });
		const work = this.workContext(task, execution);
		const handle = startTask(work, start, task.scope);
		const done = handle.done.then((outcome): TaskOutcome<T> => {
			// A parent may have dropped its child's promise or handled its error as an ordinary tool result.
			if (task.failedChild && outcome.kind !== "failed") {
				outcome = {
					kind: "failed",
					error: new Error(`Child task ${task.failedChild} failed during cancellation.`),
				};
			}
			if (outcome.kind === "failed" && controller.signal.aborted) {
				this.cleanupFailed = true;
				if (parent?.controller.signal.aborted) parent.failedChild ??= task.id;
			}
			task.done = undefined;
			task.status = outcome.kind;
			task.endedAt = performance.now();
			task.actions = undefined;
			task.onInput = undefined;
			task.progress = undefined;
			this.clearInput(task);
			if (task.delivery) this.backgroundChanged();
			return outcome;
		});
		task.done = done;
		let started = false;
		let detached = false;
		try {
			const instance = await handle.started;
			started = true;
			if (task.status === "starting") {
				task.status = "running";
				task.actions = instance.actions;
				task.onInput = instance.onInput;
				task.progress = instance.progress?.bind(instance);
				this.announceInput(task);
			}
			this.startObservers.get(execution)?.(task.id);
			const early = canYield && yieldMs > 0 ? await waitWindow(done, yieldMs) : undefined;
			if (!early && canYield && task.status === "running") {
				const progress = task.progress ? await sample(task, signal) : undefined;
				// Formatting can involve file I/O. If the task ended in the meantime, nobody has
				// accepted this snapshot and the foreground result still owns all of its output.
				if (!work.signal.aborted && !task.scope.drained) {
					task.view = instance.view;
					const accepted = Promise.withResolvers<TaskDelivery | undefined>();
					const receipt = this.receipt(execution, task, progress, accepted.resolve);
					detached = true;
					void this.finish(task, execution, done, instance, accepted.promise).then(
						joined.resolve,
						(error: unknown) => {
							if (slot) slot.state = "blocked";
							joined.resolve();
							console.error(`Could not deliver ${task.id}:`, error);
						},
					);
					return receipt;
				}
			}
			const { result: output, accept } = await render(early ?? (await done), instance);
			if ((!accept && !slot) || nested) return output;
			if (!this.calls.has(execution)) {
				// A direct SDK call has no later transcript commit point.
				accept?.();
				return output;
			}
			return this.commits.stage(execution, {
				kind: "result",
				result: output,
				heading: slot && `Task ${id} (${tool.name}):`,
				accept: (message, entryId) => {
					commitResult(task, message.isError || output.isError ? undefined : entryId, accept);
				},
				abandon: () => {
					if (slot) slot.state = "blocked";
				},
			});
		} catch (error) {
			if (slot) slot.state = "blocked";
			this.stop(task);
			throw error;
		} finally {
			signal?.removeEventListener("abort", abort);
			if (!detached) {
				await done;
				if (this.tasks.get(id) === task) this.tasks.delete(id);
				// A rejected starter never published a run. Restore the prior admission only after cleanup.
				if (!started && key !== undefined && !task.failedChild) {
					if (previous) this.slots.set(key, previous);
					else {
						this.slots.delete(key);
						this.reservedIds.delete(id);
					}
				}
				joined.resolve();
			}
		}
	}

	private workContext<Details>(task: Task, execution: ExtensionToolContext<Details>["execution"]): TaskWork<Details> {
		return {
			taskId: task.id,
			signal: task.controller.signal,
			update: execution.update,
			executeTool: async (name, args, { signal, onUpdate, onTaskStarted } = {}) => {
				const owner = root(task);
				if (owner.delivery && !this.visible(owner, this.branch()))
					throw new Error("Task is outside the active branch");
				return task.scope.execute(signal, (childSignal) =>
					this.host.execute(execution, name, args, {
						signal: childSignal,
						onUpdate,
						onExecution: onTaskStarted && ((child) => this.startObservers.set(child, onTaskStarted)),
					}),
				);
			},
			requestInput: (message, action) => this.requestInput(task, execution.toolCallId, message, action),
		};
	}

	private admit(nested: boolean): void {
		let roots = 0;
		let children = 0;
		const recent: Task[] = [];
		for (const task of this.tasks.values()) {
			// An acknowledged cancellation can still have a result hook that shutdown must join.
			if (task.delivery && task.delivery.state !== "pending" && task.slot?.state !== "busy") recent.push(task);
			else if (active(task)) {
				if (task.nested) children++;
				else roots++;
			}
		}
		if (recent.length > RECENT_LIMIT) {
			recent.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
			for (let i = 0; i < recent.length - RECENT_LIMIT; i++) {
				recent[i].view = undefined;
				this.tasks.delete(recent[i].id);
			}
			this.backgroundChanged();
		}
		if (nested ? children >= MAX_NESTED : roots >= MAX_RUNNING) throw new Error("Task capacity reached");
	}

	private receipt(
		execution: ToolExecution,
		task: Task,
		progress: TaskProgress | undefined,
		resolve: (delivery?: TaskDelivery) => void,
	): Result {
		const batch = new ProgressBatch();
		const details: TaskReceipt = {
			kind: "task-receipt",
			taskId: task.id,
			tool: task.tool.name,
			status: "running",
			elapsedMs: performance.now() - task.startedAt,
		};
		details.progress = batch.add(task.id, receiptHeading(details), progress);
		const abandon = () => {
			this.stop(task);
			if (task.slot) task.slot.state = "blocked";
			if (this.tasks.get(task.id) === task) this.tasks.delete(task.id);
			this.abandoned.add(task.joined);
			resolve();
		};
		return this.commits.stage(execution, {
			kind: "receipt",
			result: { content: batch.content, details },
			accept: (message, source) => {
				// A message_end replacement that erased the receipt cannot authorize later output.
				if (
					message.isError ||
					message.toolName !== task.tool.name ||
					!message.content.some((part) => part.type === "text" && part.text.includes(task.id))
				) {
					abandon();
					return;
				}
				batch.accept(message);
				task.delivery = { source, state: "pending" };
				resolve(task.delivery);
				this.backgroundChanged();
				for (const current of this.tasks.values()) if (root(current) === task) this.announceInput(current);
			},
			abandon,
		});
	}

	/** Neither completion nor receipt acceptance alone is sufficient to offer the result. */
	private async finish<T>(
		task: Task,
		execution: ToolExecution,
		done: Promise<TaskOutcome<T>>,
		instance: StartedTask<T>,
		receipt: Promise<TaskDelivery | undefined>,
	): Promise<void> {
		const source = this.calls.get(execution);
		const outcome = await done;
		const delivery = await receipt;
		if (!delivery || this.closed) return;
		// A progress snapshot or action may still be awaiting its message_end hook.
		if (task.action) await task.action;
		if (this.closed) return;
		let output: Result & { nestedCalls?: NestedToolCalls };
		let accept: TaskReply["accept"];
		let success = false;
		try {
			const reply = await render(outcome, instance);
			output = await this.host.finalize(execution, reply.result);
			// A hook can reject a successful result but cannot manufacture a successful checkpoint.
			success = !reply.result.isError && !output.isError;
			accept = reply.accept;
		} catch {
			// Do not leak unprocessed content or the implementation's exception.
			output = failure("Task result processing failed.");
		}
		if (this.closed) return;
		const { content, isError, usage, nestedCalls } = output;
		if (outcome.kind === "completed" && isError) {
			task.resultError = true;
			this.backgroundChanged();
		}
		const delivered = (entryId?: string) => {
			const changed = delivery.state !== "delivered";
			delivery.state = "delivered";
			delivery.withdrawCancellation = undefined;
			commitResult(task, success ? entryId : undefined, accept);
			if (usage && source) this.host.usage(usage, task.id, source.provider, source.model);
			if (changed) this.backgroundChanged();
		};
		// The cancel result may have committed while an action or the original result hook was pending.
		if (delivery.state === "delivered") {
			delivered();
			return;
		}
		const byUser = outcome.kind === "cancelled" && task.stoppedByUser;
		const heading = resultHeading(task.id, task.tool.name, task.status, isError, byUser);
		const body =
			byUser && content.length === 1 && content[0].type === "text" && content[0].text === CANCELLED_TEXT
				? []
				: content;
		const message: CustomMessage = {
			role: "custom",
			customType: "task-result",
			display: true,
			timestamp: Date.now(),
			content: [{ type: "text", text: heading }, ...body],
			details: {
				...snapshot(task, this.host),
				receiptId: delivery.source,
				toolCallId: execution.toolCallId,
				isError,
				result: output.details,
				...(nestedCalls ? { nestedCalls } : {}),
			},
		};
		if (outcome.kind === "cancelled") {
			delivery.withdrawCancellation = () => {
				if (this.host.queue.withdraw(message)) delivered();
			};
		}
		this.commits.track(message, delivered, () => {
			const changed = delivery.state !== "unconfirmed";
			delivery.state = "unconfirmed";
			if (task.slot) task.slot.state = "blocked";
			delivery.withdrawCancellation = undefined;
			if (changed) this.backgroundChanged();
		});
		this.host.queue.enqueue(message, delivery.source);
		this.host.wake();
	}

	private async act(
		execution: ToolExecution,
		tool: ToolDefinition,
		task: Task,
		name: string,
		input: unknown,
	): Promise<Result> {
		if (
			task.status !== "running" ||
			task.scope.signal.aborted ||
			!task.actions ||
			!Object.hasOwn(task.actions, name) ||
			controlFor(task, name, this.host) !== tool
		) {
			const label = tool.name === task.tool.name ? `${tool.name}.${name}` : tool.name;
			throw new Error(`No active ${label} for ${task.id}`);
		}
		return this.performAction(execution, task, task.actions[name], input);
	}

	private async performAction(
		execution: ToolExecution,
		task: Task,
		handler: TaskAction,
		input: unknown,
	): Promise<Result> {
		if (task.action) throw new Error(`An action on ${task.id} is awaiting confirmation`);
		if (task.slot) this.claimBatch(execution, task.id);
		const action = Promise.withResolvers<void>();
		task.action = action.promise;
		const release = () => {
			task.action = undefined;
			action.resolve();
		};
		try {
			const { result, accept } = await handler(input, execution.signal);
			execution.signal?.throwIfAborted();
			if (!accept) {
				release();
				return result;
			}
			return this.commits.stage(execution, {
				kind: "action",
				result,
				accept: (message) => {
					try {
						if (!message.isError) accept();
					} finally {
						release();
					}
				},
				abandon: release,
			});
		} catch (error) {
			release();
			throw error;
		}
	}

	private requestInput(task: Task, toolCallId: string, message: string, action?: string): () => void {
		const owner = root(task);
		if (!owner.canYield) throw new Error("Input requires a root task that can yield");
		if (action !== undefined && !controlFor(task, action, this.host)) {
			throw new Error(`Input requires ${task.tool.taskControls?.[action]?.name ?? task.tool.name} to be available`);
		}
		if (task.input || task.scope.signal.aborted || !active(task)) throw new Error("Cannot request input now");
		const input: CustomMessage = {
			role: "custom",
			customType: "task-input",
			display: true,
			timestamp: Date.now(),
			content: inputPrefix(task.id, task.tool.name, owner.id) + message,
			details: { taskId: task.id, tool: task.tool.name, rootTaskId: owner.id, toolCallId },
		};
		task.input = input;
		this.announceInput(task);
		return () => {
			if (task.input === input) this.clearInput(task);
		};
	}

	private announceInput(task: Task): void {
		const delivery = root(task).delivery;
		if (!delivery || !task.input || task.status !== "running" || this.closed) return;
		this.host.queue.enqueue(task.input, delivery.source);
		this.host.wake();
	}

	private clearInput(task: Task): void {
		if (task.input) this.host.queue.withdraw(task.input);
		task.input = undefined;
	}

	private branch(fromId?: string): Set<string> {
		return new Set(this.host.history.getBranch(fromId).map((entry) => entry.id));
	}

	private visible(task: Task, branch: Set<string>): boolean {
		const delivery = root(task).delivery;
		return !!delivery && branch.has(delivery.source) && task.status !== "starting";
	}

	private lookup(id: string): Task {
		const task = this.tasks.get(id);
		if (!task || !this.visible(task, this.branch())) throw new Error(`Unknown task: ${id}`);
		return task;
	}

	private stop(task: Task): void {
		if (!active(task) || task.status === "stopping") return;
		task.status = "stopping";
		this.clearInput(task);
		if (task.delivery) this.backgroundChanged();
		task.controller.abort();
	}

	/** Release uncommitted actions and join only work whose receipt was lost. */
	async endTurn(): Promise<void> {
		this.commits.abandon();
		if (this.abandoned.size) {
			await Promise.all(this.abandoned);
			this.abandoned.clear();
		}
	}

	/** Drain before invalidating a tool binding. A reload still owes any committed results. */
	async drain(): Promise<void> {
		await this.stopAndJoin(this.tasks.values());
		for (const task of this.tasks.values()) task.view = undefined;
		this.backgroundChanged();
	}

	private async stopAndJoin(tasks: Iterable<Task>): Promise<void> {
		const jobs = [...tasks];
		for (const task of jobs) this.stop(task);
		await Promise.all(jobs.map((task) => task.joined));
	}

	/** Join all work, including already abandoned tasks, and report whether cancellation was clean. */
	async close(): Promise<boolean> {
		this.closed = true;
		this.backgroundEvents?.clear();
		this.host.queue.interruptWait();
		await Promise.all([this.endTurn(), this.drain()]);
		this.tasks.clear();
		this.reservedIds.clear();
		return !this.cleanupFailed;
	}
}

/** A queued result can outlive joined; conversely a cancellation can commit before its result hook finishes. */
function commitResult(task: Task, successEntryId: string | undefined, accept?: () => void): void {
	const { slot } = task;
	if (successEntryId && task.status === "completed") {
		try {
			accept?.();
		} catch (error) {
			if (slot) slot.state = "blocked";
			throw error;
		}
		if (slot) slot.lastSuccess = successEntryId;
	}
	if (!slot) return;
	if (task.status === "failed") {
		slot.state = "blocked";
		return;
	}
	void task.joined.then(() => {
		slot.state = "ready";
	});
}

function root(task: Task): Task {
	while (task.parent) task = task.parent;
	return task;
}

function active(task: Task): boolean {
	return task.status === "starting" || task.status === "running" || task.status === "stopping";
}

/** A name or namespace alone must never let a replacement inherit a running task's controls. */
function controlFor(task: Task, name: string, host: SessionTaskHost): ToolDefinition | undefined {
	if (host.definition(task.tool.name) !== task.tool) return;
	const controls = task.tool.taskControls;
	const tool = controls && Object.hasOwn(controls, name) ? controls[name] : task.tool;
	if (host.definition(tool.name) === tool && host.declared(tool.name)) return tool;
}

function snapshot(task: Task, host: SessionTaskHost) {
	const actions: string[] = [];
	if (task.status === "running" && task.actions) {
		for (const name of Object.keys(task.actions)) {
			const tool = controlFor(task, name, host);
			if (tool) actions.push(tool === task.tool ? `${tool.name}.${name}` : tool.name);
		}
	}
	return {
		taskId: task.id,
		tool: task.tool.name,
		status: task.status,
		...(task.status === "cancelled" && task.stoppedByUser ? { cancelledByUser: true } : {}),
		parentTaskId: task.parent?.id,
		elapsedMs: Math.round((task.endedAt ?? performance.now()) - task.startedAt),
		unconfirmed: task.delivery?.state === "unconfirmed",
		needsInput: !!task.input,
		actions,
	};
}

function describe(info: ReturnType<typeof snapshot>): string {
	const parent = info.parentTaskId ? `; parent=${info.parentTaskId}, result goes to caller` : "";
	const actions = info.actions.length ? `; ${info.actions.join(", ")}` : "";
	const delivery = info.unconfirmed ? "; delivery unconfirmed, check session history" : "";
	return `${info.taskId} (${info.tool}) ${info.status}${info.needsInput ? ", needs input" : ""}${parent}${actions}${delivery}; elapsed ${formatToolDuration(info.elapsedMs)}`;
}

function waitReply(reason: "batched" | "idle" | "input" | "notification" | "interrupted", text: string): Result {
	return { content: [{ type: "text", text }], details: { reason } };
}

function failure(text: string): Result {
	return { content: [{ type: "text", text }], details: {}, isError: true };
}

/** Stopping a wait must not stop the work. A broken progress formatter only costs this snapshot. */
async function sample(task: Task, signal?: AbortSignal): Promise<TaskProgress | undefined> {
	const scope = signal ? AbortSignal.any([task.scope.signal, signal]) : task.scope.signal;
	if (scope.aborted || !task.progress) return;
	try {
		return await raceWithAbortSignal(Promise.resolve(task.progress(scope)), scope);
	} catch {
		return undefined;
	}
}

async function render<T>(outcome: TaskOutcome<T>, instance: StartedTask<T>): Promise<TaskReply> {
	switch (outcome.kind) {
		case "completed": {
			const output = await instance.finish(outcome.value);
			if (!output.onCommit) return { result: output };
			const { onCommit, ...result } = output;
			return { result, accept: result.isError ? undefined : onCommit };
		}
		case "failed":
			return { result: failure(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)) };
		case "cancelled":
			return { result: failure(CANCELLED_TEXT) };
	}
}

async function waitWindow<T>(
	done: Promise<TaskOutcome<T>>,
	ms: number,
	signal?: AbortSignal,
): Promise<TaskOutcome<T> | undefined> {
	const timeout = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => timeout.resolve(undefined), ms);
	try {
		return await raceWithAbortSignal(Promise.race([done, timeout.promise]), signal);
	} finally {
		clearTimeout(timer);
	}
}
