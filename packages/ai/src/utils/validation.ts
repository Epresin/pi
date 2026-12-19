import { type CoercingValidator, compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { Tool, ToolCall } from "../types.ts";

// One compiled validator per schema object: tool schemas are long-lived, so the WeakMap drops entries with their tools.
const validatorCache = new WeakMap<object, CoercingValidator>();

function getValidator(schema: Tool["parameters"]): CoercingValidator {
	const cached = validatorCache.get(schema);
	if (cached) {
		return cached;
	}
	// A $ref that names nothing (a dangling definition in an MCP server's schema) rejects only values at its place,
	// instead of making every call of the tool fail.
	const validator = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" });
	validatorCache.set(schema, validator);
	return validator;
}

/** A pi-schema error path (a JSON Pointer) as the dotted path the model sees: `/edits/0/oldText` -> `edits.0.oldText`. */
function formatValidationPath(pointer: string): string {
	if (pointer === "") return "root";
	return pointer
		.slice(1)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
		.join(".");
}

function brief(text: string, limit: number): string {
	// A cut in the middle of a UTF-16 pair must not leave a lone high surrogate in a tool result.
	return text.length <= limit ? text : `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

// Tool schemas can come from MCP. Describe only the immediate shape, never expand references.
function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function argumentType(schema: unknown, depth: number): string {
	if (!isSchemaObject(schema)) return "unknown";
	if (depth < 3) {
		if (schema.type === "array" && schema.items) return `${argumentType(schema.items, depth + 1)}[]`;
		if (isSchemaObject(schema.properties)) return `{ ${parameterList(schema, schema.properties, depth + 1)} }`;
	}
	if (Array.isArray(schema.type))
		return brief(
			schema.type
				.slice(0, 7)
				.filter((t) => typeof t === "string")
				.join(" | "),
			80,
		);
	return typeof schema.type === "string" ? brief(schema.type, 80) : "unknown";
}

function argumentName(key: string): string {
	return /^[\w$]+$/.test(key) ? key : JSON.stringify(key);
}

function parameterList(schema: Record<string, unknown>, properties: Record<string, unknown>, depth: number): string {
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const params: string[] = [];
	for (const key of Object.keys(properties)) {
		if (params.length === 10) {
			params.push("…");
			break;
		}
		params.push(`${argumentName(key)}${required.has(key) ? "" : "?"}: ${argumentType(properties[key], depth)}`);
	}
	return brief(params.join(", "), 320);
}

function expectedArguments(tool: Tool): string {
	const schema = tool.parameters;
	const args =
		isSchemaObject(schema) && isSchemaObject(schema.properties)
			? parameterList(schema, schema.properties, 0)
			: argumentType(schema, 0);
	return `Expected: ${tool.name}(${args})`;
}

/**
 * Finds a tool by name and validates the tool call arguments against its JSON Schema
 * @param tools Array of tool definitions
 * @param toolCall The tool call from the LLM
 * @returns The validated arguments
 * @throws Error if tool is not found or validation fails
 */
export function validateToolCall(tools: Tool[], toolCall: ToolCall): any {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		throw new Error(`Tool "${toolCall.name}" not found`);
	}
	return validateToolArguments(tool, toolCall);
}

/**
 * Validates tool call arguments against the tool's JSON Schema (any JSON Schema: pi-schema's builders, TypeBox, plain
 * objects). The arguments are coerced first (pi-schema's `parse()`): models often send `"42"` for a number, a single
 * value for an array, or `null` for an omitted optional property.
 * @param tool The tool definition with its JSON Schema
 * @param toolCall The tool call from the LLM
 * @returns The validated (and potentially coerced) arguments
 * @throws Error with formatted message if validation fails
 */
export function validateToolArguments(tool: Tool, toolCall: ToolCall): any {
	if (toolCall.argumentsError) {
		// The parse diagnostic also carries the original JSON for the transcript. Don't replay it.
		const reason = toolCall.argumentsError.split("\n", 1)[0];
		throw new Error(
			`Invalid arguments for tool "${toolCall.name}": ${brief(reason, 200)}\n${expectedArguments(tool)}`,
		);
	}
	// A copy, so tools that modify their arguments never modify the tool call in the transcript.
	const result = getValidator(tool.parameters).parse(structuredClone(toolCall.arguments));
	if (result.ok) {
		return result.value;
	}

	const errors = result.errors
		.slice(0, 4)
		.map((error) => `  - ${brief(formatValidationPath(error.path), 80)}: ${brief(error.message, 320)}`);
	if (result.errors.length > errors.length) errors.push(`  - ${result.errors.length - errors.length} more errors`);
	// A permissive schema reports a missing path but not the misspelled key that caused it.
	const schema = tool.parameters;
	if (
		isSchemaObject(schema) &&
		isSchemaObject(schema.properties) &&
		schema.additionalProperties !== false &&
		result.errors.some((e) => e.keyword === "required")
	) {
		const properties = schema.properties;
		const extra = Object.keys(toolCall.arguments).filter((key) => !Object.hasOwn(properties, key));
		if (extra.length) errors.push(`  - Unlisted arguments: ${brief(extra.map(argumentName).join(", "), 100)}`);
	}
	throw new Error(`Validation failed for tool "${toolCall.name}":\n${errors.join("\n")}\n${expectedArguments(tool)}`);
}
