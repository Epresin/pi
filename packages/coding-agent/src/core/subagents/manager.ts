// One committed conversation per stable task ID. Each invocation owns a fresh child session.
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, contentText } from "@earendil-works/pi-ai";
import type { AgentSession } from "../agent-session.ts";
import { emitSessionShutdownEvent } from "../extensions/runner.ts";
import type { AppendUsageHandler, ExtensionToolContext } from "../extensions/types.ts";
import type { FileEntry, SessionEntry, SessionManager } from "../session-manager.ts";
import type { StartedTask, TaskInspection, TaskView, TaskWork } from "../tasks/runtime.ts";
import { type Child, openChild } from "./child.ts";
import { createChild } from "./models.ts";

type Outcome = { kind: "answer"; text: string; history: FileEntry[] } | { kind: "error"; message: string };

/** Bind delegated work and its successful checkpoints to one parent and one tool registration. */
export class Subagents {
	readonly parent: AgentSession;
	private readonly appendUsage: AppendUsageHandler;
	private readonly saved = new Map<string, Child>();

	constructor(parent: AgentSession, appendUsage: AppendUsageHandler) {
		this.parent = parent;
		this.appendUsage = appendUsage;
	}

	/** A live run takes the prompt even before its first checkpoint. Only an idle ID may resume. */
	run(
		ctx: Pick<ExtensionToolContext, "tasks" | "cwd" | "sessionManager">,
		{ prompt, model, task_id: taskId }: { prompt: string; model?: string; task_id?: string },
	): Promise<AgentToolResult<unknown>> {
		if (ctx.sessionManager !== this.parent.sessionManager) throw new Error("Subagent belongs to a different session");
		if (!prompt.trim()) throw new Error("A non-empty subagent prompt is required");
		const tasks = ctx.tasks;
		let child: Child;
		if (taskId === undefined) {
			child = createChild(this.parent, model);
		} else {
			if (model !== undefined) throw new Error("Omit model with task_id. An existing subagent keeps its model.");
			const pending = tasks.actIfRunning(taskId, prompt);
			if (pending) return pending;
			const saved = this.saved.get(taskId);
			if (!saved) throw new Error(`No saved subagent for ${taskId}`);
			child = saved;
		}
		return tasks.run({ key: child, yieldMs: 0 }, (work) => this.start(child, ctx.cwd, prompt, work));
	}

	private async start(
		child: Child,
		cwd: string,
		prompt: string,
		{ signal, taskId }: TaskWork,
	): Promise<StartedTask<Outcome>> {
		const session = await openChild(this.parent, child, cwd, signal);
		const ready = Promise.withResolvers<void>();
		const view = new SubagentView(session, child, prompt);
		let closing: Promise<void> | undefined;
		const stop = () => {
			closing ??= session.beginShutdown();
			return closing;
		};
		// Abort must interrupt a blocked prompt. The same shutdown promise is always joined below.
		const abort = () => void stop().catch(() => {});
		signal.addEventListener("abort", abort, { once: true });
		const done = this.prompt(session, prompt, signal, ready.resolve)
			.finally(() => {
				signal.removeEventListener("abort", abort);
				return stop();
			})
			.finally(() => emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" }))
			.finally(() => {
				view.settle();
				session.dispose();
				recordUsage(session.sessionManager, child, taskId, this.appendUsage);
			})
			.then((response) => {
				signal.throwIfAborted();
				return result(response, session.sessionManager);
			});
		void done.catch(ready.reject);
		await ready.promise;
		return {
			done,
			view,
			progress: () => view.progress(),
			onInput(input) {
				if (typeof input !== "string" || !input.trim()) throw new Error("A non-empty message is required");
				session.steerFromParent(input);
				return { result: text(`Message queued for ${taskId}.`) };
			},
			finish: (outcome) => this.finish(child, taskId, outcome),
		};
	}

	private async prompt(
		session: AgentSession,
		prompt: string,
		signal: AbortSignal,
		ready: () => void,
	): Promise<AssistantMessage | undefined> {
		signal.throwIfAborted();
		await session.bindExtensions({ onError: (error) => this.parent.extensionRunner.emitError(error) });
		signal.throwIfAborted();
		let started = false;
		let response: AssistantMessage | undefined;
		// Only events from this run count. The restored history can end with a valid-looking answer.
		session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant") response = event.message;
			if (event.type === "agent_settled" && event.aborted) response = undefined;
		});
		try {
			await session.prompt(prompt, {
				source: "extension",
				expandPromptTemplates: false,
				preflightResult(disposition) {
					if (disposition !== "started") return;
					started = true;
					ready();
				},
			});
		} catch (error) {
			signal.throwIfAborted();
			if (!started) throw error;
			// A failed model turn is recoverable; only unconfirmed cleanup should block this ID.
			return undefined;
		}
		if (!started) throw new Error("Subagent prompt was not started");
		return response;
	}

	private finish(child: Child, taskId: string, outcome: Outcome) {
		if (outcome.kind === "error") return { ...text(outcome.message), isError: true };
		return {
			...text(outcome.text),
			onCommit: () => {
				child.history = outcome.history;
				this.saved.set(taskId, child);
			},
		};
	}
}

