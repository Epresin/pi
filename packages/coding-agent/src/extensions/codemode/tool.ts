/**
 * The `codemode` tool: the model writes JavaScript that calls other tools. Scripts use `tools`,
 * `ALL_TOOLS`, `text()`, `image()`, `exit()`, `store()`/`load()`, `console.*`, and `return <value>`,
 * may start with a `// @options:` line, and reach the model catalog, classifiers, and image models
 * through `models.*`. Results start with a "Script completed" or "Script failed" header.
 *
 * Scripts can call the agent loop's nested tools: active `direct` tools and every `codemode` or
 * `deferred` tool, also one registered while the script runs under a pending namespace
 * (`pi.registerPendingNamespace()`): such a call waits for the namespace's tools. Nested calls run
 * through the agent loop's tool pipeline (`ctx.executeTool`), so validation, `tool_call`/`tool_result`
 * hooks, and permission checks apply exactly as for direct calls. Only the script's output reaches the model; nested results do not.
 *
 * Nested results are handed to the script as follows:
 * - A tool that declares `outputSchema` resolves to its `structuredContent`, also for error
 *   results that carry one.
 * - Any other tool resolves to its text content as one string.
 * - A failed, blocked, or invalid call rejects with an Error carrying the tool's error text.
 *
 * A script that fails returns a normal error result that keeps its partial output, followed by
 * "Script error:" and the error. `store(key, value)` and `load(key)` keep JSON values across
 * calls; successful scripts append their writes to the session as `codemode-store` custom entries,
 * so each branch sees the values written on its own path.
 */

import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CodemodeJsonSchema, CodemodeTool } from "@earendil-works/pi-codemode";
import { describeToolOutput, schemaToType, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import {
	CODEMODE_DESCRIPTION,
	codemodeMember,
	codemodeSection,
	type DiscoveryNamespace,
} from "@earendil-works/pi-codemode/discovery";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode/source";
import { type Static, Type } from "typebox";
import { IsProperties, IsRequired, IsSchemaObject } from "typebox/schema";
import { getDocsPath } from "../../config.ts";
import type { PendingNamespace, ToolInfo, ToolLoadout, ToolLoadoutChanges } from "../../core/extensions/types.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { TASK_INITIAL_WAIT_MS } from "../../core/tasks/runtime.ts";
import {
	type BuiltinToolDefinition,
	type TypeBoxAgentTool,
	wrapToolDefinition,
} from "../../core/tools/tool-definition-wrapper.ts";
import { loadCodemodeExecutor } from "./execute.lazy.ts";
import { codemodeRenderers } from "./renderer.ts";

export const CODEMODE_TOOL_NAME = "codemode";
export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;

/** Custom entry type holding one script's `store()` writes: {@link CodemodeStoreEntryData}. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}

/** The part of the model registry that scripts reach through `models`. */
export type CodemodeModelRuntime = Pick<
	ModelRegistry,
	"getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "classify" | "generateImages"
>;

export interface CodemodeToolOptions {
	/** One lookup at script start and again when discovery sees newly registered tools. */
	getToolMetadata?: () => ReadonlyMap<string, ToolInfo>;
	/**
	 * Namespaces whose tools are still coming (`pi.getPendingNamespaces()`). A script may call their tools before they
	 * are registered, and its lookups that name one wait for it. Without it, no namespace is pending.
	 */
	getPendingNamespaces?: () => readonly PendingNamespace[];
	/**
	 * Expose the `models` namespace to scripts, backed by the session's model registry
	 * (`ctx.modelRegistry`). Without it, `models` is not declared.
	 */
	models?: boolean;
	/**
	 * Persists `store()` writes as a session custom entry. Without it, writes last only for the
	 * current script; `load()` still reads entries already on the branch.
	 */
	appendEntry?: (customType: string, data: CodemodeStoreEntryData) => void;
	/** How the tool presents the loadout while active (the `codemode.mode` setting). Default: `on`. */
	getMode?: () => CodemodeMode;
	/**
	 * The direct tools active when the last `codemode` section was written. Mode `only` hides only these, since the
	 * section lists no other (a direct MCP server connecting meanwhile, a tool activated during a run). Unset or
	 * undefined: every active direct tool.
	 */
	getListedTools?: () => ReadonlySet<string> | undefined;
}

const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

export const codemodeSchema = Type.Object(
	{ code: Type.String({ description: "Raw JavaScript source." }) },
	{ additionalProperties: false },
);

export type CodemodeToolInput = Static<typeof codemodeSchema>;

export type CodemodeNestedCallStatus = "running" | "ok" | "error" | "cancelled";

export interface CodemodeNestedCall {
	/** Tool call id of the nested call, `<codemode call id>/<n>`. */
	id: string;
	name: string;
	/** Compact JSON of the arguments, truncated for display. */
	args: string;
	status: CodemodeNestedCallStatus;
	durationMs?: number;
	/** Error text, truncated for display. */
	error?: string;
	/** Cost in USD of a `models.*` call that reported usage. */
	cost?: number;
}

export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	/** Temp file with the full text output, when the output was truncated. */
	fullOutputPath?: string;
}

