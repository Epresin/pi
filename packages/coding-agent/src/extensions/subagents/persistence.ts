/**
 * Branch-scoped persistence for Codex V2 subagent nodes.
 *
 * Each durable subagent persists its own Pi session file inside `<sessionDir>/subagents/`
 * so `/resume` stays clean with only top-level sessions while keeping full child history.
 * Whenever a node starts or settles, a compact snapshot is appended to `/root`'s current
 * session branch via `appendEntry`, recording `rootSessionFile` so `/reload` of nested
 * descendants does not falsely trigger a copy, while an actual `/fork` of `/root` clones
 * the child history cleanly into a new session file owned by the forked root.
 */

import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { convertToLlm } from "../../core/messages.ts";
import { type ReadonlySessionManager, type SessionEntry, SessionManager } from "../../core/session-manager.ts";
import { isMailboxNotice, type MailboxNotice } from "./mailbox.ts";

export const SUBAGENTS_DIR_NAME = "subagents";

/**
 * Resolve the dedicated `<sessionDir>/subagents` directory for child session files.
 * Avoids nesting `subagents/subagents` when grandchildren are spawned from a child session.
 */
export function resolveSubagentSessionDir(params: {
	baseSessionDir?: string;
	parentSessionFile?: string;
	cwd: string;
	agentDir: string;
}): string {
	const fromParent = params.parentSessionFile ? dirname(params.parentSessionFile) : undefined;
	let targetDir: string;
	if (fromParent) {
		targetDir = basename(fromParent) === SUBAGENTS_DIR_NAME ? fromParent : join(fromParent, SUBAGENTS_DIR_NAME);
	} else {
		const base =
			params.baseSessionDir ??
			join(
				resolve(params.agentDir),
				"sessions",
				`--${resolve(params.cwd)
					.replace(/^[/\\]/, "")
					.replace(/[/\\:]/g, "-")}--`,
			);
		targetDir = basename(base) === SUBAGENTS_DIR_NAME ? base : join(base, SUBAGENTS_DIR_NAME);
	}
	if (!existsSync(targetDir)) {
		mkdirSync(targetDir, { recursive: true });
	}
	return targetDir;
}

function cloneBranchMessages(source: SessionManager, target: SessionManager): void {
	const { messages } = source.buildSessionContext();
	for (const msg of messages) {
		if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
			for (const item of convertToLlm([msg])) target.appendMessage(item);
		} else {
			target.appendMessage(msg);
		}
	}
}

export const NODE_ENTRY_TYPE = "codex-subagents:node";

export type AgentNodeStatus = "running" | "completed" | "errored" | "interrupted";

/** Codex V2 `AgentStatus` JSON wire shape. */
export type CodexAgentStatusWire =
	| "pending_init"
	| "running"
	| "interrupted"
	| "shutdown"
	| "not_found"
	| { completed: string | null }
	| { errored: string };

export function toCodexAgentStatusWire(
	status: AgentNodeStatus,
	lastError?: string,
	options?: { initializing?: boolean },
): CodexAgentStatusWire {
	if (options?.initializing) {
		return "pending_init";
	}
	switch (status) {
		case "running":
			return "running";
		case "interrupted":
			return "interrupted";
		case "completed":
			// Omit verbose reply text in list/status responses (full FINAL_ANSWER goes via mailbox).
			return { completed: null };
		case "errored":
			return { errored: (lastError ?? "unknown error").slice(0, 240) };
	}
}

export interface PersistedAgentNode {
	taskName: string;
	parentPath: string;
	status: AgentNodeStatus;
	modelId?: string;
	reasoningEffort?: ThinkingLevel;
	pending?: readonly MailboxNotice[];
	memoryId?: string;
	sessionFile?: string;
	/** Child session leaf ID pinned at snapshot time for `/tree` and `/fork` isolation. */
	sessionLeafId?: string | null;
	/** Root session file that owns this child snapshot (detects `/fork` of `/root`). */
	rootSessionFile?: string;
	/** Direct parent session file (used for `/resume` nesting). */
	directParentSessionFile?: string;
	lastSummary?: string;
	lastError?: string;
	startedAt: number;
	updatedAt: number;
	toolUses: number;
	totalTokens: number;
}

function isPersistedAgentNode(data: unknown): data is PersistedAgentNode {
	if (!data || typeof data !== "object") return false;
	const d = data as Record<string, unknown>;
	return (
		typeof d.taskName === "string" &&
		typeof d.parentPath === "string" &&
		(d.status === "running" || d.status === "interrupted" || d.status === "completed" || d.status === "errored") &&
		(d.pending === undefined || (Array.isArray(d.pending) && d.pending.every(isMailboxNotice))) &&
		(d.memoryId === undefined || typeof d.memoryId === "string") &&
		typeof d.toolUses === "number" &&
		typeof d.totalTokens === "number" &&
		typeof d.startedAt === "number" &&
		typeof d.updatedAt === "number"
	);
}

