// Recreate the parent's resources and restrictions, not its active conversation or extension instances.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import { DefaultResourceLoader } from "../resource-loader.ts";
import { createSubagentSession } from "../sdk.ts";
import type { SessionManager } from "../session-manager.ts";
import { DEFAULT_TOOL_NAMES, InMemorySettingsStorage, SettingsManager } from "../settings-manager.ts";
import type { SubagentHost } from "./binding.ts";

function childTools(host: SubagentHost) {
	const active = new Set(host.session.getActiveToolNames());
	const excluded = new Set([...(host.excludedToolNames ?? []), "agent", "agent_control"]);
	for (const name of DEFAULT_TOOL_NAMES) if (!active.has(name)) excluded.add(name);
	for (const tool of host.session.getAllTools()) {
		if ((tool.exposure === "direct" || tool.exposure === "model-only") && !active.has(tool.name))
			excluded.add(tool.name);
	}
	return {
		tools: host.allowedToolNames ?? Array.from(active, (name) => `+${name}`),
		excludeTools: [...excluded],
	};
}

export async function openChild(
	host: SubagentHost,
	sessionManager: SessionManager,
	name: string,
	model: Model<Api>,
	thinkingLevel: ThinkingLevel,
	signal: AbortSignal,
) {
	const parent = host.session;
	const settings = parent.settingsManager;
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () => JSON.stringify(settings.getGlobalSettings()));
	storage.withLock("project", () => JSON.stringify(settings.getProjectSettings()));
	const settingsManager = SettingsManager.fromStorage(storage, { projectTrusted: settings.isProjectTrusted() });
	const options = parent.resourceLoader.getChildOptions?.();
	const agentDir = host.agentDir ?? options?.agentDir ?? getAgentDir();
	const resourceLoader = new DefaultResourceLoader({
		...(options ?? { noExtensions: true, noSkills: true, noContextFiles: true }),
		cwd: host.cwd,
		agentDir,
		settingsManager,
		disabledBuiltinExtensions: [...(options?.disabledBuiltinExtensions ?? []), "subagents"],
		noPromptTemplates: true,
		noThemes: true,
		appendSystemPromptOverride: (items) => [
			...(options?.appendSystemPromptOverride?.(items) ?? items),
			`You are subagent ${name} working in an independent conversation. Your final answer goes to the calling agent.`,
		],
	});
	await resourceLoader.reload();
	const extensions = resourceLoader.getExtensions();
	try {
		signal.throwIfAborted();
		if (extensions.errors.length) throw new Error(extensions.errors.map((e) => `${e.path}: ${e.error}`).join("\n"));
		settingsManager.applyOverrides(settings.getSettings());
		for (const [key, value] of parent.extensionRunner.getFlagValues()) extensions.runtime.flagValues.set(key, value);
		const { session } = await createSubagentSession({
			...childTools(host),
			cwd: host.cwd,
			agentDir,
			model,
			thinkingLevel,
			modelRuntime: parent.modelRuntime,
			resourceLoader,
			settingsManager,
			sessionManager,
			customTools: host.customTools,
		});
		return session;
	} catch (error) {
		extensions.runtime.invalidate();
		throw error;
	}
}
