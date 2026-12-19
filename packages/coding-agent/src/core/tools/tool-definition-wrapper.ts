/** Bind session tools and standalone TypeBox tools to the same AgentTool execution contract. */
import type { AgentTool, AgentToolContext, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Static, TSchema } from "typebox";
import type { ExtensionToolContext, ToolDefinition } from "../extensions/types.ts";

/** Standalone built-ins can also be registered as extensions, where session services are available. */
export type BuiltinToolContext<TDetails = unknown> = AgentToolContext<TDetails> &
	Partial<Omit<ExtensionToolContext<TDetails>, "execution">>;

export type BuiltinToolDefinition<TParams extends TSchema, TDetails, TState = unknown> = ToolDefinition<
	TParams,
	TDetails,
	TState,
	BuiltinToolContext<TDetails>
>;

/** Use TypeBox's exact Static type even for schemas outside pi-schema's supported TypeBox subset. */
export type TypeBoxAgentTool<TParams extends TSchema = TSchema, TDetails = any> = Omit<
	AgentTool<TParams, TDetails>,
	"prepareArguments" | "execute"
> & {
	prepareArguments?: (args: unknown) => Static<TParams>;
	execute: (params: Static<TParams>, ctx: AgentToolContext<TDetails>) => Promise<AgentToolResult<TDetails>>;
};

export type ToolContextFactory<TDetails> = (
	execution: AgentToolContext<TDetails>["execution"],
) => ExtensionToolContext<TDetails>;

/** Session definitions need a factory; standalone built-ins accept the core context directly. */
export function wrapToolDefinition<TDetails>(
	...binding:
		| [BuiltinToolDefinition<any, TDetails, any>]
		| [ToolDefinition<any, TDetails>, ToolContextFactory<TDetails>]
): AgentTool<any, TDetails> {
	const [definition] = binding;
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		outputSchema: definition.outputSchema,
		constrainedSampling: definition.constrainedSampling,
		prepareArguments: definition.prepareArguments,
		executionMode: definition.executionMode,
		execute: (params, ctx) =>
			binding.length === 1 ? binding[0].execute(params, ctx) : binding[0].execute(params, binding[1](ctx.execution)),
	};
}

/** Wrap multiple ToolDefinitions into AgentTools for the core runtime. */
export function wrapToolDefinitions<TDetails>(
	definitions: ToolDefinition<any, TDetails>[],
	createContext: ToolContextFactory<TDetails>,
): AgentTool<any, TDetails>[] {
	return definitions.map((definition) => wrapToolDefinition(definition, createContext));
}

/** Adapt a plain SDK override without passing session services to its implementation. */
export function createToolDefinitionFromAgentTool(tool: AgentTool<any>): ToolDefinition<any, unknown> {
	return {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		outputSchema: tool.outputSchema,
		constrainedSampling: tool.constrainedSampling,
		prepareArguments: tool.prepareArguments,
		executionMode: tool.executionMode,
		execute: async (params, { execution }) => tool.execute(params, { execution }),
	};
}
