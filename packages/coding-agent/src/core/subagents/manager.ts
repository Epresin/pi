// A name owns a conversation. Only an active run owns a child runtime, signal and completion.
import type { AgentToolResult, AgentToolUpdateCallback, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, contentText, type Model, type Usage } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import type { AgentSession, AgentSessionEvent } from "../agent-session.ts";
import { reportBackgroundText } from "../background-progress.ts";
import { emitSessionShutdownEvent } from "../extensions/runner.ts";
import type { SessionPreviewOptions } from "../extensions/types.ts";
import { type SessionManager, sessionEntryToContextMessages } from "../session-manager.ts";
import { formatToolDuration } from "../tools/render-utils.ts";
import { sliceHead } from "../tools/truncate.ts";
import type { SubagentHost } from "./binding.ts";
import { openChild } from "./child.ts";
import {
	AGENT_NAME,
	type AgentRecord,
	checkpoint,
	loadRecords,
	openHistory,
	readHistory,
	type SubagentInfo,
} from "./history.ts";
import { resolveSubagentModel } from "./model-resolver.ts";
import {
	getSubagentConfigPath,
	loadSubagentTiersConfig,
	type SubagentTierKey,
	saveSubagentTiersConfig,
} from "./model-tiers.ts";

export type { SubagentInfo } from "./history.ts";

type Run = {
	record: AgentRecord;
	controller: AbortController;
	finished: Promise<void>;
	session?: AgentSession;
	pending: string[];
	response?: AssistantMessage;
	progress?: AgentToolUpdateCallback;
	parentSignal?: AbortSignal;
	tools: Map<string, string>;
};

export interface AgentCall {
	id: string;
	mode: "direct" | "nested";
	signal?: AbortSignal;
}

function reply(text: string, details: unknown = {}, isError = false): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details, ...(isError && { isError }) };
}

function row(info: SubagentInfo): string {
	const elapsed = (info.status === "running" ? Date.now() : info.updatedAt) - info.startedAt;
	return [
		info.name,
		info.status,
		info.modelId,
		info.reasoningEffort,
		formatToolDuration(Math.max(0, elapsed)),
		`${info.toolUses} tools`,
		info.currentTool,
	]
		.filter(Boolean)
		.join("  ");
}

export class SubagentManager {
	private readonly host: SubagentHost;
	private readonly tiersPath: string;
	private records: Map<string, AgentRecord>;
	private readonly runs = new Map<string, Run>();
	private readonly listeners = new Set<() => void>();
	private closed = false;

	constructor(host: SubagentHost) {
		this.host = host;
		this.tiersPath = getSubagentConfigPath(
			host.agentDir ?? host.session.resourceLoader.getChildOptions?.().agentDir ?? getAgentDir(),
		);
		this.records = loadRecords(host.session.sessionManager);
	}

	getTiersConfig() {
		return loadSubagentTiersConfig(this.tiersPath);
	}

	setTierModel(tier: SubagentTierKey, model?: string, effort?: ThinkingLevel) {
		const config = this.getTiersConfig();
		const note = config.tiers[tier]?.note;
		if (model) config.tiers[tier] = { model, ...(effort && { effort }), ...(note && { note }) };
		else delete config.tiers[tier];
		saveSubagentTiersConfig(this.tiersPath, config);
		return config;
	}

	list(): readonly SubagentInfo[] {
		return [...this.records.values()];
	}

