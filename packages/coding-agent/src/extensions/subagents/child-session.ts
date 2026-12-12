// Construct or reopen an isolated Pi session and own its extensions through shutdown.
import type { AgentSession, SessionScope } from "../../core/agent-session.ts";
import { emitSessionShutdownEvent } from "../../core/extensions/runner.ts";
import type { ExtensionContext, SessionShutdownEvent } from "../../core/extensions/types.ts";
import { createAgentSession } from "../../core/sdk.ts";
import { type SessionEntry, SessionManager } from "../../core/session-manager.ts";
import { ROOT_AGENT_PATH } from "./agent-path.ts";
import { childConfig } from "./child-config.ts";
import { runInChildSessionContext } from "./child-context.ts";
import {
	positionAtPinnedLeaf,
	readPersistedChildBranch,
	readPinnedChildBranch,
	reopenChildSession,
	resolveSubagentSessionDir,
} from "./persistence.ts";
import type { LiveAgentNode } from "./registry.ts";
import type { CodexSubagentRuntime } from "./runtime.ts";
import { createCodexV2Tools } from "./tools.ts";

// Never put in-memory history in a custom entry: exporting the root must not serialize child sessions.
const memorySessions = new WeakMap<SessionManager, Map<string, SessionManager>>();

export function readChildHistory(node: LiveAgentNode, root: SessionManager): SessionEntry[] {
	if (node.snapshot.memoryId) {
		const manager = memorySessions.get(root)?.get(node.snapshot.memoryId);
		return manager ? readPinnedChildBranch(manager, node.sessionLeafId) : [];
	}
	return readPersistedChildBranch(node.sessionFile, node.sessionLeafId);
}

function childManager(
	node: LiveAgentNode,
	runtime: CodexSubagentRuntime,
	root: SessionManager,
	cwd: string,
	agentDir: string,
) {
	const saved = node.snapshot;
	const rootFile = root.getSessionFile();
	if (!rootFile) {
		let sessions = memorySessions.get(root);
		if (!sessions) {
			sessions = new Map();
			memorySessions.set(root, sessions);
		}
		if (saved.memoryId) {
			const manager = sessions.get(saved.memoryId);
			if (!manager) throw new Error(`In-memory session for ${node.taskName} is unavailable`);
			positionAtPinnedLeaf(manager, saved.sessionLeafId);
			return manager;
		}
		const manager = SessionManager.inMemory(cwd);
		sessions.set(manager.getSessionId(), manager);
		saved.memoryId = manager.getSessionId();
		return manager;
	}

	const sessionDir = resolveSubagentSessionDir({ parentSessionFile: rootFile, cwd, agentDir });
	const parent = runtime.nodes.get(node.parentPath);
	const parentFile =
		node.parentPath !== ROOT_AGENT_PATH && parent?.snapshot.rootSessionFile === rootFile
			? (parent.sessionFile ?? rootFile)
			: rootFile;
	if (!saved.sessionFile) {
		saved.directParentSessionFile = parentFile;
		return SessionManager.create(cwd, sessionDir, { parentSession: parentFile });
	}
	const reopened = reopenChildSession({
		sessionFile: saved.sessionFile,
		savedLeafId: saved.sessionLeafId,
		savedRootSessionFile: saved.rootSessionFile,
		currentRootSessionFile: rootFile,
		remappedParentSessionFile: parentFile,
		cwd,
		sessionDir,
	});
	if (!reopened) throw new Error(`Saved session file for ${node.taskName} no longer exists: ${saved.sessionFile}`);
	if (reopened.cloned) saved.directParentSessionFile = parentFile;
	return reopened.sessionManager;
}

export async function openChildSession(
	runtime: CodexSubagentRuntime,
	node: LiveAgentNode,
	root: SessionScope,
	parent: SessionScope,
	cwd: string,
	model: ExtensionContext["model"],
) {
	const options = await childConfig(root, parent, cwd, node.taskName, node.parentPath, node.mailbox);
	const sessionManager = childManager(node, runtime, root.session.sessionManager, cwd, options.agentDir);
	const { session } = await runInChildSessionContext(() =>
		createAgentSession({
			...options,
			sessionManager,
			model,
			thinkingLevel: node.snapshot.reasoningEffort,
			customTools: [...options.customTools, ...createCodexV2Tools({ runtime, selfPath: node.taskName })],
		}),
	);
	try {
		session.setSessionName(node.taskName);
		await session.bindExtensions({
			onError: (error) => root.session.extensionRunner.emitError(error),
		});
	} catch (error) {
		await closeChildSession(session, { type: "session_shutdown", reason: "quit" });
		throw error;
	}
	node.session = session;
	node.snapshot.rootSessionFile = root.session.sessionFile;
	node.snapshot.sessionFile = session.sessionFile;
	node.snapshot.reasoningEffort = session.thinkingLevel;
	if (session.model) node.snapshot.modelId = `${session.model.provider}/${session.model.id}`;
	node.unsubscribe = session.subscribe((event) => {
		node.mailbox.observe(event);
		if (event.type === "agent_start" && node.turn?.kind === "stopping") {
			// An interrupt can land during async input/auth preflight, before abort() has a run to cancel.
			session.agent.abort();
		}
		if (event.type === "tool_execution_start") {
			node.snapshot.toolUses++;
			node.currentTool = event.toolName;
		} else if (event.type === "tool_execution_end") {
			node.currentTool = undefined;
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			if (node.turn) node.turn.response = event.message;
			const usage = event.message.usage;
			node.snapshot.totalTokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		} else return;
		node.snapshot.updatedAt = Date.now();
		runtime.changed();
	});
}

export async function closeChildSession(session: AgentSession, event: SessionShutdownEvent): Promise<void> {
	try {
		await session.abort();
		await emitSessionShutdownEvent(session.extensionRunner, event);
	} finally {
		session.dispose();
	}
}