export const codemodeToolSystemPromptContribution = {
	snippet: "Run JavaScript that calls other tools",
	guidelines: [
		"Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
	],
} as const;

/** The reference for scripts: globals, tool results, `store()`, the `models` API, and limits. */
export const CODEMODE_DOCS_PATH = join(getDocsPath(), "codemode.md");

/** The fixed part of the description; the details live in {@link CODEMODE_DOCS_PATH}. */
function describeScripts(models: boolean): string {
	const description = `${CODEMODE_DESCRIPTION}
Optional first line: \`// @options: {"max_output_tokens": ${DEFAULT_MAX_OUTPUT_TOKENS}}\`. If still running after ${TASK_INITIAL_WAIT_MS / 1000} seconds, the script continues in the background.
Tool calls inside a script always wait for their final results and cannot run independently in the background.`;
	const reference = `When a script does not work as described: ${CODEMODE_DOCS_PATH}.`;
	return models
		? `${description}\n\`models\`: classifiers and image generation, described in the same file. ${reference}`
		: `${description}\n${reference}`;
}

/**
 * What a script sees of a tool: its description followed by its prompt guidelines, which the system
 * prompt only has for declared tools. Tools without an output schema resolve to their text output.
 */
export function toCodemodeDeclaration(
	tool: Pick<AgentTool, "name" | "description" | "parameters" | "outputSchema"> & Pick<ToolInfo, "nested">,
	guidelines: readonly string[] = [],
): Omit<CodemodeTool, "execute"> {
	// The prompt gets registry metadata; script discovery already gets the callable definition.
	const { description, parameters } = tool.nested ?? tool;
	const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
	return {
		name: tool.name,
		description: bullets.length > 0 ? `${description.trim()}\n\n${bullets.join("\n")}` : description,
		inputSchema: parameters as CodemodeJsonSchema,
		outputSchema: (tool.outputSchema as CodemodeJsonSchema | undefined) ?? TEXT_OUTPUT_SCHEMA,
	};
}

/** Tools a script may call: every given tool except the codemode tool itself. */
export function getCodemodeCallableTools(tools: readonly AgentTool<any>[]): AgentTool<any>[] {
	return tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
}

/**
 * The `codemode` prompt section: the namespaces of the tools scripts can call, one line each, and the names of the
 * other tools, with declarations within `budget` (estimated tokens). It lists the tools without `direct` exposure;
 * with mode `only` also the active `direct` tools, with their declarations whatever the budget, since requests leave
 * those out. Deferred tools are not named, but their namespaces are listed. Listed tools carry their prompt
 * guidelines, which the system prompt only has for declared tools. Listing by exposure, not by the active set, keeps
 * the section unchanged when `tool_search` loads a tool. Pending namespaces are listed too, as connecting while none
 * of their tools are listed.
 */
