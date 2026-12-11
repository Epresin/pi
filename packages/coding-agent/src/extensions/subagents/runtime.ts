/**
 * Core Codex V2 agent tree runtime: spawns fresh subagents, routes messages,
 * persists sessions, tracks live telemetry, and coordinates mailboxes.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import type { AgentSession, AgentSessionEvent } from "../../core/agent-session.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { type ReadonlySessionManager, SessionManager } from "../../core/session-manager.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import {
	agentDepth,
	joinChildAgentPath,
	matchesResolvedPrefix,
	parentAgentPath,
	ROOT_AGENT_PATH,
	resolveAgentReference,
	resolvePathPrefix,
} from "./agent-path.ts";
import { runInChildSessionContext } from "./child-context.ts";
import { buildSubagentSystemAddendum, formatInterAgentEnvelope } from "./envelope.ts";
import {
	ACTIVITY_ENTRY_TYPE,
	AgentMailboxHub,
	DEFAULT_WAIT_TIMEOUT_MS,
	type MailboxNotice,
	MAX_WAIT_TIMEOUT_MS,
	MIN_WAIT_TIMEOUT_MS,
	RootOutbox,
	type SubagentActivityData,
	type WaitResult,
} from "./mailbox.ts";
import { resolveModelSelection } from "./model-resolver.ts";
import {
	getSubagentConfigPath,
	loadSubagentTiersConfig,
	saveSubagentTiersConfig,
	type SubagentTierKey,
	type SubagentTiersConfig,
} from "./model-tiers.ts";
import {
	type AgentNodeStatus,
	type CodexAgentStatusWire,
	loadPersistedNodesFromBranch,
	NODE_ENTRY_TYPE,
	type PersistedAgentNode,
	reopenChildSession,
	resolveSubagentSessionDir,
	toCodexAgentStatusWire,
} from "./persistence.ts";
import { CODEX_V2_TOOL_NAMES, createCodexV2Tools } from "./tools.ts";

export const DEFAULT_MAX_CONCURRENT_AGENTS = 4;
export const DEFAULT_MAX_DEPTH = 3;
export { ACTIVITY_ENTRY_TYPE, DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, MIN_WAIT_TIMEOUT_MS };
export type { SubagentActivityData };

export const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
]);

export interface LiveAgentNode {
	taskName: string;
	parentPath: string;
	status: AgentNodeStatus;
	modelId: string;
	reasoningEffort?: ThinkingLevel;
	session?: AgentSession;
	sessionFile?: string;
	sessionLeafId?: string | null;
	rootSessionFile?: string;
	directParentSessionFile?: string;
	startedAt: number;
	updatedAt: number;
	currentTool?: string;
	toolUses: number;
	totalTokens: number;
	lastSummary?: string;
	lastError?: string;
	/** Messages queued via `send_message` while the node was idle. */
	pendingMessages: string[];
	/** Active run promise, if currently running a turn. */
	activeRun?: Promise<void>;
	/** Unsubscribe function for session events. */
	unsubscribe?: () => void;
	/** Whether an explicit interrupt was requested for the current turn. */
	interruptRequested?: boolean;
	/** Guards against concurrent async session init/reopen on the same node. */
	initializing?: boolean;
}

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
	callerSessionManager: ReadonlySessionManager;
	callerModel: Model<any> | undefined;
	callerThinking: ThinkingLevel;
	taskNameSegment: string;
	message: string;
	model?: string;
	reasoningEffort?: string;
}

function assertNonEmptyMessage(message: string): string {
	if (typeof message !== "string" || !message.trim()) {
		throw new Error("Empty message can't be sent to an agent.");
	}
	return message;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: any) => part && part.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text)
		.join("\n");
}

