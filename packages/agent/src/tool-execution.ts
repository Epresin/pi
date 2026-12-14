/** Shared execution pipeline for model calls, programmatic calls and nested tools. */
import { type AssistantMessage, type ToolResultMessage, validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentEventSink } from "./agent-loop.ts";
import { AgentHostError, type CommitMessage, finishMessage } from "./message-commit.ts";
import type {
	AgentContext,
	AgentLoopConfig,
	AgentTool,
	AgentToolCall,
	AgentToolCallOutcome,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolExecution,
	ToolExecutionPhase,
} from "./types.ts";

/** Hooks apply to individual calls regardless of how they are scheduled. */
export type ToolCallHooks = Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall">;

type ToolUpdateSink = (partialResult: AgentToolCallOutcome["result"]) => Promise<void> | void;

/** Options for {@link runToolCall}. */
export interface RunToolCallOptions extends ToolCallHooks {
	/** Resolve against this loadout, which may differ from the tools declared to the model. */
	tools: Readonly<NonNullable<AgentContext["tools"]>>;
	assistantMessage: AssistantMessage;
	context: AgentContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
	/** The calling execution, or just its ids for callers outside the pipeline. Never parse provider ids. */
	parent?: { readonly toolCallId: string; readonly rootToolCallId: string; readonly token?: symbol };
}

/**
 * Validate, authorize, execute and finalize one call without emitting events or writing messages.
 * Tool failures, blocked calls and pre-dispatch cancellation return error outcomes. Callers that
 * make nested calls supply their execution as parent and choose the effective signal explicitly.
 */
export async function runToolCall(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const prepared = await prepare(toolCall, options);
	return prepared.kind === "immediate" ? prepared.outcome : dispatch(prepared, options);
}

/** Options for a trusted SDK call outside the validation and hook pipeline. */
export interface DirectToolOptions<TDetails> {
	toolCallId?: string;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<TDetails>;
}

interface ExecutableTool<Params, Details> {
	name: string;
	execute: (params: Params, ctx: AgentToolContext<Details>) => Promise<AgentToolResult<Details>>;
}

/**
 * Execute a tool directly with typed parameters and a fresh execution. Unlike runToolCall, this
 * skips preparation, validation and hooks, and rejects if the tool throws. Use only for trusted input.
 */
export async function executeToolDirect<Params, Details>(
	tool: ExecutableTool<Params, Details>,
	params: NoInfer<Params>,
	options: DirectToolOptions<NoInfer<Details>> = {},
): Promise<AgentToolResult<Details>> {
	const state: ExecutionState = { phase: "prepared" };
	const identity = { id: options.toolCallId ?? crypto.randomUUID(), name: tool.name };
	const execution = executionView(identity, params, Date.now(), state, options);
	const outcome = await invoke(tool, params, execution, state, options.onUpdate);
	if (outcome.kind === "threw") {
		state.phase = "failed";
		throw outcome.error;
	}
	state.phase = outcome.isError ? "failed" : "completed";
	return outcome.result;
}

type Preparation = { kind: "immediate"; outcome: AgentToolCallOutcome } | PreparedCall;

interface PreparedCall {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool;
	execution: AgentToolContext["execution"];
	state: ExecutionState;
}

/** Only the pipeline writes this state. Retaining the view must not pin the agent, hooks or transcript. */
interface ExecutionState {
	phase: ToolExecutionPhase;
	durationMs?: number;
	sink?: ToolUpdateSink;
	updates?: Set<Promise<void>>;
	updateFailure?: { error: unknown };
}

function executionView(
	toolCall: Pick<AgentToolCall, "id" | "name">,
	args: unknown,
	startedAt: number,
	state: ExecutionState,
	{ signal, parent, onUpdate }: Pick<RunToolCallOptions, "signal" | "parent" | "onUpdate">,
): AgentToolContext["execution"] {
	// Freeze the view, not the validated args: beforeToolCall may change those in place.
	return Object.freeze({
		token: Symbol("pi.tool.execution"),
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		rootToolCallId: parent?.rootToolCallId ?? toolCall.id,
		parentToolCallId: parent?.toolCallId,
		parentToken: parent?.token,
		signal,
		args,
		startedAt,
		hasUpdateListener: onUpdate !== undefined,
		update(partial: AgentToolResult<unknown>) {
			if (state.phase !== "running") return;
			try {
				const pending = state.sink?.(partial);
				if (pending) trackUpdate(state, pending);
			} catch (error) {
				// Do not let the tool catch or reclassify a failure of its observer.
				state.updateFailure ??= { error };
			}
		},
		get phase() {
			return state.phase;
		},
		get durationMs() {
			return state.durationMs;
		},
	});
}

