/**
 * Adapters that give a pi-agent-core `Agent` MCP tools and a codemode tool, using
 * `@earendil-works/pi-mcp` and `@earendil-works/pi-codemode`. See main.ts for how they fit together.
 */

import {
	type Agent,
	type AgentTool,
	type AgentToolCallOutcome,
	type AgentToolResult,
	runToolCall,
	type ToolExecution,
} from "@earendil-works/pi-agent-core";
import type { ImageContent, JsonObject, JsonValue, TextContent } from "@earendil-works/pi-ai";
import {
	type CodemodeJsonSchema,
	CodemodeSandbox,
	type CodemodeTool,
	renderDeclarations,
} from "@earendil-works/pi-codemode";
import { type McpClient, toLlmContent } from "@earendil-works/pi-mcp";
import { obj, str } from "@earendil-works/pi-schema";

/** Provider tool names are limited to 64 characters of `[A-Za-z0-9_-]`. */
function toToolName(prefix: string, name: string): string {
	return `${prefix}_${name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

function textOf(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/**
 * One `AgentTool` per tool of a connected MCP server, named `<prefix>_<tool>`. Tools with an MCP
 * output schema declare it as `outputSchema` and return `structuredContent`, which codemode scripts
 * receive instead of the text.
 */
export async function createMcpTools(client: McpClient, prefix: string): Promise<AgentTool[]> {
	const tools = await client.listTools();
	return tools.map(
		(tool): AgentTool => ({
			name: toToolName(prefix, tool.name),
			label: tool.title ?? tool.name,
			description: tool.description ?? tool.title ?? `MCP tool ${tool.name}`,
			// Providers require an object schema, and some reject one without `properties`.
			parameters: {
				...tool.inputSchema,
				type: "object",
				properties: tool.inputSchema.properties ?? {},
			},
			outputSchema: tool.outputSchema,
			execute: async (params, ctx) => {
				const result = await client.callTool(tool.name, params as Record<string, unknown>, {
					signal: ctx.execution.signal,
					onProgress: (progress) => {
						const text = progress.message ?? `Progress ${progress.progress}`;
						ctx.execution.update({ content: [{ type: "text", text }], details: undefined });
					},
				});
				const content = toLlmContent(result);
				if (result.isError && content.length === 0) {
					content.push({ type: "text", text: `MCP tool ${tool.name} failed` });
				}
				return {
					content,
					details: undefined,
					structuredContent: result.structuredContent as JsonValue | undefined,
					// MCP reports tool failures in the result instead of as a protocol error.
					isError: result.isError === true,
				};
			},
		}),
	);
}

type NestedToolRunner = (
	name: string,
	args: unknown,
	signal: AbortSignal,
	parent?: ToolExecution,
) => Promise<AgentToolCallOutcome>;

/**
 * Run a tool call on behalf of another tool through the agent's pipeline: argument validation and
 * the agent's `beforeToolCall`/`afterToolCall` hooks apply as for calls the model makes.
 */
export function createNestedToolRunner(agent: Agent): NestedToolRunner {
	let nextId = 1;
	return (name, args, signal, parent) => {
		const assistantMessage = agent.state.messages.findLast((message) => message.role === "assistant");
		if (assistantMessage?.role !== "assistant") throw new Error("Nested tool calls need an assistant message");
		const tools = agent.state.tools;
		return runToolCall(
			{ type: "toolCall", id: `nested-${nextId++}`, name, arguments: (args ?? {}) as JsonObject },
			{
				tools,
				assistantMessage,
				context: { messages: agent.state.messages, tools },
				beforeToolCall: agent.beforeToolCall,
				afterToolCall: agent.afterToolCall,
				signal,
				parent,
			},
		);
	};
}

export const CODEMODE_TOOL_NAME = "codemode";

const codemodeParameters = obj(
	{ code: str({ description: "JavaScript source. Top-level await and return work." }) },
	// Open, as the tool accepted extra arguments before it moved from TypeBox.
	{ open: true },
);

/**
 * A tool that runs model-written JavaScript in the codemode sandbox, where `tools.<name>(args)`
 * calls `tools`. Nested results stay out of the model context; only the script's output and
 * return value come back.
 */
export function createCodemodeTool(
	tools: readonly AgentTool[],
	runTool: NestedToolRunner,
): AgentTool<typeof codemodeParameters> {
	const callable = tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
	// Only declaration rendering runs without a parent. Each sandbox captures its own execution.
	function sandboxTools(parent?: ToolExecution): CodemodeTool[] {
		return callable.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.parameters as CodemodeJsonSchema,
			// What the script receives: the structured result if the tool declares one, else its text.
			outputSchema: (tool.outputSchema as CodemodeJsonSchema | undefined) ?? { type: "string" },
			execute: async (args, { signal }) => {
				const outcome = await runTool(tool.name, args, signal, parent);
				if (tool.outputSchema && outcome.result.structuredContent !== undefined) {
					return outcome.result.structuredContent;
				}
				const text = textOf(outcome.result);
				if (outcome.isError) throw new Error(text || `Tool ${tool.name} failed`);
				return text;
			},
		}));
	}

	return {
		name: CODEMODE_TOOL_NAME,
		label: "Codemode",
		description: [
			"Run JavaScript that calls other tools, to chain calls, run them in parallel, or filter large results.",
			"The code is the body of an async function. There is no Node, file system, network, or timers.",
			"Call tools as `await tools.<name>(args)`. Output with `text(value)` or `console.log()`, or `return` a value.",
			"Only the output and the return value reach you, not the results of the tool calls.",
			"",
			"```ts",
			renderDeclarations({ tools: sandboxTools() }),
			"```",
		].join("\n"),
		parameters: codemodeParameters,
		execute: async (params, ctx) => {
			const sandbox = new CodemodeSandbox({ tools: sandboxTools(ctx.execution), timeoutMs: 120_000 });
			try {
				const result = await sandbox.execute(params.code, { signal: ctx.execution.signal });
				// Items from text(), console.*, and image(), in order. They have pi-ai's content shapes.
				const content: (TextContent | ImageContent)[] = [...result.output];
				if (result.ok && result.value !== undefined) {
					const value = typeof result.value === "string" ? result.value : JSON.stringify(result.value);
					content.push({ type: "text", text: value });
				}
				if (!result.ok) {
					content.push({ type: "text", text: `Script failed: ${result.error.stack ?? result.error.message}` });
				}
				return { content, details: { calls: result.calls }, isError: !result.ok };
			} finally {
				await sandbox.close();
			}
		},
	};
}