export function createCodemodeSection(
	tools: readonly ToolInfo[],
	pending: readonly PendingNamespace[],
	active: ReadonlySet<string>,
	mode: CodemodeMode,
	budget: number,
): string | undefined {
	const hidden = (tool: ToolInfo) => mode === "only" && tool.exposure === "direct" && active.has(tool.name);
	const listed = tools.filter((tool) => tool.exposure === "codemode" || tool.exposure === "deferred" || hidden(tool));
	const namespaces = new Map<string, DiscoveryNamespace>(
		listed.flatMap((tool) => (tool.namespace ? [[tool.namespace.name, tool.namespace] as const] : [])),
	);
	for (const { namespace } of pending) {
		namespaces.set(namespace.name, { ...(namespaces.get(namespace.name) ?? namespace), pending: true });
	}
	return codemodeSection(
		{
			tools: listed
				.filter((tool) => tool.exposure !== "deferred")
				.map((tool) => ({
					...toCodemodeDeclaration(tool, tool.promptGuidelines),
					namespace: tool.namespace?.name,
				})),
			namespaces: [...namespaces.values()],
		},
		budget,
		new Set(listed.filter(hidden).map((tool) => tool.name)),
	);
}

const NOT_IN_SCRIPTS = "Not available in codemode scripts.";

interface ScriptArguments {
	args: string;
	note?: string;
	parameterDescriptions?: Record<string, string>;
}

/** Mark omitted parameters individually. Other changes need the script signature. */
function scriptArguments(tool: AgentTool, nested: AgentTool): ScriptArguments {
	if (tool === nested) return { args: "args" };
	const direct = tool.parameters;
	const script = nested.parameters;
	let parameterDescriptions: Record<string, string> | undefined;
	// The registry also accepts plain JSON Schema, without TypeBox's hidden kind markers.
	if (IsProperties(direct) && IsProperties(script)) {
		const names = Object.keys(script.properties);
		const omitted = Object.keys(direct.properties).filter((key) => !Object.hasOwn(script.properties, key));
		const fields: Record<string, string> = Object.create(null);
		for (const key of omitted) {
			const field = direct.properties[key];
			if (!IsSchemaObject(field)) continue;
			const { description } = field as { description?: unknown };
			const prefix = typeof description === "string" ? description.trimEnd() : "";
			fields[key] = prefix ? `${prefix} ${NOT_IN_SCRIPTS}` : NOT_IN_SCRIPTS;
			parameterDescriptions = fields;
		}
		const required = IsRequired(direct) ? direct.required : [];
		const scriptRequired = IsRequired(script) ? script.required : [];
		// Boolean schemas have no description to annotate. Keep the script signature in that case.
		if (
			omitted.every((key) => Object.hasOwn(fields, key)) &&
			names.every(
				(key) =>
					isDeepStrictEqual(direct.properties[key], script.properties[key]) &&
					required.includes(key) === scriptRequired.includes(key),
			)
		) {
			const args = names.length === 1 && toCodemodeIdentifier(names[0]) === names[0] ? `{ ${names[0]} }` : "args";
			return { args, parameterDescriptions };
		}
	} else if (isDeepStrictEqual(direct, script)) return { args: "args" };
	const type = schemaToType(script as CodemodeJsonSchema, { maxChars: 256 });
	const note =
		type === "unknown" || type.includes("\n")
			? `Script arguments: \`await api(${JSON.stringify(tool.name)})\`.`
			: `Script arguments: \`${type}\`.`;
	return { args: "args", note, parameterDescriptions };
}