// A listener may reject long before the tool finishes. Observe failures immediately and keep
// only in-flight callbacks, not the entire progress history of a long-running command.
function trackUpdate(state: ExecutionState, pending: Promise<void>): void {
	state.updates ??= new Set();
	const updates = state.updates;
	const done = () => {
		updates.delete(pending);
	};
	updates.add(pending);
	void Promise.resolve(pending).then(done, (error: unknown) => {
		state.updateFailure ??= { error };
		done();
	});
}

function errorResult(error: unknown): AgentToolResult<unknown> {
	return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: {} };
}

function failed(toolCall: AgentToolCall, error: unknown): AgentToolCallOutcome {
	return { toolCall, result: errorResult(error), isError: true };
}

async function prepare(toolCall: AgentToolCall, options: RunToolCallOptions): Promise<Preparation> {
	const { signal, context, assistantMessage } = options;
	// Even skipped calls receive a result, so the transcript always pairs calls and results (#9986).
	if (signal?.aborted) return { kind: "immediate", outcome: failed(toolCall, "Operation aborted") };
	const tool = options.tools.find((candidate) => candidate.name === toolCall.name);
	if (!tool) return { kind: "immediate", outcome: failed(toolCall, `Tool ${toolCall.name} not found`) };

	const startedAt = Date.now();
	const state: ExecutionState = { phase: "preparing" };
	try {
		const input = tool.prepareArguments ? tool.prepareArguments(toolCall.arguments) : toolCall.arguments;
		const args: unknown = validateToolArguments(
			tool,
			input === toolCall.arguments ? toolCall : { ...toolCall, arguments: input as AgentToolCall["arguments"] },
		);
		const execution = executionView(toolCall, args, startedAt, state, options);
		if (options.beforeToolCall) {
			const decision = await options.beforeToolCall(
				{ execution, assistantMessage, toolCall, args, context },
				signal,
			);
			if (signal?.aborted) {
				state.phase = "aborted";
				return { kind: "immediate", outcome: failed(toolCall, "Operation aborted") };
			}
			if (decision?.block) {
				state.phase = "failed";
				const outcome = failed(toolCall, decision.reason || "Tool execution was blocked");
				if (decision.terminate === true) outcome.result.terminate = true;
				return { kind: "immediate", outcome };
			}
		}
		state.phase = "prepared";
		return { kind: "prepared", toolCall, tool, execution, state };
	} catch (error) {
		state.phase = signal?.aborted ? "aborted" : "failed";
		return { kind: "immediate", outcome: failed(toolCall, error) };
	}
}

async function dispatch(call: PreparedCall, options: RunToolCallOptions): Promise<AgentToolCallOutcome> {
	const { tool, toolCall, execution, state } = call;
	const { signal, args } = execution;
	// Another call's preflight can cancel the whole batch after this one was approved.
	if (signal?.aborted) {
		state.phase = "aborted";
		return failed(toolCall, "Operation aborted");
	}

	const body = await invoke(tool, args, execution, state, options.onUpdate);
	const result = body.kind === "threw" ? errorResult(body.error) : body.result;
	const outcome = await finalize(call, result, body.isError, options);
	state.phase = outcome.isError ? "failed" : "completed";
	return outcome;
}

type BodyOutcome<Details> =
	| { kind: "returned"; result: AgentToolResult<Details>; isError: boolean }
	| { kind: "threw"; error: unknown; isError: true };

/** Run only the body. Both entry points use the same clock and update lifetime. */
async function invoke<Params, Details>(
	tool: ExecutableTool<Params, Details>,
	params: Params,
	execution: AgentToolContext["execution"],
	state: ExecutionState,
	onUpdate?: ToolUpdateSink,
): Promise<BodyOutcome<Details>> {
	state.phase = "running";
	state.sink = onUpdate;
	let outcome: BodyOutcome<Details>;
	const start = performance.now();
	try {
		const result = await tool.execute(params, { execution });
		outcome = { kind: "returned", result, isError: result.isError === true };
	} catch (error) {
		outcome = { kind: "threw", error, isError: true };
	}
	state.durationMs = Math.round(performance.now() - start);
	state.phase = "finalizing";
	state.sink = undefined;
	// Drain accepted updates before result hooks. A listener failure is not a tool error.
	if (state.updates?.size) await Promise.allSettled(state.updates);
	state.updates = undefined;
	if (state.updateFailure) {
		const { error } = state.updateFailure;
		state.updateFailure = undefined;
		state.phase = "failed";
		throw error;
	}
	return outcome;
}