	subscribe(listener: () => void) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private changed() {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (error) {
				this.host.session.extensionRunner.emitError({
					extensionPath: "builtin:subagents",
					event: "agents",
					error: String(error),
				});
			}
		}
	}

	preview(name: string): SessionPreviewOptions | undefined {
		const record = this.records.get(name);
		if (!record) return undefined;
		const current = () => this.runs.get(name)?.session;
		const history = current()?.sessionManager.getBranch() ?? readHistory(this.host.session.sessionManager, record);
		return {
			label: `${name} (${record.modelId.split("/").at(-1)})`,
			cwd: this.host.cwd,
			messages: history.flatMap(sessionEntryToContextMessages),
			isRunning: () => this.runs.has(name),
			onInterrupt: () => {
				this.cancel(name);
			},
			subscribe: (listener) => {
				let session: AgentSession | undefined;
				let unsubscribe: (() => void) | undefined;
				const attach = () => {
					if (session === current()) return;
					unsubscribe?.();
					session = current();
					unsubscribe = session?.subscribe(listener);
					const message = session?.state.streamingMessage;
					if (message) listener({ type: "message_start", message });
				};
				const stop = this.subscribe(attach);
				attach();
				return () => {
					stop();
					unsubscribe?.();
				};
			},
		};
	}

	async create(call: AgentCall, args: { name: string; message: string; model?: string; reasoning_effort?: string }) {
		if (!AGENT_NAME.test(args.name))
			throw new Error("Use 1-64 letters, digits, underscores or hyphens for the agent name.");
		if (this.records.has(args.name))
			throw new Error(`Agent ${args.name} already exists. Use agent_control with action send.`);
		const parent = this.host.session;
		const { model, thinkingLevel } = resolveSubagentModel(
			args,
			parent.model,
			parent.thinkingLevel,
			parent.extensionRunner.getModelRegistry(),
			this.getTiersConfig(),
		);
		const now = Date.now();
		const record: AgentRecord = {
			name: args.name,
			modelId: `${model.provider}/${model.id}`,
			reasoningEffort: thinkingLevel,
			status: "running",
			startedAt: now,
			updatedAt: now,
			toolUses: 0,
		};
		return this.start(call, "agent", args, record, model);
	}

	async control(
		call: AgentCall,
		args: { action: "list" | "status" | "send" | "cancel"; name?: string; message?: string },
	) {
		call.signal?.throwIfAborted();
		if (args.action === "list") {
			const agents = this.list().map(
				({ name, status, modelId, reasoningEffort, startedAt, updatedAt, toolUses, currentTool }) => ({
					name,
					status,
					modelId,
					reasoningEffort,
					startedAt,
					updatedAt,
					toolUses,
					currentTool,
				}),
			);
			return reply(agents.map(row).join("\n") || "No agents in this session.", { agents });
		}
		const { name, message } = args;
		if (!name) throw new Error("Agent name required.");
		const record = this.records.get(name);
		if (!record) throw new Error(`Unknown agent: ${name}`);
		const run = this.runs.get(name);
		if (args.action === "status") {
			const preview =
				run?.parentSignal && run.progress
					? this.host.background.agentProgress(run.parentSignal)
					: this.host.session.hasExtensionHandlers("tool_result") ||
							this.host.session.hasExtensionHandlers("message_end")
						? undefined
						: (record.lastError ?? record.lastSummary);
			return reply([row(record), preview].filter(Boolean).join("\n"), { name, status: record.status });
		}
		if (args.action === "cancel") {
			if (!this.cancel(name, "model")) throw new Error(`Agent ${name} is not running.`);
			return reply(`Cancellation requested for agent ${name}.`);
		}
		if (!message?.trim()) throw new Error("A non-empty message is required for send.");
		if (record.userStopped)
			throw new Error(`Agent ${name} was stopped by the user and cannot be automatically restarted.`);
		if (run) {
			if (run.controller.signal.aborted) throw new Error(`Agent ${name} is stopping.`);
			if (run.session?.isStreaming) run.session.steerFromParent(message);
			else run.pending.push(message);
			return reply(`Message queued for agent ${name}.`);
		}
		const parent = this.host.session;
		const { model } = resolveSubagentModel(
			{ model: record.modelId },
			parent.model,
			record.reasoningEffort,
			parent.extensionRunner.getModelRegistry(),
			this.getTiersConfig(),
		);
		return this.start(call, "agent_control", { ...args, message }, record, model);
	}

	private start(
		call: AgentCall,
		toolName: string,
		args: Record<string, unknown> & { message: string },
		record: AgentRecord,
		model: Model<Api>,
	) {
		if (this.closed) throw new Error("The parent session is closing.");
		if (!args.message.trim()) throw new Error("Agent message cannot be empty.");
		call.signal?.throwIfAborted();
		// Validation and reservation are synchronous. Neither invalid calls nor a steer issue a running receipt.
		if (call.mode === "nested") return this.run(record, model, args.message, call.signal);
		return this.host.background.run(
			{
				name: toolName,
				execute: (_id, _args, signal, update) => this.run(record, model, args.message, signal, update),
			},
			0,
			call.id,
			args,
			call.signal,
			undefined,
			record.name,
		);
	}

	private async run(
		record: AgentRecord,
		model: Model<Api>,
		message: string,
		signal?: AbortSignal,
		progress?: AgentToolUpdateCallback,
	) {
		const finished = Promise.withResolvers<void>();
		const run: Run = {
			record,
			controller: new AbortController(),
			finished: finished.promise,
			pending: [message],
			progress,
			parentSignal: signal,
			tools: new Map(),
		};
		const stop = () => this.stop(run);
		signal?.addEventListener("abort", stop, { once: true });
		const now = Date.now();
		Object.assign(record, {
			status: "running",
			startedAt: now,
			updatedAt: now,
			currentTool: undefined,
			lastError: undefined,
			lastSummary: undefined,
			toolUses: 0,
		});
		this.records.set(record.name, record);
		this.runs.set(record.name, run);
		let history: SessionManager | undefined;
		try {
			checkpoint(this.host, record);
			this.changed();
			history = openHistory(this.host, record);
			do {
				run.controller.signal.throwIfAborted();
				await this.execute(run, history, model);
				// A message can arrive during agent_settled or extension teardown. Never acknowledge then discard it.
			} while (run.pending.length);
			run.controller.signal.throwIfAborted();
			const response = run.response;
			if (!response) throw new Error("Agent returned no response.");
			const answer = contentText(response.content, "").trim();
			if (response.stopReason === "length")
				throw new Error(`Incomplete response (output limit reached).\n${answer}`);
			if (!answer) throw new Error("Agent returned no text.");
			record.status = "completed";
			if (this.canSummarize(run)) record.lastSummary = sliceHead(answer, 1000);
			return reply(answer);
		} catch (error) {
			const interrupted = run.controller.signal.aborted || run.response?.stopReason === "aborted";
			record.status = interrupted ? "interrupted" : "errored";
			const text = interrupted ? "Agent interrupted." : error instanceof Error ? error.message : String(error);
			if (this.canSummarize(run)) record.lastError = sliceHead(text, 1000);
			return reply(text, {}, true);
		} finally {
			signal?.removeEventListener("abort", stop);
			this.runs.delete(record.name);
			record.currentTool = undefined;
			record.updatedAt = Date.now();
			finished.resolve();
			if (this.records.get(record.name) === record) checkpoint(this.host, record, history);
			this.changed();
		}
	}

	// A script may intentionally keep its inner answers private. Likewise, never persist raw results
	// beside a filtered tool result, where a later status query or reload could expose them.
	private canSummarize(run: Run): boolean {
		return (
			run.progress !== undefined &&
			!this.host.session.hasExtensionHandlers("tool_result") &&
			!this.host.session.hasExtensionHandlers("message_end")
		);
	}

	private async execute(run: Run, history: SessionManager, model: Model<Api>) {
		const {
			record,
			controller: { signal },
		} = run;
		const child = await openChild(this.host, history, record.name, model, record.reasoningEffort, signal);
		run.session = child;
		const unsubscribe = child.subscribe((event) => this.observe(run, event));
		try {
			signal.throwIfAborted();
			if (!child.sessionName) child.setSessionName(record.name);
			await child.bindExtensions({ onError: (error) => this.host.session.extensionRunner.emitError(error) });
			this.changed();
			do {
				signal.throwIfAborted();
				run.response = undefined;
				const prompt = run.pending.splice(0).join("\n\n");
				await child.prompt(prompt, { source: "extension", expandPromptTemplates: false });
				this.checkRemainingWork(run, child);
			} while (run.pending.length);
		} finally {
			try {
				await this.stopChild(child);
				await emitSessionShutdownEvent(child.extensionRunner, { type: "session_shutdown", reason: "quit" });
			} finally {
				unsubscribe();
				child.dispose();
				run.session = undefined;
			}
		}
	}

	private checkRemainingWork(run: Run, child: AgentSession) {
		const { response } = run;
		if (response?.stopReason === "error" || response?.stopReason === "aborted")
			throw new Error(response.errorMessage || "Agent failed.");
		// Steering admitted after the last queue poll still belongs to this run.
		if (child.pendingMessageCount) {
			const queued = child.clearQueue();
			run.pending.unshift(...queued.steering, ...queued.followUp);
		}
	}

	private observe(run: Run, event: AgentSessionEvent) {
		const { record } = run;
		// During input/auth preflight abort() has no active run yet. Even after dispose() has cleared
		// the parent's branch, stop at agent_start, before the first provider request.
		if (event.type === "agent_start") {
			if (run.controller.signal.aborted) run.session?.agent.abort();
			else for (const direction of run.pending.splice(0)) run.session?.steerFromParent(direction);
			return;
		}
		if (this.records.get(record.name) !== record) return;
		if (event.type === "message_end") {
			const { message } = event;
			if (message.role === "assistant") {
				run.response = message;
				this.usage(record, message.provider, message.responseModel ?? message.model, message.usage);
			} else if (message.role === "toolResult" && message.usage && run.response) {
				this.usage(record, run.response.provider, run.response.model, message.usage);
			}
		} else if (event.type === "entry_appended" && event.entry.type === "usage") {
			this.usage(record, event.entry.provider, event.entry.model, event.entry.usage);
		} else if (event.type === "compaction_end" && event.result?.usage && run.session?.model) {
			this.usage(record, run.session.model.provider, run.session.model.id, event.result.usage);
		} else if (event.type === "tool_execution_start") {
			record.toolUses++;
			run.tools.set(event.toolCallId, event.toolName);
			record.currentTool = event.toolName;
			reportBackgroundText(run.progress, `Tool ${record.toolUses}: ${event.toolName}\n`);
		} else if (event.type === "tool_execution_end") {
			run.tools.delete(event.toolCallId);
			record.currentTool = [...run.tools.values()].at(-1);
		} else return;
		record.updatedAt = Date.now();
		this.changed();
	}

	private usage(record: AgentRecord, provider: string, model: string, usage: Usage) {
		const entry = this.host.session.sessionManager.appendUsage("subagent", provider, model, usage, record.name);
		this.host.emitEntry(entry);
	}

	cancel(name: string, source: "user" | "model" = "user"): boolean {
		const run = this.runs.get(name);
		if (!run || run.controller.signal.aborted) return false;
		if (source === "user") run.record.userStopped = true;
		this.stop(run);
		if (run.parentSignal) this.host.background.cancelAgent(run.parentSignal);
		if (source === "user") checkpoint(this.host, run.record, run.session?.sessionManager);
		return true;
	}

	private stop(run: Run) {
		if (run.controller.signal.aborted) return;
		run.controller.abort();
		const child = run.session;
		if (!child) return;
		void this.stopChild(child);
	}

	private async stopChild(child: AgentSession) {
		const stopped = child.abort();
		for (const job of child.getBackgroundTasks()) if (job.status === "running") child.cancelBackgroundTask(job.id);
		await stopped;
	}

	async shutdown() {
		this.closed = true;
		for (const run of this.runs.values()) this.stop(run);
		await Promise.all([...this.runs.values()].map((run) => run.finished));
	}

	dispose() {
		this.closed = true;
		this.listeners.clear();
		for (const run of this.runs.values()) this.stop(run);
		this.records.clear();
	}

	restore() {
		this.records = loadRecords(this.host.session.sessionManager);
		this.closed = false;
		this.changed();
	}
}
