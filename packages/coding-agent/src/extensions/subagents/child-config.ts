// Rebuild child services from the live session policy, never from conversation history.
import { getAgentDir } from "../../config.ts";
import type { SessionScope } from "../../core/agent-session.ts";
import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { DefaultResourceLoader } from "../../core/resource-loader.ts";
import { DEFAULT_TOOL_NAMES, InMemorySettingsStorage, SettingsManager } from "../../core/settings-manager.ts";
import { runInChildSessionContext } from "./child-context.ts";
import { buildSubagentSystemAddendum } from "./envelope.ts";
import type { AgentMailbox } from "./mailbox.ts";
import { CODEX_V2_TOOL_NAMES } from "./tools.ts";

/** Keep exclusions and MCP patterns, including tools registered after session_start. */
function childTools(parent: SessionScope) {
	const active = new Set(parent.session.getActiveToolNames());
	const excluded = new Set(parent.excludedToolNames);
	for (const name of DEFAULT_TOOL_NAMES) {
		if (!active.has(name)) excluded.add(name);
	}
	for (const tool of parent.session.getAllTools()) {
		if ((tool.exposure === "direct" || tool.exposure === "model-only") && !active.has(tool.name)) {
			excluded.add(tool.name);
		}
	}
	return {
		tools: parent.allowedToolNames ?? Array.from(active, (name) => `+${name}`),
		excludeTools: [...excluded],
	};
}

export async function childConfig(
	root: SessionScope,
	parent: SessionScope,
	cwd: string,
	path: string,
	parentPath: string,
	mailbox: AgentMailbox,
) {
	const settings = parent.session.settingsManager;
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify(settings.getGlobalSettings()));
	storage.withLock("project", () => JSON.stringify(settings.getProjectSettings()));
	const settingsManager = SettingsManager.fromStorage(storage, { projectTrusted: settings.isProjectTrusted() });
	const options = root.session.resourceLoader.getChildOptions?.();
	const agentDir = root.agentDir ?? options?.agentDir ?? getAgentDir();
	// Use the root factory list even for descendants: a parent's identity and mailbox hooks
	// belong to that parent only. A custom SDK loader must opt in to disk discovery.
	const base = options ?? {
		cwd,
		agentDir,
		noExtensions: true,
		noSkills: true,
		noContextFiles: true,
	};
	const addendum = buildSubagentSystemAddendum(path, parentPath);
	const deliveries: ExtensionFactory = (pi) => {
		pi.on("turn_end", (event) => mailbox.propose(event, true));
		pi.on("agent_before_settle", (event) => mailbox.propose(event, true));
	};
	const resourceLoader = new DefaultResourceLoader({
		...base,
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [...(base.extensionFactories ?? []), deliveries],
		noPromptTemplates: true,
		noThemes: true,
		appendSystemPromptOverride: (items) => [...(base.appendSystemPromptOverride?.(items) ?? items), addendum],
	});
	const tools = childTools(parent);
	await runInChildSessionContext(() => resourceLoader.reload());
	settingsManager.applyOverrides(settings.getSettings());
	const extensions = resourceLoader.getExtensions();
	if (extensions.errors.length) throw new Error(extensions.errors.map((e) => `${e.path}: ${e.error}`).join("\n"));
	for (const [name, value] of root.session.extensionRunner.getFlagValues())
		extensions.runtime.flagValues.set(name, value);
	const scopedNames = new Set<string>(CODEX_V2_TOOL_NAMES);
	return {
		...tools,
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		modelRuntime: parent.session.modelRuntime,
		customTools: root.customTools?.filter((tool) => !scopedNames.has(tool.name)) ?? [],
	};
}
