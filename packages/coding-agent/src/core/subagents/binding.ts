// Only the exact built-in definition may receive a parent session, never a replacement with the same name.
import type { AgentSession } from "../agent-session.ts";
import type { ToolDefinition } from "../extensions/types.ts";

export const SUBAGENT_TOOL_NAME = "subagent";
export const subagentBindings = new WeakMap<ToolDefinition, (parent: AgentSession) => void>();
