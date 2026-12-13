// Parent entries pin a child leaf, never a live runtime or a second copy of the transcript.
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { SessionManager } from "../session-manager.ts";
import type { SubagentHost } from "./binding.ts";
import { parseSubagentEffort } from "./model-tiers.ts";

export const AGENT_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const RECORD = "subagent-session";

export interface SubagentInfo {
	name: string;
	modelId: string;
	reasoningEffort: ThinkingLevel;
	status: "running" | "completed" | "interrupted" | "errored";
	startedAt: number;
	updatedAt: number;
	toolUses: number;
	currentTool?: string;
	lastError?: string;
	lastSummary?: string;
}

export interface AgentRecord extends SubagentInfo {
	userStopped?: boolean;
	owner?: string;
	childId?: string;
	file?: string;
	leaf?: string;
}

// --no-session children survive a resource reload, but never leave the parent manager's lifetime.
const memory = new WeakMap<SessionManager, Map<string, SessionManager>>();

function isRecord(value: unknown): value is AgentRecord {
	if (!value || typeof value !== "object") return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.name === "string" &&
		AGENT_NAME.test(entry.name) &&
		typeof entry.modelId === "string" &&
		typeof entry.reasoningEffort === "string" &&
		parseSubagentEffort(entry.reasoningEffort) === entry.reasoningEffort &&
		(entry.status === "running" ||
			entry.status === "completed" ||
			entry.status === "interrupted" ||
			entry.status === "errored") &&
		typeof entry.startedAt === "number" &&
		typeof entry.updatedAt === "number" &&
		typeof entry.toolUses === "number" &&
		(entry.userStopped === undefined || typeof entry.userStopped === "boolean") &&
		[entry.childId, entry.owner, entry.leaf, entry.lastError, entry.lastSummary].every(
			(v) => v === undefined || typeof v === "string",
		) &&
		(entry.file === undefined || (typeof entry.file === "string" && /^[\w.-]+\.jsonl$/.test(entry.file)))
	);
}

export function loadRecords(root: SessionManager): Map<string, AgentRecord> {
	const records = new Map<string, AgentRecord>();
	for (const entry of root.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== RECORD || !isRecord(entry.data)) continue;
		const record = { ...entry.data, currentTool: undefined };
		if (record.status === "running") record.status = "interrupted";
		records.set(record.name, record);
	}
	return records;
}

export function checkpoint(host: SubagentHost, record: AgentRecord, manager?: SessionManager): void {
	const root = host.session.sessionManager;
	if (manager?.getLeafId() && (!manager.isPersisted() || existsSync(manager.getSessionFile()!))) {
		record.owner = root.getSessionId();
		record.childId = manager.getSessionId();
		record.leaf = manager.getLeafId()!;
		record.file = manager.isPersisted() ? basename(manager.getSessionFile()!) : undefined;
	}
	const id = root.appendCustomEntry(RECORD, { ...record });
	host.emitEntry(root.getEntry(id)!);
}

function reopen(root: SessionManager, record: AgentRecord): SessionManager {
	const parentFile = root.getSessionFile();
	let child: SessionManager | undefined;
	if (parentFile && record.file) {
		const dir = join(dirname(parentFile), "subagents");
		const path = join(dir, record.file);
		if (existsSync(path)) child = SessionManager.open(path, dir);
	} else if (!parentFile && record.childId) child = memory.get(root)?.get(record.childId);
	if (!child || child.getSessionId() !== record.childId || !record.leaf || !child.getEntry(record.leaf)) {
		throw new Error(`Saved session for agent ${record.name} is unavailable.`);
	}
	return child;
}

export function readHistory(root: SessionManager, record: AgentRecord) {
	return record.childId ? reopen(root, record).getBranch(record.leaf) : [];
}

export function openHistory(host: SubagentHost, record: AgentRecord): SessionManager {
	const root = host.session.sessionManager;
	if (record.childId) {
		const child = reopen(root, record);
		// A parent fork must not write to the original child's file. A tree move needs only a leaf pin.
		if (child.isPersisted() && record.owner !== root.getSessionId()) child.createBranchedSession(record.leaf!);
		else child.branch(record.leaf!);
		return child;
	}
	const parentSession = root.getSessionFile();
	if (parentSession)
		return SessionManager.create(host.cwd, join(dirname(parentSession), "subagents"), { parentSession });
	let children = memory.get(root);
	if (!children) {
		children = new Map();
		memory.set(root, children);
	}
	const child = SessionManager.inMemory(host.cwd);
	children.set(child.getSessionId(), child);
	return child;
}
