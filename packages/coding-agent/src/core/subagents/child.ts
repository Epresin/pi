// A child borrows the parent's selected resources, not its conversation or mutable extension instances.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "../agent-session.ts";
import { createEventBus } from "../event-bus.ts";
import { createChildExtension, createExtensionRuntime } from "../extensions/loader.ts";
import type { LoadExtensionsResult } from "../extensions/types.ts";
import type { ResourceLoader } from "../resource-loader.ts";
import { createSubagentSession } from "../sdk.ts";
import { type FileEntry, SessionManager } from "../session-manager.ts";
import { SettingsManager } from "../settings-manager.ts";
import { BUILTIN_PATH_PREFIX } from "../source-info.ts";
import { SUBAGENT_TOOL_NAME, subagentBindings } from "./binding.ts";

export interface Child {
	readonly provider: string;
	readonly model: string;
	readonly thinkingLevel: ThinkingLevel;
	history?: readonly FileEntry[];
}

const extensionPath = `${BUILTIN_PATH_PREFIX}${SUBAGENT_TOOL_NAME}`;

/** Restore a private, appendable copy of the last committed branch without re-selecting a model. */
export async function openChild(
	parent: AgentSession,
	child: Child,
	cwd: string,
	signal: AbortSignal,
): Promise<AgentSession> {
	const model = parent.modelRuntime.getModel(child.provider, child.model);
	if (!model) throw new Error(`Subagent model unavailable: ${child.provider}/${child.model}`);
	const settingsManager = SettingsManager.inMemory(parent.settingsManager.getSettings(), {
		projectTrusted: parent.settingsManager.isProjectTrusted(),
	});
	// SessionManager appends to the supplied array. Failed runs must not modify the saved one.
	const sessionManager = SessionManager.inMemory(cwd, undefined, child.history?.slice());
	const runtime = createExtensionRuntime();
	const extensions: LoadExtensionsResult = { extensions: [], errors: [], runtime };
	const bus = createEventBus();
	const resources = parent.resourceLoader;
	try {
		runtime.flagValues = parent.extensionRunner.getFlagValues();
		for (const source of resources.getExtensions().extensions) {
			const delegation = source.tools.get(SUBAGENT_TOOL_NAME);
			if (source.path === extensionPath || (delegation && subagentBindings.has(delegation.definition))) continue;
			signal.throwIfAborted();
			extensions.extensions.push(await createChildExtension(source, cwd, bus, runtime));
		}
		signal.throwIfAborted();
		const { session } = await createSubagentSession(parent, {
			cwd,
			model,
			thinkingLevel: child.thinkingLevel,
			settingsManager,
			sessionManager,
			resourceLoader: childResources(resources, extensions),
		});
		return session;
	} catch (error) {
		runtime.invalidate();
		signal.throwIfAborted();
		// Preserve the diagnostic for the host, never expose an extension's raw exception as tool output.
		parent.extensionRunner.emitError({
			extensionPath,
			event: "subagent_start",
			error: error instanceof Error ? error.message : String(error),
		});
		throw new Error("Subagent initialization failed.", { cause: error });
	}
}

const instruction =
	"You are a subagent in a separate conversation in the same working directory. Your final answer goes to the parent agent. Finish any work needed for your answer before replying. Remaining background tasks are cancelled when you finish. Tasks from previous runs are no longer active.";

/** Discovery and project trust have already run in the parent. Never install or discover packages on delegation. */
function childResources(parent: ResourceLoader, extensions: LoadExtensionsResult): ResourceLoader {
	return {
		getExtensions: () => extensions,
		getSkills: () => parent.getSkills(),
		getAgentsFiles: () => parent.getAgentsFiles(),
		getSystemPrompt: () => parent.getSystemPrompt(),
		getSystemPromptSource: () => parent.getSystemPromptSource(),
		getAppendSystemPrompt: () => [...parent.getAppendSystemPrompt(), instruction],
		getAppendSystemPromptSources: () => parent.getAppendSystemPromptSources(),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		extendResources() {},
		async reload() {
			throw new Error("Only the parent session can reload resources");
		},
	};
}