/** The operator can inspect this run even when its transcript must not become a continuation checkpoint. */
class SubagentView implements TaskView {
	readonly title: string;
	readonly provider: string;
	readonly model: string;
	readonly thinkingLevel: string;
	private readonly modelLabel: string;
	private readonly runStartIndex: number;
	private live?: AgentSession;
	private entries: SessionEntry[] = [];
	private readonly current: string[] = [];
	private calls = 0;

	constructor(session: AgentSession, child: Child, prompt: string) {
		this.title = prompt;
		this.provider = child.provider;
		this.model = child.model;
		this.thinkingLevel = child.thinkingLevel;
		this.modelLabel = `${child.model} · ${child.thinkingLevel}`;
		this.runStartIndex = child.history ? child.history.length - 1 : 0;
		this.live = session;
		session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.parentToolCallId === undefined) {
				this.calls++;
				if (session.getToolDefinition(event.toolName)) this.current.push(event.toolName);
			}
			if (event.type === "tool_execution_end" && event.parentToolCallId === undefined) {
				const index = this.current.indexOf(event.toolName);
				if (index !== -1) this.current.splice(index, 1);
			}
		});
	}

	/** Model progress never contains the transcript, arguments or nested IDs. */
	progress() {
		const { calls, current } = this;
		return {
			content: text(`Tool calls: ${calls}${current.length ? `; current: ${current.join(", ")}` : ""}`).content,
			details: { calls, current: current.slice() },
		};
	}

	summary(): string {
		return `${this.modelLabel} · ${this.calls} ${this.calls === 1 ? "tool" : "tools"}`;
	}

	inspect(): TaskInspection {
		if (!this.live) return { kind: "session", entries: this.entries, runStartIndex: this.runStartIndex };
		const view = this;
		return {
			kind: "session",
			get entries() {
				return view.transcript();
			},
			runStartIndex: this.runStartIndex,
			streamingMessage: this.live.state.streamingMessage,
			subscribe: (listener) => this.live?.subscribe(listener) ?? (() => {}),
		};
	}

	/** Most events append one entry. Walk the branch only on attachment or after a group of commits. */
	private transcript(): readonly SessionEntry[] {
		const history = this.live?.sessionManager;
		if (!history) return this.entries;
		const leaf = history.getLeafEntry();
		const last = this.entries.at(-1)?.id;
		if (leaf && leaf.id !== last) {
			if (leaf.parentId === last) this.entries.push(leaf);
			else this.entries = history.getBranch();
		}
		return this.entries;
	}

	settle(): void {
		this.transcript();
		this.live = undefined;
	}
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}

function result(response: AssistantMessage | undefined, history: SessionManager): Outcome {
	if (response?.stopReason === "length") return { kind: "error", message: "Subagent reached its output limit." };
	if (!response || response.stopReason !== "stop" || response.content.some((part) => part.type === "toolCall")) {
		return { kind: "error", message: "Subagent did not finish normally." };
	}
	const answer = contentText(response.content, "").trim();
	if (!answer) return { kind: "error", message: "Subagent returned no text." };
	return { kind: "answer", text: answer, history: [history.getHeader()!, ...history.getBranch()] };
}

/** Count only newly appended entries, including work from failed or cancelled runs. */
function recordUsage(history: SessionManager, child: Child, taskId: string, append: AppendUsageHandler): void {
	let { provider, model } = child;
	const entries = history.getEntries();
	const offset = child.history ? child.history.length - 1 : 0;
	for (let index = offset; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "usage") {
			append({ kind: "subagent", note: taskId, provider: entry.provider, model: entry.model, usage: entry.usage });
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			provider = entry.message.provider;
			model = entry.message.responseModel ?? entry.message.model;
			append({ kind: "subagent", note: taskId, provider, model, usage: entry.message.usage });
		} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
			append({ kind: "subagent", note: taskId, provider, model, usage: entry.message.usage });
		} else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
			append({ kind: "subagent", note: taskId, provider, model, usage: entry.usage });
		}
	}
}
