import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";

/** When a model-issued tool call may continue as a session task. Nested calls always wait. */
export type BackgroundPolicy =
	| { mode: "disabled" }
	/** Wait for completion unless the caller supplies `yield_time_ms`. */
	| { mode: "manual" }
	/** Return a task handle immediately. */
	| { mode: "always" }
	/** Wait up to `yieldMs`, optionally allowing the caller to change that wait. */
	| { mode: "auto"; yieldMs: number; allowOverride: boolean };

type RunBackgroundTool = (
	yieldMs: number,
	toolCallId: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback | undefined,
) => Promise<AgentToolResult<unknown>>;

/** Initial wait shared by the built-in shell and script tools. */
export const DEFAULT_YIELD_MS = 10_000;

const MAX_YIELD_MS = 30_000;
const MAX_REQUESTED_MS = 2_147_483_647;

// Follow the host running Pi, not the command, shell name or working directory. WSL is Linux.
function minimumYieldMs(): number {
	return process.platform === "win32" ? 10_000 : 3_000;
}

// Grammar tools send a description without the JSON parameter schema. Both formats see this once.
function describeYieldTime(defaultWait: number | undefined): string {
	const omission =
		defaultWait === undefined
			? "Omit to wait for completion."
			: `Omit for ordinary calls (default ${defaultWait} ms).`;
	return `\`yield_time_ms\`: Maximum foreground wait before continuing in the background. ${omission} Calls that finish sooner return immediately. Positive values are clamped to ${minimumYieldMs()}-${MAX_YIELD_MS} ms; 0 yields immediately. Does not change the execution timeout.`;
}

/** JavaScript extensions can supply arbitrary declarations. A tool must opt in, even when replacing a built-in. */
export function normalizeBackgroundPolicy(policy?: unknown): BackgroundPolicy {
	if (policy === undefined) return { mode: "disabled" };
	if (!isArgumentObject(policy)) throw new Error("background must be a policy object");
	switch (policy.mode) {
		case "disabled":
		case "manual":
		case "always":
			return { mode: policy.mode };
		case "auto": {
			const yieldMs = normalizeYieldMs(policy.yieldMs, "background.yieldMs");
			if (typeof policy.allowOverride !== "boolean") throw new Error("background.allowOverride must be a boolean");
			return { mode: "auto", yieldMs, allowOverride: policy.allowOverride };
		}
		default:
			throw new Error("background.mode must be disabled, manual, always or auto");
	}
}

/** Check both extension registrations and SDK tools before adapting their model schema. */
export function validateBackgroundTool(
	tool: Pick<AgentTool, "name" | "parameters" | "executionMode">,
	policy: BackgroundPolicy,
): void {
	if (policy.mode === "disabled") return;
	if (tool.executionMode === "sequential") {
		throw new Error(`Tool "${tool.name}" cannot combine sequential execution with background tasks`);
	}
	const schema = tool.parameters;
	if (
		!isArgumentObject(schema) ||
		schema.type !== "object" ||
		(schema.properties !== undefined && !isArgumentObject(schema.properties)) ||
		(schema.required !== undefined && !Array.isArray(schema.required))
	) {
		throw new Error(`Tool "${tool.name}" requires an object parameter schema for background tasks`);
	}
	if (
		(schema.properties && Object.hasOwn(schema.properties, "yield_time_ms")) ||
		schema.required?.includes("yield_time_ms")
	) {
		throw new Error(`Tool "${tool.name}" already declares the reserved background parameter yield_time_ms`);
	}
}

function normalizeYieldMs(value: unknown, field = "yield_time_ms"): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_REQUESTED_MS) {
		throw new Error(`${field} must be a non-negative integer up to ${MAX_REQUESTED_MS}`);
	}
	return value === 0 ? 0 : Math.min(MAX_YIELD_MS, Math.max(minimumYieldMs(), value));
}

function isArgumentObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectOverride(args: unknown, message = "yield_time_ms is not supported for this call"): void {
	if (isArgumentObject(args) && Object.hasOwn(args, "yield_time_ms")) {
		throw new Error(message);
	}
}

const NESTED_YIELD_ERROR =
	"yield_time_ms is only supported on top-level calls. For scripts, set it on the outer codemode call or in the first-line // @options: object.";

/** Keep the original schema for scripts. Open schemas must not forward a hand-written override. */
export function asNestedTool(tool: AgentTool, policy: BackgroundPolicy): AgentTool {
	if (policy.mode === "disabled") return tool;
	return {
		...tool,
		prepareArguments(args) {
			rejectOverride(args, NESTED_YIELD_ERROR);
			return tool.prepareArguments ? tool.prepareArguments(args) : args;
		},
		async execute(id, args, signal, onUpdate) {
			rejectOverride(args, NESTED_YIELD_ERROR);
			return tool.execute(id, args, signal, onUpdate);
		},
	};
}

/** Adapt only the model's declaration. `run` schedules the original tool with its own arguments. */
export function withBackgroundPolicy(tool: AgentTool, policy: BackgroundPolicy, run: RunBackgroundTool): AgentTool {
	if (policy.mode === "disabled") return tool;
	const defaultWait = policy.mode === "always" ? 0 : policy.mode === "auto" ? policy.yieldMs : undefined;
	const overridable = policy.mode === "manual" || (policy.mode === "auto" && policy.allowOverride);
	validateBackgroundTool(tool, policy);
	const schema = tool.parameters as { properties?: Record<string, unknown> };
	return {
		...tool,
		description: overridable
			? `${tool.description.trimEnd()}\n\n${describeYieldTime(defaultWait)}`
			: tool.description,
		parameters: overridable
			? {
					...schema,
					properties: {
						...schema.properties,
						yield_time_ms: { type: "integer", minimum: 0, maximum: MAX_YIELD_MS },
					},
				}
			: tool.parameters,
		prepareArguments(args) {
			if (!overridable) rejectOverride(args);
			return prepareArguments(tool, args);
		},
		async execute(id, args, signal, onUpdate) {
			if (!isArgumentObject(args)) throw new Error(`Expected object arguments for tool "${tool.name}"`);
			if (!overridable) rejectOverride(args);
			const { yield_time_ms, ...params } = args;
			const wait = yield_time_ms ?? defaultWait;
			if (wait === undefined) return tool.execute(id, params, signal, onUpdate);
			// A tool_call handler can change the arguments after schema validation.
			return run(normalizeYieldMs(wait), id, params, signal, onUpdate);
		},
	};
}

/** Keep the control field out of tool-specific shims and check it before pi-schema can truncate fractions. */
function prepareArguments(tool: AgentTool, args: unknown): unknown {
	let override: unknown;
	let input = args;
	if (isArgumentObject(args) && Object.hasOwn(args, "yield_time_ms")) {
		const { yield_time_ms, ...rest } = args;
		override = yield_time_ms;
		input = rest;
	}
	const prepared = tool.prepareArguments ? tool.prepareArguments(input) : input;
	if (!isArgumentObject(prepared)) return prepared;
	// Grammar tools may lift the override out of their single string argument.
	if (Object.hasOwn(prepared, "yield_time_ms")) {
		if (override != null) throw new Error("Specify yield_time_ms only once");
		override = prepared.yield_time_ms;
	}
	// Strict providers send null for omitted optional parameters.
	if (override == null) return prepared;
	return { ...prepared, yield_time_ms: normalizeYieldMs(override) };
}
