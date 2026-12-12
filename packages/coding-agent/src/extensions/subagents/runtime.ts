// Coordinate one branch's agent tree. The SDK owns sessions; the registry owns turn reservations.
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import { getSessionScope, type SessionScope } from "../../core/agent-session.ts";
import { THINKING_LEVEL_OPTIONS } from "../../core/defaults.ts";
import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent } from "../../core/extensions/types.ts";
import { sessionEntryToContextMessages } from "../../core/session-manager.ts";
import {
	agentDepth,
	joinChildAgentPath,
	matchesResolvedPrefix,
	ROOT_AGENT_PATH,
	resolveAgentReference,
	resolvePathPrefix,
} from "./agent-path.ts";
import { closeChildSession, openChildSession, readChildHistory } from "./child-session.ts";
import { RootDelivery } from "./delivery.ts";
import {
	ACTIVITY_ENTRY_TYPE,
	type MailboxNotice,
	noticeFor,
	type SubagentActivityData,
	type WaitResult,
} from "./mailbox.ts";
import { resolveModelSelection } from "./model-resolver.ts";
import {
	getSubagentConfigPath,
	loadSubagentTiersConfig,
	parseSubagentEffort,
	type SubagentTierKey,
	type SubagentTiersConfig,
	saveSubagentTiersConfig,
} from "./model-tiers.ts";
import {
	type AgentNodeStatus,
	type CodexAgentStatusWire,
	loadPersistedNodesFromBranch,
	NODE_ENTRY_TYPE,
	toCodexAgentStatusWire,
} from "./persistence.ts";
import { AgentRegistry, DEFAULT_MAX_DEPTH, LiveAgentNode } from "./registry.ts";

export type { LiveAgentNode } from "./registry.ts";

export type AgentListWireItem = {
	agent_name: string;
	agent_status: CodexAgentStatusWire;
};

export interface AgentListTelemetryItem {
	task_name: string;
	parent: string;
	status: AgentNodeStatus;
	model: string;
	reasoning_effort?: string;
	current_tool?: string;
	tool_uses: number;
	total_tokens: number;
	last_summary?: string;
	last_error?: string;
}

export interface SpawnRequest {
	callerPath: string;
	callerCtx: ExtensionContext;
	callerModel: ExtensionContext["model"];
	callerThinking: ThinkingLevel;
	taskNameSegment: string;
	message: string;
	model?: string;
	reasoningEffort?: string;
}

function assertNonEmptyMessage(message: string): void {
	if (!message.trim()) throw new Error("Empty message can't be sent to an agent.");
}