async function finalize(
	{ execution, toolCall }: PreparedCall,
	result: AgentToolResult<unknown>,
	isError: boolean,
	options: RunToolCallOptions,
): Promise<AgentToolCallOutcome> {
	if (options.afterToolCall) {
		try {
			const { assistantMessage, context } = options;
			const after = await options.afterToolCall(
				{ execution, assistantMessage, toolCall, args: execution.args, result, isError, context },
				execution.signal,
			);
			if (after) {
				// Replacing content alone invalidates the old structured projection.
				const structured = after.structuredContent ?? (after.content ? undefined : result.structuredContent);
				result = {
					...result,
					content: after.content ?? result.content,
					details: after.details ?? result.details,
					usage: after.usage ?? result.usage,
					terminate: after.terminate ?? result.terminate,
				};
				if (structured === undefined) delete result.structuredContent;
				else result.structuredContent = structured;
				isError = after.isError ?? isError;
			}
		} catch (error) {
			result = errorResult(error);
			isError = true;
		}
	}
	return { toolCall, result, isError, durationMs: execution.durationMs };
}

/**
 * Schedule one model batch. Preflight is always ordered. In parallel mode finish events follow
 * completion order, but the transcript still receives the results in assistant source order.
 */
export async function executeToolBatch(
	toolCalls: AgentToolCall[],
	context: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	commitMessage?: CommitMessage,
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
	// Best-effort parsing can salvage valid but incomplete arguments from a truncated message.
	// Pair every call with an error without consulting tools or running any hooks.
	const truncated = assistantMessage.stopReason === "length";
	const sequential =
		truncated ||
		config.toolExecution === "sequential" ||
		toolCalls.some((call) => context.tools?.find((tool) => tool.name === call.name)?.executionMode === "sequential");
	const pending: { prepared: Preparation; options: RunToolCallOptions }[] = [];
	const messages: ToolResultMessage[] = [];
	let terminate = toolCalls.length > 0;

	// Keep the execution beside its outcome until ordered commit, never in a message or event.
	type BatchResult = { outcome: AgentToolCallOutcome; execution?: ToolExecution };
	async function commit({ outcome, execution }: BatchResult): Promise<void> {
		const message = createToolResultMessage(outcome);
		if (execution && config.prepareToolResultMessage) {
			try {
				const preparing = config.prepareToolResultMessage(execution, message);
				if (preparing) await preparing;
			} catch (error) {
				throw new AgentHostError(error);
			}
		}
		await emit({ type: "message_start", message });
		messages.push(await finishMessage(message, emit, commitMessage));
		if (outcome.result.terminate !== true) terminate = false;
	}

	async function run(prepared: PreparedCall, options: RunToolCallOptions): Promise<BatchResult> {
		const outcome = await dispatch(prepared, options);
		await emitToolExecutionEnd(outcome, emit);
		return { outcome, execution: prepared.execution };
	}

	try {
		for (const toolCall of toolCalls) {
			const { id: toolCallId, name: toolName, arguments: args } = toolCall;
			await emit({ type: "tool_execution_start", toolCallId, toolName, args });
			if (truncated) {
				const outcome = failed(
					toolCall,
					`Tool call "${toolName}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
				);
				await emitToolExecutionEnd(outcome, emit);
				await commit({ outcome });
				continue;
			}
			const options: RunToolCallOptions = {
				tools: context.tools ?? [],
				context,
				assistantMessage,
				signal,
				beforeToolCall: config.beforeToolCall,
				afterToolCall: config.afterToolCall,
				onUpdate: (partialResult) =>
					emit({ type: "tool_execution_update", toolCallId, toolName, args, partialResult }),
			};
			const prepared = await prepare(toolCall, options);
			if (prepared.kind === "immediate") await emitToolExecutionEnd(prepared.outcome, emit);
			if (sequential) {
				await commit(prepared.kind === "immediate" ? prepared : await run(prepared, options));
			} else {
				pending.push({ prepared, options });
			}
		}
	} catch (error) {
		// A failing listener can interrupt preflight before any approved body starts.
		for (const { prepared } of pending) {
			if (prepared.kind === "prepared") prepared.state.phase = "aborted";
		}
		throw error;
	}
	if (!sequential) {
		const calls = pending.map(({ prepared, options }) =>
			prepared.kind === "immediate" ? prepared : run(prepared, options),
		);
		let outcomes: BatchResult[];
		try {
			outcomes = await Promise.all(calls);
		} catch (error) {
			// A host failure ends the run, but already dispatched work still belongs to it.
			await Promise.allSettled(calls);
			throw error;
		}
		for (const outcome of outcomes) await commit(outcome);
	}
	return { messages, terminate };
}

async function emitToolExecutionEnd(finalized: AgentToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
	});
}

function createToolResultMessage(finalized: AgentToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// Untyped tools (JS extensions) can return results without content; normalize
		// so the null never enters session history or provider payloads.
		content: finalized.result.content ?? [],
		details: finalized.result.details,
		usage: finalized.result.usage,
		isError: finalized.isError,
		...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
		timestamp: Date.now(),
	};
}
