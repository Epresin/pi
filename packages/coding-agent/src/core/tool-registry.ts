// Session tool registrations and the model-facing and callable views of a loadout.

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionRunner } from "./extensions/runner.ts";
import type { RegisteredTool, ToolDefinition, ToolInfo, ToolLoadout } from "./extensions/types.ts";
import { wrapRegisteredTool } from "./extensions/wrapper.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo } from "./source-info.ts";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";

interface SessionTool extends RegisteredTool {
	tool: AgentTool;
	snippet?: string;
	guidelines?: string[];
}

export class SessionToolRegistry {
	private entries = new Map<string, SessionTool>();
	private readonly allowed?: (name: string) => boolean;
	private readonly excluded?: (name: string) => boolean;
	private readonly allowlistFiltersMcp: boolean;

	constructor(allowed?: readonly string[], excluded?: readonly string[]) {
		if (allowed) this.allowed = createToolNameMatcher(allowed);
		if (excluded) this.excluded = createToolNameMatcher(excluded);
		this.allowlistFiltersMcp = allowed?.length === 0 || !!allowed?.some((entry) => entry.startsWith("mcp__"));
	}

	/** A nonempty allowlist without MCP entries keeps MCP tools registered for codemode and tool_search. */
	isAllowed(name: string): boolean {
		if (this.excluded?.(name)) return false;
		return !this.allowed || this.allowed(name) || (!this.allowlistFiltersMcp && isMcpToolName(name));
	}

	/** Rebuild registrations and return the names to activate in addition to the session's selection. */
	refresh(
		runner: ExtensionRunner,
		base: ReadonlyMap<string, ToolDefinition>,
		custom: readonly ToolDefinition[],
		mode: "initial" | "dynamic",
	): string[] {
		const overrides = runner.getAllRegisteredTools();
		for (const definition of custom) {
			overrides.push({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			});
		}

		// Replacing a Map value keeps the first insertion's position. Wrap only the winning definition.
		const registrations = new Map<string, RegisteredTool>();
		for (const [name, definition] of base) {
			registrations.set(name, {
				definition,
				sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
			});
		}
		for (const registration of overrides) registrations.set(registration.definition.name, registration);

		const entries = new Map<string, SessionTool>();
		const activate: string[] = [];
		for (const [name, registration] of registrations) {
			if (!this.isAllowed(name)) continue;
			const { definition } = registration;
			entries.set(name, {
				...registration,
				tool: wrapRegisteredTool(registration, runner),
				snippet: definition.promptSnippet?.replace(/\s+/g, " ").trim(),
				guidelines: normalizeGuidelines(definition.promptGuidelines),
			});
			if (this.allowed) {
				// Naming a tool overrides defaultActive, but not exposure.
				if (this.allowed(name) && isDeclarable(definition)) activate.push(name);
			} else if (mode === "dynamic" && isDefaultActive(definition) && !isDefaultActive(this.getDefinition(name))) {
				// A change from hidden to direct, for example, activates the tool like a new registration.
				activate.push(name);
			}
		}
		this.entries = entries;
		if (!this.allowed && mode === "initial") {
			// Extension activation follows registration order even for overrides of built-in names.
			for (const { definition } of overrides) {
				if (isDefaultActive(this.getDefinition(definition.name))) activate.push(definition.name);
			}
		}
		return activate;
	}

	getDefinition(name: string): ToolDefinition | undefined {
		return this.entries.get(name)?.definition;
	}

	getDefaultActiveNames(): string[] {
		const names: string[] = [];
		for (const [name, { definition }] of this.entries) {
			if (isDefaultActive(definition)) names.push(name);
		}
		return names;
	}