function truncatePreview(text: string, maxChars = 220): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (!singleLine) return "(no text output)";
	return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 3)}...` : singleLine;
}

export class CodexSubagentRuntime {
	private readonly registry = new AgentRegistry();
	readonly nodes = this.registry.nodes;
	private root?: SessionScope;
	delivery?: RootDelivery;
	private closing?: Promise<void>;
	private readonly tiersConfigPath: string;
	private tiersConfig: SubagentTiersConfig;
	private readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI, options: { tiersConfigPath?: string } = {}) {
		this.pi = pi;
		this.tiersConfigPath = options.tiersConfigPath ?? getSubagentConfigPath(getAgentDir());
		this.tiersConfig = loadSubagentTiersConfig(this.tiersConfigPath);
	}

	onChange(listener: () => void): () => void {
		return this.registry.onChange(() => {
			try {
				listener();
			} catch (error) {
				this.report(error);
			}
		});
	}

	changed(): void {
		this.registry.changed();
	}

	async rebindRootContext(ctx: ExtensionContext): Promise<void> {
		if (this.root) await this.disposeAll({ type: "session_shutdown", reason: "reload" });
		else if (this.closing) await this.closing;
		this.closing = undefined;
		this.root = getSessionScope(ctx.modelRegistry);
		this.root.beforeBranchChange = () => this.disposeAll({ type: "session_shutdown", reason: "reload" });
		this.delivery = new RootDelivery(this.root.session, this.registry);
		for (const [path, saved] of loadPersistedNodesFromBranch(ctx.sessionManager)) {
			this.nodes.set(path, new LiveAgentNode(saved));
		}
		this.changed();
	}

	disposeAll(event: SessionShutdownEvent): Promise<void> {
		this.closing ??= this.closeTree(event);
		return this.closing;
	}

	private async closeTree(event: SessionShutdownEvent): Promise<void> {
		const root = this.root;
		this.root = undefined;
		if (root) root.beforeBranchChange = undefined;
		this.delivery?.close();
		this.delivery = undefined;
		const results = await Promise.allSettled(
			Array.from(this.nodes.values(), async (node) => {
				node.mailbox.interrupt("Session shut down.");
				const active = node.turn !== undefined;
				try {
					await node.interrupt();
					// Never pin the pre-prompt leaf after cancelling a running child.
					if (active && node.session) this.persist(node);
				} finally {
					node.unsubscribe?.();
					if (node.session) await closeChildSession(node.session, event);
				}
			}),
		);
		this.nodes.clear();
		this.changed();
		for (const result of results) {
			if (result.status === "rejected") this.report(result.reason, root);
		}
	}

	report(error: unknown, scope: SessionScope | undefined = this.root): void {
		scope?.session.extensionRunner.emitError({
			extensionPath: "builtin:subagents",
			event: "subagent",
			error: error instanceof Error ? error.message : String(error),
		});
	}

	history(node: LiveAgentNode): AgentMessage[] {
		const branch = node.session
			? node.session.sessionManager.getBranch()
			: this.root
				? readChildHistory(node, this.root.session.sessionManager)
				: [];
		return branch.flatMap(sessionEntryToContextMessages);
	}

	private persist(node: LiveAgentNode): void {
		this.pi.appendEntry(NODE_ENTRY_TYPE, node.checkpoint());
	}

	getTiersConfig(): SubagentTiersConfig {
		return this.tiersConfig;
	}

	reloadTiersConfig(): SubagentTiersConfig {
		this.tiersConfig = loadSubagentTiersConfig(this.tiersConfigPath);
		return this.tiersConfig;
	}

	setTierModel(tier: SubagentTierKey, modelId: string | undefined, effort?: ThinkingLevel): SubagentTiersConfig {
		const nextTiers = { ...this.tiersConfig.tiers };
		const trimmed = modelId?.trim();
		if (trimmed) {
			const note = nextTiers[tier]?.note;
			nextTiers[tier] = { model: trimmed, ...(effort ? { effort } : {}), ...(note ? { note } : {}) };
		} else {
			delete nextTiers[tier];
		}
		this.tiersConfig = { tiers: nextTiers };
		saveSubagentTiersConfig(this.tiersConfigPath, this.tiersConfig);
		return this.tiersConfig;
	}

	async spawnAgent(req: SpawnRequest): Promise<{ task_name: string; resolved_model?: string; tier?: string }> {
		assertNonEmptyMessage(req.message);
		const path = joinChildAgentPath(req.callerPath, req.taskNameSegment);
		if (agentDepth(path) > DEFAULT_MAX_DEPTH) {
			throw new Error(`Cannot spawn "${path}": exceeds maximum subagent nesting depth (${DEFAULT_MAX_DEPTH}).`);
		}
		const existing = this.nodes.get(path);
		if (existing)
			throw new Error(
				`Agent "${path}" already exists (status: ${existing.status}). Use followup_task to assign more work or choose a different task_name.`,
			);
		const result = resolveModelSelection(req.model, req.callerModel, req.callerCtx.modelRegistry, this.tiersConfig);
		if (!result.ok) throw new Error(result.error);
		const model = result.model;
		const tierEffort = result.resolvedViaTier ? this.tiersConfig.tiers[result.resolvedViaTier]?.effort : undefined;
		const now = Date.now();
		const node = new LiveAgentNode({
			taskName: path,
			parentPath: req.callerPath,
			status: "running",
			modelId: model ? `${model.provider}/${model.id}` : "default",
			reasoningEffort: this.parseReasoningEffort(req.reasoningEffort, tierEffort ?? req.callerThinking),
			startedAt: now,
			updatedAt: now,
			toolUses: 0,
			totalTokens: 0,
		});
		await this.start(node, req.callerCtx, model, noticeFor(req.callerPath, path, "task", req.message));
		return {
			task_name: path,
			resolved_model: req.model || result.resolvedViaTier ? node.modelId : undefined,
			tier: result.resolvedViaTier,
		};
	}

	private parseReasoningEffort(raw: string | undefined, fallback: ThinkingLevel): ThinkingLevel {
		if (!raw?.trim()) return fallback;
		const level = parseSubagentEffort(raw);
		if (level) return level;
		throw new Error(`Invalid reasoning_effort "${raw}": expected one of ${THINKING_LEVEL_OPTIONS.join(", ")}.`);
	}

	private target(caller: string, ref: string): LiveAgentNode {
		const path = resolveAgentReference(caller, ref);
		if (path === caller) throw new Error(`Agent "${path}" cannot target itself.`);
		const node = this.nodes.get(path);
		if (!node) throw new Error(`Agent "${path}" not found.`);
		return node;
	}

	async sendMessage(caller: string, ref: string, message: string) {
		assertNonEmptyMessage(message);
		const target = resolveAgentReference(caller, ref);
		if (caller === target) throw new Error(`Agent "${target}" cannot send a message to itself.`);
		const notice = noticeFor(caller, target, "message", message);
		if (target === ROOT_AGENT_PATH) {
			this.publish(notice, { kind: "message", taskName: caller, text: message });
		} else {
			const node = this.target(caller, ref);
			this.enqueue(node, notice);
			if (node.turn?.kind === "running")
				return { text: `Delivered message to running agent ${target}.`, target, delivery: "steered" };
		}
		return { text: `Queued message for ${target}.`, target, delivery: "queued" };
	}

	async followupTask(caller: string, ctx: ExtensionContext, ref: string, message: string) {
		assertNonEmptyMessage(message);
		if (ref === ROOT_AGENT_PATH)
			throw new Error("followup_task cannot target /root; use send_message to message /root.");
		const node = this.target(caller, ref);
		const target = node.taskName;
		const notice = noticeFor(caller, target, "task", message);
		if (node.turn?.kind === "running") {
			this.enqueue(node, notice);
			return { text: `Delivered follow-up task to running agent ${target}.`, target, delivery: "steered" };
		}
		const result = resolveModelSelection(node.modelId, ctx.model, ctx.modelRegistry);
		await this.start(node, ctx, result.ok ? result.model : ctx.model, notice);
		return { text: `Triggered follow-up task on ${target}.`, target, delivery: "woken" };
	}

	async waitAgent(caller: string, timeout?: number, signal?: AbortSignal): Promise<WaitResult> {
		const mailbox = caller === ROOT_AGENT_PATH ? this.delivery?.mailbox : this.nodes.get(caller)?.mailbox;
		if (!mailbox) throw new Error(`Agent "${caller}" is not active.`);
		return mailbox.wait(timeout, signal);
	}

	async interruptAgent(caller: string, ref: string) {
		if (ref === ROOT_AGENT_PATH) throw new Error("interrupt_agent cannot target /root.");
		const node = this.target(caller, ref);
		const previous = toCodexAgentStatusWire(node.status, node.lastError, {
			initializing: node.turn?.kind === "opening",
		});
		// Do not create a circular wait if two children interrupt one another.
		if (this.nodes.get(caller)?.turn?.kind === "stopping") throw new Error("Caller interrupted.");
		await node.interrupt();
		return { previous_status: previous, target: node.taskName };
	}

	private async start(
		node: LiveAgentNode,
		ctx: ExtensionContext,
		model: ExtensionContext["model"],
		task: MailboxNotice,
	) {
		const root = this.root;
		if (!root) throw new Error("Subagent runtime has been shut down.");
		const fresh = !this.nodes.has(node.taskName);
		const previous = node.status;
		this.registry.reserve(node);
		try {
			if (!node.session)
				await openChildSession(this, node, root, getSessionScope(ctx.modelRegistry), ctx.cwd, model);
			if (!this.root || node.turn?.kind === "stopping") {
				node.finish("interrupted");
				if (this.root) this.persist(node);
				this.changed();
				return;
			}
			node.snapshot.lastError = undefined;
			node.turn!.kind = "running";
			node.mailbox.enqueue(task);
			this.persist(node);
		} catch (error) {
			node.finish(previous === "running" ? "interrupted" : previous);
			if (fresh) {
				this.nodes.delete(node.taskName);
				node.unsubscribe?.();
				if (node.session) await closeChildSession(node.session, { type: "session_shutdown", reason: "quit" });
			}
			this.changed();
			throw error;
		}
		this.changed();
		void this.run(node).catch((error) => this.report(error, root));
	}

	private async run(node: LiveAgentNode): Promise<void> {
		const session = node.session!;
		let outcome: "completed" | "errored" | "interrupted" = "interrupted";
		try {
			// A followup may land after the final boundary but before prompt() resolves.
			do {
				const batch = node.mailbox.message();
				await session.prompt(batch.content, {
					expandPromptTemplates: false,
					preflightResult: () => node.mailbox.acknowledge(batch.details.notices.map((n) => n.key)),
				});
				if (node.turn?.kind === "stopping") return;
			} while (node.mailbox.messages.some((n) => n.kind === "task"));
			const last = node.turn?.response;
			if (!last || last.stopReason === "aborted") return;
			if (last.stopReason === "error") throw new Error(last.errorMessage || "provider error with no output");
			const text = contentText(last.content, "").trim();
			if (last.stopReason === "length" && !text) throw new Error("hit max output token limit before producing text");
			node.snapshot.lastSummary = text || "(completed with no text output)";
			outcome = "completed";
		} catch (error) {
			if (node.turn?.kind === "stopping") return;
			node.snapshot.lastError = error instanceof Error ? error.message : String(error);
			outcome = "errored";
		} finally {
			node.finish(outcome);
			if (this.root) {
				try {
					this.persist(node);
					if (outcome !== "interrupted") this.notifyParent(node, outcome);
				} finally {
					this.changed();
				}
			}
		}
	}

	private enqueue(node: LiveAgentNode, notice: MailboxNotice): void {
		if (!this.root) throw new Error("Subagent runtime has been shut down.");
		node.mailbox.enqueue(notice);
		node.snapshot.updatedAt = Date.now();
		this.persist(node);
		this.changed();
	}

	private publish(notice: MailboxNotice, activity: SubagentActivityData): void {
		if (!this.delivery) throw new Error("Subagent runtime has been shut down.");
		this.pi.appendEntry(ACTIVITY_ENTRY_TYPE, { ...activity, notice });
		this.delivery.enqueue(notice);
	}

	private notifyParent(node: LiveAgentNode, outcome: "completed" | "errored"): void {
		const taskName = node.taskName;
		const payload = outcome === "completed" ? node.lastSummary! : `Error: ${node.lastError}`;
		const notice = noticeFor(taskName, node.parentPath, outcome === "completed" ? "final_answer" : "error", payload);
		if (node.parentPath === ROOT_AGENT_PATH) {
			this.publish(
				notice,
				outcome === "completed"
					? { kind: "completed", taskName, summary: payload }
					: { kind: "failed", taskName, error: node.lastError! },
			);
		} else {
			this.enqueue(this.target(taskName, node.parentPath), notice);
		}
	}

	listAgents(
		callerPath: string,
		pathPrefix?: string,
	): { agents: AgentListWireItem[]; telemetry: AgentListTelemetryItem[] } {
		// Always validate prefix even if the tree is empty (supports relative & absolute).
		const resolvedPrefix = resolvePathPrefix(callerPath, pathPrefix);

		const agents: AgentListWireItem[] = [];
		const telemetry: AgentListTelemetryItem[] = [];

		if (matchesResolvedPrefix(ROOT_AGENT_PATH, resolvedPrefix)) {
			const rootStatus: AgentNodeStatus = this.root?.session.isStreaming ? "running" : "completed";
			agents.push({
				agent_name: ROOT_AGENT_PATH,
				agent_status: toCodexAgentStatusWire(rootStatus),
			});
		}

		const sorted = [...this.nodes.values()].sort((a, b) => a.taskName.localeCompare(b.taskName));
		for (const node of sorted) {
			if (!matchesResolvedPrefix(node.taskName, resolvedPrefix)) continue;
			agents.push({
				agent_name: node.taskName,
				agent_status: toCodexAgentStatusWire(node.status, node.lastError, {
					initializing: node.turn?.kind === "opening",
				}),
			});
			telemetry.push({
				task_name: node.taskName,
				parent: node.parentPath,
				status: node.status,
				model: node.modelId,
				...(node.snapshot.reasoningEffort ? { reasoning_effort: node.snapshot.reasoningEffort } : {}),
				...(node.currentTool ? { current_tool: node.currentTool } : {}),
				tool_uses: node.toolUses,
				total_tokens: node.snapshot.totalTokens,
				...(node.lastSummary ? { last_summary: truncatePreview(node.lastSummary, 160) } : {}),
				...(node.lastError ? { last_error: truncatePreview(node.lastError, 160) } : {}),
			});
		}
		return { agents, telemetry };
	}
}
