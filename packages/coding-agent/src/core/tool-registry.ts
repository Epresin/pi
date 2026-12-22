// Session tool registrations and the model-facing and callable views of a loadout.

import { isDeepStrictEqual } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { IsProperties, IsSchemaObject } from "typebox/schema";
import type { ExtensionRunner } from "./extensions/runner.ts";
import type { RegisteredTool, ToolDefinition, ToolInfo, ToolLoadout } from "./extensions/types.ts";
import { wrapRegisteredTool } from "./extensions/wrapper.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo } from "./source-info.ts";
import type { NormalizedBuildSystemPromptOptions } from "./system-prompt.ts";

interface SessionTool extends RegisteredTool {
	tool: AgentTool;
	callable: AgentTool;
	available: boolean;
	snippet?: string;
	guidelines?: string[];
	/** Reuse the model schema across turns so argument validation keeps its compiled validator. */
	parameterView?: { descriptions: Record<string, string>; parameters: object };
}

export class SessionToolRegistry {
	private registered = new Map<string, SessionTool>();
	/** All views of the loadout use the same available subset, in registration order. */
	private entries = this.registered;
	private readonly conditional: SessionTool[] = [];
	private checkingAvailability = false;
	private readonly allowed?: (name: string) => boolean;
	private readonly excluded?: (name: string) => boolean;
	private readonly allowlistFiltersMcp: boolean;
	private readonly inherited?: ReadonlyMap<string, ToolInfo>;

	constructor(allowed?: readonly string[], excluded?: readonly string[], inherited?: ReadonlyMap<string, ToolInfo>) {
		if (allowed) this.allowed = createToolNameMatcher(allowed);
		if (excluded) this.excluded = createToolNameMatcher(excluded);
		this.allowlistFiltersMcp = allowed?.length === 0 || !!allowed?.some((entry) => entry.startsWith("mcp__"));
		this.inherited = inherited;
	}

	/** A nonempty allowlist without MCP entries keeps MCP tools registered for codemode and tool_search. */
	isAllowed(name: string): boolean {
		if (this.excluded?.(name)) return false;
		if (this.inherited) return this.inherited.has(name);
		return !this.allowed || this.allowed(name) || (!this.allowlistFiltersMcp && isMcpToolName(name));
	}

	/** Rebuild registrations. Track new bindings when a running prompt needs to refresh its metadata. */
	refresh(
		runner: ExtensionRunner,
		base: ReadonlyMap<string, ToolDefinition>,
		custom: readonly ToolDefinition[],
		mode: "initial" | "dynamic",
		changed?: Set<string>,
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
		this.conditional.length = 0;
		for (const [name, registration] of registrations) {
			if (!this.isAllowed(name)) continue;
			const { definition } = registration;
			// A child must not fall through to a different implementation or gain a wider exposure.
			const inherited = this.inherited?.get(name);
			if (
				inherited &&
				(inherited.sourceInfo.path !== registration.sourceInfo.path ||
					inherited.exposure !== (definition.exposure ?? "direct"))
			)
				continue;
			if (changed && this.getDefinition(name) !== definition) changed.add(name);
			const tool = wrapRegisteredTool(registration, runner);
			const entry: SessionTool = {
				...registration,
				tool,
				available: true,
				callable: definition.nested
					? { ...tool, description: definition.nested.description, parameters: definition.nested.parameters }
					: tool,
				snippet: definition.promptSnippet?.replace(/\s+/g, " ").trim(),
				guidelines: normalizeGuidelines(definition.promptGuidelines),
			};
			entries.set(name, entry);
			if (definition.available) this.conditional.push(entry);
			if (this.allowed) {
				// Naming a tool overrides defaultActive, but not exposure.
				if (this.allowed(name) && isDeclarable(definition)) activate.push(name);
			} else if (mode === "dynamic" && isDefaultActive(definition) && !isDefaultActive(this.getDefinition(name))) {
				// A change from hidden to direct, for example, activates the tool like a new registration.
				activate.push(name);
			}
		}
		this.registered = entries;
		this.entries = entries;
		this.refreshAvailability(runner, changed);
		if (!this.allowed && mode === "initial") {
			// Extension activation follows registration order even for overrides of built-in names.
			for (const { definition } of overrides) {
				if (isDefaultActive(this.getDefinition(definition.name))) activate.push(definition.name);
			}
		}
		return activate;
	}

	/** Recheck only conditional registrations. An unavailable override never reveals the tool it replaced. */
	refreshAvailability(runner: ExtensionRunner, changedBindings?: Set<string>): boolean {
		// An extension may inspect the current loadout from its check or an error handler.
		if (!this.conditional.length || this.checkingAvailability) return false;
		let changed = false;
		this.checkingAvailability = true;
		try {
			for (const entry of this.conditional) {
				const available = checkAvailability(entry, runner);
				if (entry.available === available) continue;
				entry.available = available;
				changedBindings?.add(entry.definition.name);
				changed = true;
			}
		} finally {
			this.checkingAvailability = false;
		}
		if (changed) {
			this.entries = this.conditional.every((entry) => entry.available)
				? this.registered
				: new Map([...this.registered].filter(([, entry]) => entry.available));
		}
		return changed;
	}