function truncatePreview(text: string, maxChars = 220): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (!singleLine) return "(no text output)";
	return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 3)}...` : singleLine;
}

function getLastAssistantText(session: AgentSession, startIndex: number): string {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= startIndex; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const text = extractText(msg.content).trim();
		if (text) return text;
	}
	return "";
}

function getFinalTurnError(session: AgentSession, startIndex: number): string | undefined {
	const messages = session.messages;
	for (let i = messages.length - 1; i >= startIndex; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		if (msg.stopReason === "error") {
			return (msg as { errorMessage?: string }).errorMessage?.trim() || "provider error with no output";
		}
		if (msg.stopReason === "length" && !extractText(msg.content).trim()) {
			return "hit max output token limit before producing text";
		}
		return undefined;
	}
	return undefined;
}

export class CodexSubagentRuntime {
	readonly nodes = new Map<string, LiveAgentNode>();
	readonly mailboxHub = new AgentMailboxHub();
	readonly rootOutbox: RootOutbox;

	private rootCtx: ExtensionContext | undefined;
	private rootRunning = false;
	private noticeSeq = 0;
	private generation = 0;
	private disposed = false;
	private onChangeListeners = new Set<() => void>();
	private readonly tiersConfigPath: string;
	private tiersConfig: SubagentTiersConfig;

	readonly maxConcurrent = DEFAULT_MAX_CONCURRENT_AGENTS;
	readonly maxDepth = DEFAULT_MAX_DEPTH;
	private readonly pi: ExtensionAPI;
	private readonly onDeliverToRoot: (content: string, notices: MailboxNotice[], triggerTurn: boolean) => void;

	constructor(
		pi: ExtensionAPI,
		onDeliverToRoot: (content: string, notices: MailboxNotice[], triggerTurn: boolean) => void,
		options: { tiersConfigPath?: string } = {},
	) {
		this.pi = pi;
		this.onDeliverToRoot = onDeliverToRoot;
		this.tiersConfigPath = options.tiersConfigPath ?? getSubagentConfigPath(getAgentDir());
		this.tiersConfig = loadSubagentTiersConfig(this.tiersConfigPath);
		this.rootOutbox = new RootOutbox(
			(delivery, triggerTurn) => this.onDeliverToRoot(delivery.content, delivery.notices, triggerTurn),
			() => this.rootRunning,
		);
	}

	onChange(listener: () => void): () => void {
		this.onChangeListeners.add(listener);
		return () => this.onChangeListeners.delete(listener);
	}

	private emitChange(): void {
		for (const listener of this.onChangeListeners) {
			try {
				listener();
			} catch {
				// Ignore UI listener errors.
			}
		}
	}

	/**
	 * Reset live children and rebind to the active root session / branch
	 * (called on `session_start` and `/tree` `session_tree` switches).
	 */
	async rebindRootContext(ctx: ExtensionContext): Promise<void> {
		await this.disposeLiveChildren();
		this.rootCtx = ctx;
		this.disposed = false;
		this.rootOutbox.reset();
		this.restorePersistedNodes(ctx);
		this.emitChange();
	}

	getRootContext(): ExtensionContext | undefined {
		return this.rootCtx;
	}

	setRootRunning(running: boolean): void {
		this.rootRunning = running;
	}

	isRootRunning(): boolean {
		return this.rootRunning;
	}

	hasRunningAgents(): boolean {
		for (const node of this.nodes.values()) {
			if (node.status === "running") return true;
		}
		return false;
	}

	getRunningCount(): number {
		let count = 0;
		for (const node of this.nodes.values()) {
			if (node.status === "running") count++;
		}
		return count;
	}

	/** Wait for at least one running agent to finish (used by headless print mode). */
	async waitForAnyRunningToSettle(): Promise<void> {
		const promises = [...this.nodes.values()]
			.filter((n) => n.status === "running" && n.activeRun)
			.map((n) => n.activeRun!);
		if (promises.length === 0) return;
		await Promise.race(promises);
	}

	restorePersistedNodes(ctx: ExtensionContext): void {
		const persisted = loadPersistedNodesFromBranch(ctx.sessionManager);
		for (const [taskName, entry] of persisted) {
			if (this.nodes.has(taskName)) continue;
			const status: AgentNodeStatus = entry.status === "running" ? "interrupted" : entry.status;
			this.nodes.set(taskName, {
				taskName: entry.taskName,
				parentPath: entry.parentPath,
				status,
				modelId: entry.modelId ?? "unknown",
				reasoningEffort: entry.reasoningEffort as ThinkingLevel | undefined,
				sessionFile: entry.sessionFile,
				sessionLeafId: entry.sessionLeafId,
				rootSessionFile: entry.rootSessionFile,
				directParentSessionFile: entry.directParentSessionFile,
				startedAt: entry.startedAt,
				updatedAt: entry.updatedAt,
				toolUses: entry.toolUses ?? 0,
				totalTokens: entry.totalTokens ?? 0,
				lastSummary: entry.lastSummary,
				lastError: entry.lastError,
				pendingMessages: [],
			});
		}
	}

	private persistNode(node: LiveAgentNode, expectedGen: number): void {
		if (this.disposed || this.generation !== expectedGen) return;
		if (node.session) {
			node.sessionLeafId = node.session.sessionManager.getLeafId();
		}
		const snapshot: PersistedAgentNode = {
			taskName: node.taskName,
			parentPath: node.parentPath,
			status: node.status,
			modelId: node.modelId,
			reasoningEffort: node.reasoningEffort,
			sessionFile: node.sessionFile,
			sessionLeafId: node.sessionLeafId,
			rootSessionFile: node.rootSessionFile,
			directParentSessionFile: node.directParentSessionFile,
			lastSummary: node.lastSummary,
			lastError: node.lastError,
			startedAt: node.startedAt,
			updatedAt: node.updatedAt,
			toolUses: node.toolUses,
			totalTokens: node.totalTokens,
		};
		try {
			this.pi.appendEntry(NODE_ENTRY_TYPE, snapshot);
		} catch {
			// Ignore if session is already torn down.
		}
	}

	private emitActivity(data: SubagentActivityData, expectedGen: number): void {
		if (this.disposed || this.generation !== expectedGen) return;
		try {
			this.pi.appendEntry(ACTIVITY_ENTRY_TYPE, data);
		} catch {
			// Ignore if session is already torn down.
		}
	}

	getTiersConfig(): SubagentTiersConfig {
		return this.tiersConfig;
	}

	reloadTiersConfig(): SubagentTiersConfig {
		this.tiersConfig = loadSubagentTiersConfig(this.tiersConfigPath);
		return this.tiersConfig;
	}

	setTierModel(tier: SubagentTierKey, modelId: string | undefined): SubagentTiersConfig {
		const nextTiers = { ...this.tiersConfig.tiers };
		const trimmed = modelId?.trim();
		if (trimmed) {
			const prevNote = nextTiers[tier]?.note;
			nextTiers[tier] = prevNote ? { model: trimmed, note: prevNote } : { model: trimmed };
		} else {
			delete nextTiers[tier];
		}
		this.tiersConfig = { tiers: nextTiers };
		saveSubagentTiersConfig(this.tiersConfigPath, this.tiersConfig);
		return this.tiersConfig;
	}

	async spawnAgent(req: SpawnRequest): Promise<{ task_name: string; resolved_model?: string; tier?: string }> {
		if (this.disposed) {
			throw new Error("Subagent runtime has been shut down.");
		}

		assertNonEmptyMessage(req.message);
		const targetPath = joinChildAgentPath(req.callerPath, req.taskNameSegment);
		const depth = agentDepth(targetPath);
		if (depth > this.maxDepth) {
			throw new Error(
				`Cannot spawn "${targetPath}": exceeds maximum subagent nesting depth (${this.maxDepth}).`,
			);
		}

		const existing = this.nodes.get(targetPath);
		if (existing) {
			throw new Error(
				`Agent "${targetPath}" already exists (status: ${existing.status}). Use followup_task to assign more work or choose a different task_name.`,
			);
		}

		if (this.getRunningCount() >= this.maxConcurrent) {
			throw new Error(
				`Concurrent subagent limit reached (${this.maxConcurrent} running). Wait for an active agent to finish or interrupt one first.`,
			);
		}

		const modelResult = resolveModelSelection(
			req.model,
			req.callerModel,
			req.callerCtx.modelRegistry,
			this.tiersConfig,
		);
		if (!modelResult.ok) {
			throw new Error(modelResult.error);
		}
		const resolvedModel = modelResult.model;
		const resolvedViaTier = modelResult.resolvedViaTier;
		const thinkingLevel = this.parseReasoningEffort(req.reasoningEffort, req.callerThinking);

		const gen = this.generation;
		const rootSessionFile = this.rootCtx?.sessionManager.getSessionFile?.();
		const directParentSessionFile = req.callerSessionManager.getSessionFile?.();

		// Synchronously reserve the path and concurrency slot BEFORE any `await`
		// so parallel tool calls cannot race past `maxConcurrent` or overwrite the same path.
		const node: LiveAgentNode = {
			taskName: targetPath,
			parentPath: req.callerPath,
			status: "running",
			modelId: resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : "default",
			reasoningEffort: thinkingLevel,
			rootSessionFile,
			directParentSessionFile,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			toolUses: 0,
			totalTokens: 0,
			pendingMessages: [],
			initializing: true,
		};
		this.nodes.set(targetPath, node);
		this.emitChange();

		let session: AgentSession;
		try {
			session = await this.createChildSession({
				node,
				parentSessionManager: req.callerSessionManager,
				parentCtx: req.callerCtx,
				model: resolvedModel,
				thinkingLevel,
			});
		} catch (err) {
			if (this.nodes.get(targetPath) === node) {
				this.nodes.delete(targetPath);
				this.emitChange();
			}
			throw err;
		}

		// Session switched/shut down while this child was still initializing — clean up immediately.
		if (this.disposed || this.generation !== gen || this.nodes.get(targetPath) !== node) {
			try {
				session.dispose();
			} catch {
				// Ignore.
			}
			throw new Error("Subagent spawn cancelled because the parent session changed or shut down.");
		}

		node.initializing = false;
		node.session = session;
		node.sessionFile = session.sessionManager.getSessionFile();
		node.sessionLeafId = session.sessionManager.getLeafId();
		if (session.model) {
			node.modelId = `${session.model.provider}/${session.model.id}`;
		}

		const resolvedModelStr = resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : undefined;
		const callerModelStr = req.callerModel ? `${req.callerModel.provider}/${req.callerModel.id}` : undefined;
		const showModelInResult =
			resolvedModelStr && (req.model || resolvedViaTier || resolvedModelStr !== callerModelStr)
				? resolvedModelStr
				: undefined;

		// Interrupted during the async initialization window: keep the initialized
		// session reusable for follow-ups, but do NOT launch the initial turn.
		if (node.interruptRequested) {
			node.status = "interrupted";
			node.currentTool = undefined;
			node.updatedAt = Date.now();
			this.persistNode(node, gen);
			this.emitChange();
			return {
				task_name: targetPath,
				...(showModelInResult ? { resolved_model: showModelInResult } : {}),
				...(resolvedViaTier ? { tier: resolvedViaTier } : {}),
			};
		}

		this.persistNode(node, gen);
		this.emitChange();

		const initialEnvelope = formatInterAgentEnvelope({
			messageType: "NEW_TASK",
			taskName: targetPath,
			sender: req.callerPath,
			payload: req.message,
		});
		const queued = node.pendingMessages.splice(0, node.pendingMessages.length);
		const initialPrompt =
			queued.length > 0 ? `${initialEnvelope}\n\n---\n\n${queued.join("\n\n---\n\n")}` : initialEnvelope;

		this.launchNodeTurn(node, initialPrompt, gen);
		return {
			task_name: targetPath,
			...(showModelInResult ? { resolved_model: showModelInResult } : {}),
			...(resolvedViaTier ? { tier: resolvedViaTier } : {}),
		};
	}

	async sendMessage(
		callerPath: string,
		targetRef: string,
		message: string,
	): Promise<{ text: string; target: string; delivery: "queued" | "steered" }> {
		assertNonEmptyMessage(message);
		const targetPath = resolveAgentReference(callerPath, targetRef);
		if (targetPath === callerPath) {
			throw new Error(`Agent "${callerPath}" cannot send a message to itself.`);
		}

		const envelope = formatInterAgentEnvelope({
			messageType: "MESSAGE",
			taskName: targetPath,
			sender: callerPath,
			payload: message,
		});

		if (targetPath === ROOT_AGENT_PATH) {
			const notice: MailboxNotice = {
				key: `${callerPath}#${++this.noticeSeq}`,
				senderPath: callerPath,
				kind: "message",
				envelopeText: envelope,
				preview: truncatePreview(message),
				timestamp: Date.now(),
			};
			// Codex V2 `send_message` is QueueOnly: delivers at next turn boundary, does not wake idle /root.
			this.rootOutbox.enqueue(notice, { wakeIdle: false });
			this.mailboxHub.recordUpdate(ROOT_AGENT_PATH, notice);
			this.emitActivity({ kind: "message", taskName: callerPath, text: message }, this.generation);
			return {
				text: `Queued message for /root.`,
				target: ROOT_AGENT_PATH,
				delivery: "queued",
			};
		}

		const targetNode = this.nodes.get(targetPath);
		if (!targetNode) {
			throw new Error(`Live agent "${targetPath}" not found.`);
		}

		const notice: MailboxNotice = {
			key: `${callerPath}#${++this.noticeSeq}`,
			senderPath: callerPath,
			kind: "message",
			envelopeText: envelope,
			preview: truncatePreview(message),
			timestamp: Date.now(),
		};

		if (targetNode.status === "running" && targetNode.session) {
			await targetNode.session.steer(envelope);
			this.mailboxHub.recordUpdate(targetPath, notice);
			targetNode.updatedAt = Date.now();
			this.emitChange();
			return {
				text: `Delivered message to running agent ${targetPath}.`,
				target: targetPath,
				delivery: "steered",
			};
		}

		targetNode.pendingMessages.push(envelope);
		this.mailboxHub.recordUpdate(targetPath, notice);
		targetNode.updatedAt = Date.now();
		this.emitChange();
		return {
			text: `Queued message for ${targetPath}.`,
			target: targetPath,
			delivery: "queued",
		};
	}

	async followupTask(
		callerPath: string,
		callerCtx: ExtensionContext,
		targetRef: string,
		message: string,
	): Promise<{ text: string; target: string; delivery: "woken" | "steered" }> {
		assertNonEmptyMessage(message);
		const targetPath = resolveAgentReference(callerPath, targetRef);
		if (targetPath === ROOT_AGENT_PATH) {
			throw new Error("followup_task cannot target /root; use send_message to message /root.");
		}
		if (targetPath === callerPath) {
			throw new Error(`Agent "${callerPath}" cannot send a follow-up task to itself.`);
		}

		const targetNode = this.nodes.get(targetPath);
		if (!targetNode) {
			throw new Error(`Agent "${targetPath}" not found.`);
		}
		if (targetNode.initializing) {
			throw new Error(`Agent "${targetPath}" is still initializing. Try again shortly.`);
		}

		const envelope = formatInterAgentEnvelope({
			messageType: "NEW_TASK",
			taskName: targetPath,
			sender: callerPath,
			payload: message,
		});

		if (targetNode.status === "running" && targetNode.session) {
			await targetNode.session.steer(envelope);
			// Only wake `wait_agent` after steering actually succeeds.
			this.mailboxHub.recordUpdate(targetPath, {
				key: `${callerPath}#${++this.noticeSeq}`,
				senderPath: callerPath,
				kind: "message",
				envelopeText: envelope,
				preview: truncatePreview(message),
				timestamp: Date.now(),
			});
			targetNode.updatedAt = Date.now();
			this.emitChange();
			return {
				text: `Delivered follow-up task to running agent ${targetPath}.`,
				target: targetPath,
				delivery: "steered",
			};
		}

		if (this.getRunningCount() >= this.maxConcurrent) {
			throw new Error(
				`Concurrent subagent limit reached (${this.maxConcurrent} running). Wait for an active agent to finish before waking ${targetPath}.`,
			);
		}

		const gen = this.generation;
		const prevStatus = targetNode.status;
		// Synchronously reserve the running slot before any `await`.
		targetNode.status = "running";
		targetNode.initializing = true;
		targetNode.lastError = undefined;
		targetNode.interruptRequested = false;
		targetNode.updatedAt = Date.now();
		this.emitChange();

		if (!targetNode.session) {
			if (!targetNode.sessionFile) {
				targetNode.status = prevStatus;
				targetNode.initializing = false;
				this.emitChange();
				throw new Error(`Agent "${targetPath}" has no saved session to resume.`);
			}
			try {
				const reopened = await this.reopenPersistedChildSession(targetNode, callerCtx);
				if (this.disposed || this.generation !== gen || this.nodes.get(targetPath) !== targetNode) {
					try {
						reopened.session.dispose();
					} catch {
						// Ignore.
					}
					throw new Error("Follow-up cancelled because the parent session changed or shut down.");
				}
				targetNode.session = reopened.session;
				targetNode.sessionFile = reopened.session.sessionManager.getSessionFile();
				targetNode.sessionLeafId = reopened.session.sessionManager.getLeafId();
				targetNode.rootSessionFile = this.rootCtx?.sessionManager.getSessionFile?.();
				targetNode.directParentSessionFile = reopened.directParentSessionFile;
			} catch (err) {
				if (this.nodes.get(targetPath) === targetNode) {
					targetNode.status = prevStatus;
					targetNode.initializing = false;
					this.emitChange();
				}
				throw err;
			}
		}

		targetNode.initializing = false;
		if (targetNode.interruptRequested) {
			targetNode.status = "interrupted";
			targetNode.currentTool = undefined;
			targetNode.updatedAt = Date.now();
			this.persistNode(targetNode, gen);
			this.emitChange();
			throw new Error(`Follow-up task on "${targetPath}" was interrupted before starting.`);
		}

		const queued = targetNode.pendingMessages.splice(0, targetNode.pendingMessages.length);
		const combinedPrompt = queued.length > 0 ? `${queued.join("\n\n---\n\n")}\n\n---\n\n${envelope}` : envelope;

		this.persistNode(targetNode, gen);
		this.emitChange();

		this.launchNodeTurn(targetNode, combinedPrompt, gen);
		return {
			text: `Triggered follow-up task on ${targetPath}.`,
			target: targetPath,
			delivery: "woken",
		};
	}

	async waitAgent(callerPath: string, timeoutMs: number | undefined, signal?: AbortSignal): Promise<WaitResult> {
		const raw = timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
		if (!Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error(`Invalid timeout_ms "${timeoutMs}": must be a positive integer.`);
		}
		if (raw > MAX_WAIT_TIMEOUT_MS) {
			throw new Error(`timeout_ms (${raw}) exceeds maximum allowed (${MAX_WAIT_TIMEOUT_MS} ms).`);
		}
		let effectiveMs = raw;
		let adjustmentNote: string | undefined;
		if (raw < MIN_WAIT_TIMEOUT_MS) {
			effectiveMs = MIN_WAIT_TIMEOUT_MS;
			adjustmentNote = `Adjusted timeout_ms from ${raw} ms to minimum ${MIN_WAIT_TIMEOUT_MS} ms.`;
		}
		return this.mailboxHub.waitForUpdate(callerPath, effectiveMs, signal, adjustmentNote);
	}

	async interruptAgent(
		callerPath: string,
		targetRef: string,
	): Promise<{ previous_status: CodexAgentStatusWire; target: string }> {
		const targetPath = resolveAgentReference(callerPath, targetRef);
		if (targetPath === ROOT_AGENT_PATH) {
			throw new Error("interrupt_agent cannot target /root.");
		}
		if (targetPath === callerPath) {
			throw new Error(`Agent "${callerPath}" cannot interrupt itself.`);
		}

		const targetNode = this.nodes.get(targetPath);
		if (!targetNode) {
			throw new Error(`Agent "${targetPath}" not found.`);
		}

		const previousWire = toCodexAgentStatusWire(targetNode.status, targetNode.lastError, {
			initializing: Boolean(targetNode.initializing && !targetNode.session),
		});
		const gen = this.generation;

		if (targetNode.status === "running") {
			targetNode.interruptRequested = true;
			if (targetNode.session) {
				await targetNode.session.abort();
			}
			if (this.generation === gen && this.nodes.get(targetPath) === targetNode) {
				targetNode.status = "interrupted";
				targetNode.currentTool = undefined;
				targetNode.updatedAt = Date.now();
				this.persistNode(targetNode, gen);
				this.emitChange();
			}
		}
		return { previous_status: previousWire, target: targetPath };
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
			const rootStatus: AgentNodeStatus = this.rootRunning ? "running" : "completed";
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
					initializing: Boolean(node.initializing && !node.session),
				}),
			});
			telemetry.push({
				task_name: node.taskName,
				parent: node.parentPath,
				status: node.status,
				model: node.modelId,
				...(node.reasoningEffort ? { reasoning_effort: node.reasoningEffort } : {}),
				...(node.currentTool ? { current_tool: node.currentTool } : {}),
				tool_uses: node.toolUses,
				total_tokens: node.totalTokens,
				...(node.lastSummary ? { last_summary: truncatePreview(node.lastSummary, 160) } : {}),
				...(node.lastError ? { last_error: truncatePreview(node.lastError, 160) } : {}),
			});
		}
		return { agents, telemetry };
	}

	async disposeLiveChildren(): Promise<void> {
		this.generation++;
		this.rootOutbox.reset();
		this.mailboxHub.clearAll();
		for (const node of this.nodes.values()) {
			node.unsubscribe?.();
			node.unsubscribe = undefined;
			if (node.session) {
				try {
					await node.session.abort();
				} catch {
					// Ignore abort errors during cleanup.
				}
				try {
					node.session.dispose();
				} catch {
					// Ignore dispose errors during cleanup.
				}
				node.session = undefined;
			}
		}
		this.nodes.clear();
		this.emitChange();
	}

	async disposeAll(): Promise<void> {
		this.disposed = true;
		await this.disposeLiveChildren();
		this.rootOutbox.dispose();
	}

	private parseReasoningEffort(raw: string | undefined, fallback: ThinkingLevel): ThinkingLevel {
		const normalized = raw?.trim().toLowerCase();
		if (!normalized) return fallback;
		if (VALID_THINKING_LEVELS.has(normalized as ThinkingLevel)) {
			return normalized as ThinkingLevel;
		}
		throw new Error(
			`Invalid reasoning_effort "${raw}": expected one of ${[...VALID_THINKING_LEVELS].join(", ")}.`,
		);
	}

	private async createChildSession(params: {
		node: LiveAgentNode;
		parentSessionManager: ReadonlySessionManager;
		parentCtx: ExtensionContext;
		model: Model<any> | undefined;
		thinkingLevel: ThinkingLevel;
	}): Promise<AgentSession> {
		const { node, parentSessionManager, parentCtx, model, thinkingLevel } = params;
		const cwd = parentCtx.cwd;
		const agentDir = getAgentDir();
		const projectTrusted = parentCtx.isProjectTrusted();
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		const baseSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
		const parentSessionFile = parentSessionManager.getSessionFile?.();
		const subagentSessionDir = resolveSubagentSessionDir({
			baseSessionDir,
			parentSessionFile,
			cwd,
			agentDir,
		});

		const childSessionManager = SessionManager.create(cwd, subagentSessionDir, {
			parentSession: parentSessionFile,
		});

		return this.buildChildAgentSession({
			node,
			cwd,
			agentDir,
			settingsManager,
			sessionManager: childSessionManager,
			parentCtx,
			model,
			thinkingLevel,
		});
	}

	private async reopenPersistedChildSession(
		node: LiveAgentNode,
		callerCtx: ExtensionContext,
	): Promise<{ session: AgentSession; cloned: boolean; directParentSessionFile?: string }> {
		const cwd = callerCtx.cwd;
		const agentDir = getAgentDir();
		const projectTrusted = callerCtx.isProjectTrusted();
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		const baseSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
		const currentRootSessionFile = this.rootCtx?.sessionManager.getSessionFile?.();
		const subagentSessionDir = resolveSubagentSessionDir({
			baseSessionDir,
			parentSessionFile: currentRootSessionFile,
			cwd,
			agentDir,
		});

		const parentNode = node.parentPath === ROOT_AGENT_PATH ? undefined : this.nodes.get(node.parentPath);
		const remappedParentSessionFile =
			node.parentPath === ROOT_AGENT_PATH
				? currentRootSessionFile
				: parentNode?.rootSessionFile === currentRootSessionFile && parentNode?.sessionFile
					? parentNode.sessionFile
					: currentRootSessionFile;

		const reopened = reopenChildSession({
			sessionFile: node.sessionFile!,
			savedLeafId: node.sessionLeafId,
			savedRootSessionFile: node.rootSessionFile,
			currentRootSessionFile,
			remappedParentSessionFile,
			cwd,
			sessionDir: subagentSessionDir,
		});
		if (!reopened) {
			throw new Error(`Saved session file for ${node.taskName} no longer exists: ${node.sessionFile}`);
		}

		const modelRes = resolveModelSelection(node.modelId, callerCtx.model, callerCtx.modelRegistry);
		const model = modelRes.ok ? modelRes.model : callerCtx.model;

		const session = await this.buildChildAgentSession({
			node,
			cwd,
			agentDir,
			settingsManager,
			sessionManager: reopened.sessionManager,
			parentCtx: callerCtx,
			model,
			thinkingLevel: node.reasoningEffort ?? callerCtx.thinkingLevel ?? "medium",
		});

		const nextDirectParentFile = reopened.cloned ? remappedParentSessionFile : node.directParentSessionFile;
		return { session, cloned: reopened.cloned, directParentSessionFile: nextDirectParentFile };
	}

	private async buildChildAgentSession(params: {
		node: LiveAgentNode;
		cwd: string;
		agentDir: string;
		settingsManager: SettingsManager;
		sessionManager: SessionManager;
		parentCtx: ExtensionContext;
		model: Model<any> | undefined;
		thinkingLevel: ThinkingLevel;
	}): Promise<AgentSession> {
		const { node, cwd, agentDir, settingsManager, sessionManager, parentCtx, model, thinkingLevel } = params;

		const addendum = buildSubagentSystemAddendum(node.taskName, node.parentPath);

		const loader = new DefaultResourceLoader({
			settingsManager,
			cwd,
			agentDir,
			noPromptTemplates: true,
			noThemes: true,
			appendSystemPromptOverride: (base) => [...base, addendum],
		});
		await runInChildSessionContext(() => loader.reload());

		const childV2Tools = createCodexV2Tools({
			runtime: this,
			selfPath: node.taskName,
			getCallerSessionManager: () => sessionManager,
			getCallerModel: () => node.session?.model ?? model,
			getCallerThinking: () => node.session?.thinkingLevel ?? thinkingLevel,
		});

		const parentModelRuntime = (parentCtx.modelRegistry as unknown as { runtime?: unknown }).runtime;
		const sessionOpts: Parameters<typeof createAgentSession>[0] & {
			modelRegistry?: ExtensionContext["modelRegistry"];
			modelRuntime?: unknown;
		} = {
			cwd,
			agentDir,
			sessionManager,
			settingsManager,
			modelRegistry: parentCtx.modelRegistry,
			...(parentModelRuntime !== undefined ? { modelRuntime: parentModelRuntime as never } : {}),
			model,
			thinkingLevel,
			resourceLoader: loader,
			customTools: childV2Tools,
		};

		const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
		session.setSessionName(node.taskName);
		await session.bindExtensions({});

		this.attachNodeObserver(node, session);
		return session;
	}

	private attachNodeObserver(node: LiveAgentNode, session: AgentSession): void {
		node.unsubscribe?.();
		node.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "tool_execution_start") {
				node.toolUses++;
				node.currentTool = event.toolName;
				node.updatedAt = Date.now();
				this.emitChange();
			} else if (event.type === "tool_execution_end") {
				node.currentTool = undefined;
				node.updatedAt = Date.now();
				this.emitChange();
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				const u = (event.message as any).usage;
				if (u) {
					node.totalTokens += (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
				}
				node.updatedAt = Date.now();
				this.emitChange();
			}
		});
	}

	private launchNodeTurn(node: LiveAgentNode, promptText: string, expectedGen: number): void {
		const session = node.session;
		if (!session) return;

		const startMessageIndex = session.messages.length;
		let runPromise: Promise<void> | undefined;
		runPromise = (async () => {
			let notification: { kind: "final_answer" | "error"; payload: string } | undefined;
			try {
				try {
					await session.prompt(promptText, { expandPromptTemplates: false });
					if (this.disposed || this.generation !== expectedGen) return;

					if (node.interruptRequested) {
						node.status = "interrupted";
						node.currentTool = undefined;
						node.updatedAt = Date.now();
						this.persistNode(node, expectedGen);
						this.emitChange();
						return;
					}

					const turnErr = getFinalTurnError(session, startMessageIndex);
					if (turnErr) {
						node.status = "errored";
						node.lastError = turnErr;
						node.currentTool = undefined;
						node.updatedAt = Date.now();
						this.persistNode(node, expectedGen);
						this.emitChange();
						notification = { kind: "error", payload: `Error: ${turnErr}` };
					} else {
						const finalText = getLastAssistantText(session, startMessageIndex) || "(completed with no text output)";
						node.status = "completed";
						node.lastSummary = finalText;
						node.lastError = undefined;
						node.currentTool = undefined;
						node.updatedAt = Date.now();
						this.persistNode(node, expectedGen);
						this.emitChange();
						notification = { kind: "final_answer", payload: finalText };
					}
				} catch (err) {
					if (this.disposed || this.generation !== expectedGen) return;
					if (node.interruptRequested) {
						node.status = "interrupted";
						node.currentTool = undefined;
						node.updatedAt = Date.now();
						this.persistNode(node, expectedGen);
						this.emitChange();
						return;
					}
					const errMsg = err instanceof Error ? err.message : String(err);
					node.status = "errored";
					node.lastError = errMsg;
					node.currentTool = undefined;
					node.updatedAt = Date.now();
					this.persistNode(node, expectedGen);
					this.emitChange();
					notification = { kind: "error", payload: `Error: ${errMsg}` };
				}

				// Deliver parent notification outside the execution try/catch so a delivery
				// error can never mutate an already-settled child status, while still
				// completing before `activeRun` clears (for headless settle drains).
				if (notification) {
					await this.notifyParentOfCompletion(node, notification.kind, notification.payload, expectedGen);
				}
			} finally {
				if (node.activeRun === runPromise) {
					node.activeRun = undefined;
				}
			}
		})();

		node.activeRun = runPromise;
	}

	private async notifyParentOfCompletion(
		node: LiveAgentNode,
		kind: "final_answer" | "error",
		payload: string,
		expectedGen: number,
	): Promise<void> {
		if (this.disposed || this.generation !== expectedGen) return;

		const recipientPath = node.parentPath || parentAgentPath(node.taskName) || ROOT_AGENT_PATH;
		const envelope = formatInterAgentEnvelope({
			messageType: "FINAL_ANSWER",
			taskName: recipientPath,
			sender: node.taskName,
			payload,
		});

		const notice: MailboxNotice = {
			key: `${node.taskName}#${++this.noticeSeq}`,
			senderPath: node.taskName,
			kind,
			envelopeText: envelope,
			preview: truncatePreview(payload),
			timestamp: Date.now(),
		};

		try {
			if (recipientPath === ROOT_AGENT_PATH) {
				this.emitActivity(
					kind === "final_answer"
						? { kind: "completed", taskName: node.taskName, summary: payload }
						: { kind: "failed", taskName: node.taskName, error: node.lastError ?? payload },
					expectedGen,
				);
				this.rootOutbox.enqueue(notice, { wakeIdle: true });
				this.mailboxHub.recordUpdate(recipientPath, notice);
				return;
			}

			const parentNode = this.nodes.get(recipientPath);
			if (!parentNode) return;
			if (parentNode.status === "running" && parentNode.session) {
				try {
					await parentNode.session.steer(envelope);
				} catch {
					// Fall back to queued delivery if steering the parent fails.
					parentNode.pendingMessages.push(envelope);
				}
			} else {
				parentNode.pendingMessages.push(envelope);
			}
			this.mailboxHub.recordUpdate(recipientPath, notice);
		} catch {
			// Delivery errors must never propagate back to overwrite child task state.
		}
	}
}

export { CODEX_V2_TOOL_NAMES };