/** Annotate only model-facing declarations. In `only` mode the section already has the hidden tools' script signatures. */
function prepareCodemodeLoadout(loadout: ToolLoadout, options: CodemodeToolOptions): ToolLoadoutChanges {
	const mode = options.getMode?.() ?? SETTINGS_DEFAULTS.codemode.mode;
	const callable = new Map(getCodemodeCallableTools(loadout.callable).map((tool) => [tool.name, tool]));
	const listed = mode === "only" ? options.getListedTools?.() : undefined;
	const hiddenDeclarations: string[] = [];
	const descriptions: Record<string, string> = Object.create(null);
	const parameterDescriptions: Record<string, Record<string, string>> = Object.create(null);
	let ids: Set<string> | undefined;
	for (const tool of loadout.declared) {
		const nested = callable.get(tool.name);
		const prefixText = `${tool.description.trim()}\n\n`;
		if (!nested) {
			const note =
				tool.name === CODEMODE_TOOL_NAME ? "Codemode: Scripts cannot call codemode itself." : NOT_IN_SCRIPTS;
			descriptions[tool.name] = prefixText + note;
			continue;
		}
		if (mode === "only" && loadout.getExposure(tool.name) === "direct" && (listed?.has(tool.name) ?? true)) {
			hiddenDeclarations.push(tool.name);
			continue;
		}
		const output = describeToolOutput(tool.name, toCodemodeDeclaration(nested).outputSchema);

		// A separate script declaration can share the direct schema but still have its own dotted alias.
		let name = toCodemodeIdentifier(tool.name);
		const namespace = tool !== nested ? loadout.getNamespace(tool.name) : undefined;
		if (namespace) {
			ids ??= new Set(Array.from(callable.keys(), toCodemodeIdentifier));
			const prefix = toCodemodeIdentifier(namespace.name);
			const member = codemodeMember(prefix, name, ids);
			if (member) name = `${prefix}.${member}`;
		}
		const { args, note, parameterDescriptions: fields } = scriptArguments(tool, nested);
		if (fields) parameterDescriptions[tool.name] = fields;
		descriptions[tool.name] =
			`${prefixText}Codemode: \`tools.${name}(${args})\` resolves to ${output ?? "text"}.${note ? ` ${note}` : ""}`;
	}
	return { descriptions, parameterDescriptions, hiddenDeclarations };
}

/**
 * What the model's direct call of a tool only scripts reach gets: models make it, since the `codemode` section names
 * those tools, and "Tool X not found" leaves them retrying blind. An active tool is left out: in a sequential batch,
 * a call after the one that activated it (`tool_search`) misses it, and the next turn has it.
 */
function directCallError(name: string, loadout: ToolLoadout): string | undefined {
	if (loadout.declared.some((tool) => tool.name === name)) return undefined;
	const id = toCodemodeIdentifier(name);
	// The sandbox keeps the first binding when tool names normalize to the same identifier.
	if (loadout.callable.find((tool) => toCodemodeIdentifier(tool.name) === id)?.name !== name) return undefined;
	return `Tool ${name} is not available as a direct tool call: call it from a ${CODEMODE_TOOL_NAME} script, as \`await tools.${id}(args)\``;
}

export function createCodemodeToolDefinition(
	options: CodemodeToolOptions = {},
): BuiltinToolDefinition<typeof codemodeSchema, unknown> {
	return {
		name: CODEMODE_TOOL_NAME,
		label: CODEMODE_TOOL_NAME,
		description: describeScripts(options.models === true),
		promptSnippet: codemodeToolSystemPromptContribution.snippet,
		promptGuidelines: [...codemodeToolSystemPromptContribution.guidelines],
		parameters: codemodeSchema,
		// Scripts must not start other scripts.
		exposure: "model-only",
		prepareLoadout: (loadout) => prepareCodemodeLoadout(loadout, options),
		directCallError,
		// A script waits for the tools it calls through pending namespaces itself, so nothing has to be registered
		// before it starts.
		reachesTools: () => [],
		// Capable models write the script as raw text instead of a JSON-escaped string.
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		// The sandbox (worker, QuickJS wasm) loads on the first call, not at startup.
		execute: async (params, ctx) => (await loadCodemodeExecutor()).executeCodemode(params, ctx, options),
		...codemodeRenderers,
	};
}

/** Create the codemode tool as an AgentTool. The script can call whatever tools the agent loop provides. */
export function createCodemodeTool(options: CodemodeToolOptions = {}): TypeBoxAgentTool<typeof codemodeSchema> {
	const definition = createCodemodeToolDefinition(options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, { promptSnippet: definition.promptSnippet, promptGuidelines: definition.promptGuidelines });
	return tool;
}
