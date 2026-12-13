// Only the built-in subagent definitions opt into a session-owned manager and separate direct execution.
import type { AgentSession, AgentSessionConfig } from "../agent-session.ts";
import type { BackgroundTasks } from "../background-tasks.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { SessionEntry } from "../session-manager.ts";
import type { SubagentManager } from "./manager.ts";

export type SubagentHost = Pick<
	AgentSessionConfig,
	"agentDir" | "cwd" | "customTools" | "allowedToolNames" | "excludedToolNames"
> & {
	session: AgentSession;
	background: BackgroundTasks;
	emitEntry: (entry: SessionEntry) => void;
};

// The loader can replace a built-in by name. Never give the replacement access to the parent session.
export const subagentBindings = new WeakMap<
	ToolDefinition,
	{
		connect: (host: SubagentHost) => SubagentManager;
		model: ToolDefinition;
	}
>();
