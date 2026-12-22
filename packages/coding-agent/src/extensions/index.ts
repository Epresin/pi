import { codexUiExtension } from "../bundled/codex-ui/index.ts";
import { codexWebExtension } from "../bundled/codex-web/index.ts";
import { openAIContextExtension } from "../bundled/openai-context/index.ts";
import { usageExtension } from "../bundled/usage/index.ts";
import type { InlineExtension } from "../core/extensions/types.ts";
import { DEFAULT_TOOL_NAMES } from "../core/settings-manager.ts";
import { createToolDefinition } from "../core/tools/index.ts";
import codemodeExtension from "./codemode/index.ts";
import llamaExtension from "./llama/index.ts";
import mcpExtension from "./mcp/index.ts";
import subagentExtension from "./subagent.ts";
import taskBashExtension from "./task-bash.ts";
import toolSearchExtension from "./tool-search/index.ts";

/** CLI startup selection, not an allowlist. The registry still checks availability (e.g. Codex OAuth). */
export const CLI_DEFAULT_TOOL_NAMES: readonly string[] = [
	"read",
	"write",
	"edit",
	"bash",
	"codemode",
	"web_run",
	"subagent",
	...DEFAULT_TOOL_NAMES,
];

// Separate extensions so replacing one file tool does not disable the others.
function fileTool(name: "read" | "edit" | "write"): InlineExtension {
	return {
		name,
		builtin: true,
		replaceable: true,
		factory(pi) {
			const tool = createToolDefinition(name, process.cwd(), {
				read: {
					// Settings are bound after extension registration. Read them only for images.
					get autoResizeImages() {
						return pi.getSettings().images?.autoResize;
					},
				},
			});
			pi.registerTool({ ...tool, defaultActive: false });
		},
	};
}

export const builtInExtensions: InlineExtension[] = [
	codexUiExtension,
	openAIContextExtension,
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// An extension with a conflicting tool or command replaces the entire built-in extension.
	usageExtension,
	fileTool("read"),
	fileTool("edit"),
	fileTool("write"),
	{ name: "bash", factory: taskBashExtension, replaceable: true, builtin: true },
	codexWebExtension,
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "subagent", factory: subagentExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
];
