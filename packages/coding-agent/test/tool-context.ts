/** Exercise a tool definition with mock session services and a real, scoped execution. */
import { type AgentToolResult, type DirectToolOptions, executeToolDirect } from "@earendil-works/pi-agent-core";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";

export function executeWithContext<Params, Details>(
	tool: {
		name: string;
		execute(params: Params, ctx: ExtensionToolContext<Details>): Promise<AgentToolResult<Details>>;
	},
	params: NoInfer<Params>,
	ctx: Omit<ExtensionToolContext, "execution">,
	options?: DirectToolOptions<NoInfer<Details>>,
): Promise<AgentToolResult<Details>> {
	return executeToolDirect<Params, Details>(
		{
			name: tool.name,
			execute: (input, { execution }) => tool.execute(input, { ...ctx, execution }),
		},
		params,
		options,
	);
}