	/** Only remember real, selectable tools; an unknown, excluded or hidden name grants nothing. */
	suspendedNames(names: readonly string[]): string[] {
		return this.conditional
			.filter(
				({ available, definition }) =>
					!available && names.includes(definition.name) && this.isActivatable(definition),
			)
			.map(({ definition }) => definition.name);
	}

	getDefinition(name: string): ToolDefinition | undefined {
		return this.registered.get(name)?.definition;
	}

	getDefaultActiveNames(defaults: readonly string[]): string[] {
		const names: string[] = [];
		for (const [name, { definition }] of this.registered) {
			// A selected conditional tool may never have been available to record in the transcript.
			if (isDefaultActive(definition) || (definition.available && defaults.includes(name))) names.push(name);
		}
		return names;
	}

	getAllTools(): ToolInfo[] {
		return Array.from(this.entries.values(), ({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			...(definition.nested ? { nested: definition.nested } : {}),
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
		for (const { callable: tool, definition } of this.entries.values()) {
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
		if (this.inherited && !this.allowed?.(name)) return false;
		if (!this.allowed || this.allowed(name) || !isMcpToolName(name)) return true;
		return (definition.exposure ?? "direct") !== "direct" && this.entries.has("tool_search");
	}

	/** First active tool with guidance wins. Use original declarations, not the agent's annotated schemas. */
	directCallError(name: string, active: readonly AgentTool[], runner: ExtensionRunner): string | undefined {
		const entries = active.flatMap((tool) => this.entries.get(tool.name) ?? []);
		let loadout: ToolLoadout | undefined;
		for (const { definition, sourceInfo } of entries) {
			if (!definition.directCallError) continue;
			loadout ??= this.loadout(entries.map((entry) => entry.tool));
			try {
				const error = definition.directCallError(name, loadout);
				if (error !== undefined) return error;
			} catch (error) {
				runner.emitError({
					extensionPath: sourceInfo.path,
					event: "direct_call_error",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		return undefined;
	}

	private loadout(tools: AgentTool[]): ToolLoadout {
		return {
			declared: tools,
			callable: this.getCallableTools(tools),
			registered: Array.from(this.entries.values(), (entry) => entry.tool),
			getExposure: (name) => this.entries.get(name)?.definition.exposure ?? "direct",
			getNamespace: (name) => this.entries.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => this.entries.get(name)?.guidelines ?? [],
		};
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

		const loadout = this.loadout(tools);
		const descriptions = new Map<string, string>();
		const parameterDescriptions = new Map<string, Record<string, string>>();
		for (const { definition, sourceInfo } of hooks) {
			try {
				const changes = definition.prepareLoadout?.(loadout);
				for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
					descriptions.set(name, description);
				}
				for (const [name, fields] of Object.entries(changes?.parameterDescriptions ?? {})) {
					parameterDescriptions.set(name, { ...parameterDescriptions.get(name), ...fields });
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
			const fields = parameterDescriptions.get(tool.name);
			if (description === undefined && !fields) return tool;
			const parameters = fields ? describeParameters(this.entries.get(tool.name)!, fields) : tool.parameters;
			return { ...tool, description: description ?? tool.description, parameters };
		});
		return { declared, hidden };
	}

	getPromptOptions(
		toolNames: string[],
	): Pick<NormalizedBuildSystemPromptOptions, "selectedTools" | "toolSnippets" | "toolGuidelines" | "skillReaders"> {
		const toolSnippets: Record<string, string> = Object.create(null);
		const toolGuidelines: Record<string, string[]> = Object.create(null);
		const skillReaders: string[] = [];
		for (const [name, { snippet, guidelines, definition }] of this.entries) {
			if (snippet) toolSnippets[name] = snippet;
			if (guidelines) toolGuidelines[name] = guidelines;
			if (definition.readsSkillFiles) skillReaders.push(name);
		}
		return {
			selectedTools: toolNames.filter((name) => this.entries.has(name)),
			toolSnippets,
			toolGuidelines,
			skillReaders,
		};
	}
}

function checkAvailability(entry: SessionTool, runner: ExtensionRunner): boolean {
	try {
		return entry.definition.available!({ modelRegistry: runner.getModelRegistry() });
	} catch (error) {
		runner.emitError({
			extensionPath: entry.sourceInfo.path,
			event: "tool_available",
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

/** Copy only annotated properties. The registered and callable tools keep their original schemas. */
function describeParameters(entry: SessionTool, descriptions: Record<string, string>): object {
	const { parameterView, tool } = entry;
	if (parameterView && isDeepStrictEqual(parameterView.descriptions, descriptions)) return parameterView.parameters;
	const schema = tool.parameters;
	if (!IsProperties(schema)) return schema;
	const properties = { ...schema.properties };
	for (const [key, description] of Object.entries(descriptions)) {
		const field = properties[key];
		if (Object.hasOwn(properties, key) && IsSchemaObject(field)) {
			properties[key] = { ...field, description };
		}
	}
	const parameters = { ...schema, properties };
	entry.parameterView = { descriptions, parameters };
	return parameters;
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