	getAllTools(): ToolInfo[] {
		return Array.from(this.entries.values(), ({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: definition.exposure ?? "direct",
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	/** Active direct tools and every registered codemode or deferred tool, in registry order. */
	getCallableTools(active: readonly AgentTool[]): AgentTool[] {
		const names = new Set(active.map((tool) => tool.name));
		const callable: AgentTool[] = [];
		for (const { tool, definition } of this.entries.values()) {
			const exposure = definition.exposure ?? "direct";
			if (exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && names.has(tool.name))) {
				callable.push(tool);
			}
		}
		return callable;
	}

	/** Unmatched MCP tools kept registered by the allowlist may only be declared through tool_search. */
	private isActivatable(definition: ToolDefinition): boolean {
		if (definition.exposure === "hidden") return false;
		const { name } = definition;
		if (!this.allowed || this.allowed(name) || !isMcpToolName(name)) return true;
		return (definition.exposure ?? "direct") !== "direct" && this.entries.has("tool_search");
	}

	/** Keep active tools in their current order and append newly active ones to avoid prompt churn (#11495). */
	prepareLoadout(
		toolNames: string[],
		active: readonly AgentTool[],
		runner: ExtensionRunner,
	): { declared: AgentTool[]; hidden: ReadonlySet<string> } {
		const requested = new Set(toolNames);
		const kept = active.map((tool) => tool.name).filter((name) => requested.has(name));
		const tools: AgentTool[] = [];
		const hooks: SessionTool[] = [];
		for (const name of new Set([...kept, ...requested])) {
			const entry = this.entries.get(name);
			if (!entry || !this.isActivatable(entry.definition)) continue;
			tools.push(entry.tool);
			if (entry.definition.prepareLoadout) hooks.push(entry);
		}
		const hidden = new Set<string>();
		if (hooks.length === 0) return { declared: tools, hidden };

		const loadout: ToolLoadout = {
			declared: tools,
			callable: this.getCallableTools(tools),
			registered: Array.from(this.entries.values(), (entry) => entry.tool),
			getExposure: (name) => this.getDefinition(name)?.exposure ?? "direct",
			getNamespace: (name) => this.getDefinition(name)?.namespace,
			getPromptGuidelines: (name) => this.entries.get(name)?.guidelines ?? [],
		};
		const descriptions = new Map<string, string>();
		for (const { definition, sourceInfo } of hooks) {
			try {
				const changes = definition.prepareLoadout?.(loadout);
				for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
					descriptions.set(name, description);
				}
				for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
			} catch (error) {
				runner.emitError({
					extensionPath: sourceInfo.path,
					event: "prepare_loadout",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		const declared = tools.map((tool) => {
			const description = descriptions.get(tool.name);
			return description === undefined ? tool : { ...tool, description };
		});
		return { declared, hidden };
	}

	getPromptOptions(
		toolNames: string[],
	): Pick<NormalizedBuildSystemPromptOptions, "selectedTools" | "toolSnippets" | "toolGuidelines"> {
		const toolSnippets: Record<string, string> = Object.create(null);
		const toolGuidelines: Record<string, string[]> = Object.create(null);
		for (const [name, { snippet, guidelines }] of this.entries) {
			if (snippet) toolSnippets[name] = snippet;
			if (guidelines) toolGuidelines[name] = guidelines;
		}
		return { selectedTools: toolNames.filter((name) => this.entries.has(name)), toolSnippets, toolGuidelines };
	}
}

function isDeclarable(definition: ToolDefinition): boolean {
	const exposure = definition.exposure ?? "direct";
	return exposure === "direct" || exposure === "model-only";
}

function isDefaultActive(definition: ToolDefinition | undefined): boolean {
	return !!definition && isDeclarable(definition) && definition.defaultActive !== false;
}

function normalizeGuidelines(guidelines: string[] | undefined): string[] | undefined {
	if (!guidelines?.length) return undefined;
	const unique = new Set<string>();
	for (const rule of guidelines) {
		const normalized = rule.trim();
		if (normalized) unique.add(normalized);
	}
	return unique.size > 0 ? [...unique] : undefined;
}
