/**
 * Session controls and explicitly installed tools. `tools` selects registered
 * names, not factories. This example makes no model calls.
 */

import {
	createAgentSession,
	createFindToolDefinition,
	createReadToolDefinition,
	defineTool,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

const cwd = process.cwd();
const { session } = await createAgentSession({
	cwd,
	customTools: [defineTool(createReadToolDefinition(cwd)), defineTool(createFindToolDefinition(cwd))],
	tools: ["wait", "cancel", "read", "find"],
	sessionManager: SessionManager.inMemory(cwd),
});

try {
	console.log("Declared to the model:", session.getActiveToolNames());
	// Session controls are model-only, not methods on a script's tools object.
	console.log("Callable by other tools:", session.getCallableToolNames());
} finally {
	session.dispose();
}