/**
 * Reconstruct the latest persisted snapshot per canonical `taskName` along
 * the active branch of the root session.
 */
export function loadPersistedNodesFromBranch(sessionManager: ReadonlySessionManager): Map<string, PersistedAgentNode> {
	const result = new Map<string, PersistedAgentNode>();
	const entries = sessionManager.getBranch();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== NODE_ENTRY_TYPE) continue;
		if (!isPersistedAgentNode(entry.data)) continue;
		result.set(entry.data.taskName, entry.data);
	}
	return result;
}

/**
 * Position a reopened `SessionManager` at the exact leaf pinned in a branch
 * snapshot (`undefined` = legacy snapshot without leaf pinning; `null` = empty
 * root before any entries).
 */
export function positionAtPinnedLeaf(sessionManager: SessionManager, savedLeafId: string | null | undefined): boolean {
	if (savedLeafId === undefined) return false;
	if (savedLeafId === null) {
		if (sessionManager.getLeafId() !== null) {
			sessionManager.resetLeaf();
			return true;
		}
		return false;
	}
	if (sessionManager.getLeafId() === savedLeafId) {
		return false;
	}
	if (!sessionManager.getEntry(savedLeafId)) {
		throw new Error(`The saved subagent branch no longer exists: ${savedLeafId}`);
	}
	sessionManager.branch(savedLeafId);
	return true;
}

/**
 * Reopen a persisted subagent session file safely.
 *
 * - Same root session (including grandchildren after `/reload` or `/tree`
 *   branch switch): reopens the child tree and repositions its leaf pointer to
 *   `savedLeafId` so sibling branches never leak history into each other, and
 *   future writes branch cleanly off the pinned leaf.
 * - Different root session (after `/fork` on `/root`): positions the source at
 *   `savedLeafId` before cloning into a fresh child session file attached to
 *   the new root tree (`remappedParentSessionFile ?? currentRootSessionFile`).
 */
export function reopenChildSession(params: {
	sessionFile: string;
	savedLeafId?: string | null;
	savedRootSessionFile: string | undefined;
	currentRootSessionFile: string | undefined;
	remappedParentSessionFile?: string;
	cwd: string;
	sessionDir: string | undefined;
}): { sessionManager: SessionManager; cloned: boolean; branched: boolean } | undefined {
	const {
		sessionFile,
		savedLeafId,
		savedRootSessionFile,
		currentRootSessionFile,
		remappedParentSessionFile,
		cwd,
		sessionDir,
	} = params;
	let resolvedFile = sessionFile;
	if (!existsSync(resolvedFile)) {
		const migratedCandidate = join(dirname(sessionFile), SUBAGENTS_DIR_NAME, basename(sessionFile));
		if (existsSync(migratedCandidate)) {
			resolvedFile = migratedCandidate;
		} else {
			return undefined;
		}
	}

	const opened = SessionManager.open(resolvedFile, sessionDir);
	const branched = positionAtPinnedLeaf(opened, savedLeafId);

	const sameRoot =
		savedRootSessionFile === undefined ||
		currentRootSessionFile === undefined ||
		savedRootSessionFile === currentRootSessionFile;

	if (sameRoot) {
		return { sessionManager: opened, cloned: false, branched };
	}

	const cloned = SessionManager.create(cwd, sessionDir, {
		parentSession: remappedParentSessionFile ?? currentRootSessionFile,
	});
	cloneBranchMessages(opened, cloned);
	return { sessionManager: cloned, cloned: true, branched };
}

/** Read the full branch without moving the manager's current leaf. */
export function readPinnedChildBranch(manager: ReadonlySessionManager, savedLeafId?: string | null): SessionEntry[] {
	if (savedLeafId === null) return [];
	if (savedLeafId !== undefined && !manager.getEntry(savedLeafId)) {
		throw new Error(`The saved subagent branch no longer exists: ${savedLeafId}`);
	}
	return manager.getBranch(savedLeafId);
}

/** Read the saved child branch, including messages before compaction. */
export function readPersistedChildBranch(sessionFile: string | undefined, savedLeafId?: string | null): SessionEntry[] {
	if (!sessionFile) return [];
	let resolvedFile = sessionFile;
	if (!existsSync(resolvedFile)) {
		const migratedCandidate = join(dirname(sessionFile), SUBAGENTS_DIR_NAME, basename(sessionFile));
		if (!existsSync(migratedCandidate)) return [];
		resolvedFile = migratedCandidate;
	}
	return readPinnedChildBranch(SessionManager.open(resolvedFile), savedLeafId);
}
