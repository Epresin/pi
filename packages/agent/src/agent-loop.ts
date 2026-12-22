/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type ClientIdentity,
	EventStream,
	getCurrentTools,
	getToolStateChanges,
	mergeClientIdentity,
	normalizeContext,
	PI_ATTRIBUTION,
	type SystemMessage,
	type ToolStateChanges,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { AgentHostError, type CommitMessage, finishMessage, localResponse } from "./message-commit.ts";
import { getDefaultStreamFn } from "./stream-fn.ts";
import { executeToolBatch, recordUnstarted } from "./tool-execution.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentRequestUpdate,
	PrepareNextTurnContext,
	StreamFn,
} from "./types.ts";

export type { CommitMessage } from "./message-commit.ts";
export { type RunToolCallOptions, runToolCall, type ToolCallHooks } from "./tool-execution.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Request identity of agent loops: pi-ai's defaults with `client: "pi-agent-core"` and provider attribution to pi.
 * `AgentLoopConfig.identity` overrides it field by field.
 */
export const DEFAULT_AGENT_IDENTITY: ClientIdentity = { attribution: PI_ATTRIBUTION, client: "pi-agent-core" };

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	return createAgentStream(config, signal, (emit) => runAgentLoop(prompts, context, config, emit, signal, streamFn));
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages.at(-1)?.role === "assistant" && !config.selectQueue?.("any")) {
		throw new Error("Cannot continue from message role: assistant");
	}

	return createAgentStream(config, signal, (emit) => runAgentLoopContinue(context, config, emit, signal, streamFn));
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	commit?: CommitMessage,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context, messages: context.messages.slice() };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	// A new user instruction supersedes older steering. Keep leading system patches
	// first, but never put stale instructions after the new one. Startup input is newer.
	let firstUser = true;
	let startedPrompt = false;
	for (const message of declareToolChanges(context, prompts)) {
		// Keep the initiating prompt when cancellation reaches agent_start, but do
		// not start additional pending inputs after the primary message (#9124).
		if (startedPrompt && signal?.aborted) break;
		if (message.role !== "system") startedPrompt = true;
		if (firstUser && message.role === "user") {
			firstUser = false;
			const steering = config.selectQueue?.("steering");
			if (steering?.peekRetained) {
				for (const draft of steering.peekRetained()) {
					if (signal?.aborted || !steering.isNext(draft)) break;
					await emit({ type: "message_start", message: draft });
					const accepted = await finishMessage(draft, emit, commit, () => steering.accept(draft));
					currentContext.messages.push(accepted);
					newMessages.push(accepted);
				}
			}
		}
		await emit({ type: "message_start", message });
		const accepted = await finishMessage(message, emit, commit);
		currentContext.messages.push(accepted);
		newMessages.push(accepted);
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn(), commit);
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	commit?: CommitMessage,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages.at(-1)?.role === "assistant" && !config.selectQueue?.("any")) {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn ?? getDefaultStreamFn(), commit);
	return newMessages;
}

function createAgentStream(
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	run: (emit: AgentEventSink) => Promise<AgentMessage[]>,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
	// A thrown producer error has no consumer awaiting the run promise. Settle both
	// the iterator and result() with the accepted prefix and one terminal response.
	const accepted: AgentMessage[] = [];
	let turnStart: number | undefined;
	let streaming = false;
	void run((event) => {
		if (event.type === "turn_start") turnStart = accepted.length;
		if (event.type === "turn_end" || event.type === "turn_cancelled") turnStart = undefined;
		if (event.type === "message_start") streaming = event.message.role === "assistant";
		if (event.type === "message_end") {
			accepted.push(event.message);
			streaming = false;
		}
		stream.push(event);
	}).then(
		(messages) => stream.end(messages),
		(error: unknown) => {
			if (turnStart !== undefined) {
				const turn = accepted.slice(turnStart);
				const assistant = turn.find((m) => m.role === "assistant");
				if (assistant) {
					stream.push({
						type: "turn_end",
						message: assistant,
						toolResults: turn.filter((m) => m.role === "toolResult"),
					});
					turnStart = undefined;
				}
			}
			if (turnStart === undefined) stream.push({ type: "turn_start" });
			const cause = error instanceof AgentHostError ? error.cause : error;
			const message = localResponse(config.model, signal?.aborted ? "aborted" : "error", cause);
			if (!streaming) stream.push({ type: "message_start", message });
			stream.push({ type: "message_end", message });
			stream.push({ type: "turn_end", message, toolResults: [] });
			accepted.push(message);
			stream.push({ type: "agent_end", messages: accepted });
			stream.end(accepted);
		},
	);
	return stream;
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	commit?: CommitMessage,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let lastCompletedTurn: PrepareNextTurnContext | undefined;
	let next: "initial" | "tools" | "queued" | "requested" =
		!newMessages.length && currentContext.messages.at(-1)?.role === "assistant" ? "queued" : "initial";
	let pending: AgentMessage[] = [];
	let turnOpen = true;

	while (!signal?.aborted) {
		const snapshot = lastCompletedTurn && (await config.prepareNextTurn?.(lastCompletedTurn));
		if (signal?.aborted) break;
		if (snapshot) {
			currentContext = snapshot.context ?? currentContext;
			config = updateConfig(config, snapshot);
		}

		// Select after preparation: compaction may have taken long enough for the user to
		// withdraw input or steer ahead of a follow-up. Pull-only sources may already
		// have supplied one batch; never poll them twice for that turn.
		const scope = next === "initial" || next === "tools" ? "steering" : "any";
		const queue = config.selectQueue?.(scope);
		if (queue) pending = queue.peek();
		else if (!config.selectQueue && !pending.length) pending = (await config.getSteeringMessages?.()) ?? [];
		if (signal?.aborted || (next === "queued" && !pending.length)) break;
		if (lastCompletedTurn) {
			await emit({ type: "turn_start" });
			turnOpen = true;
		}
		const inputs = declareToolChanges(currentContext, [...(snapshot?.messages ?? []), ...pending]);
		// Tool declarations may prepend or rewrite a system message. The original
		// pending items remain a suffix in the same order, even after replacements.
		const offset = inputs.length - pending.length;
		let delivered = false;
		for (const [index, message] of inputs.entries()) {
			if (signal?.aborted) break;
			const queued = queue && index >= offset ? pending[index - offset] : undefined;
			if (queued && !queue?.isNext(queued)) break;
			await emit({ type: "message_start", message });
			const accepted = await finishMessage(
				message,
				emit,
				commit,
				queued && queue ? () => queue.accept(queued) : undefined,
			);
			if (queued) delivered = true;
			currentContext.messages.push(accepted);
			newMessages.push(accepted);
		}
		if (next === "queued" && queue && !delivered) break;
		pending = [];
		if (signal?.aborted) break;

		const request = await config.prepareRequest?.(
			{ context: currentContext, model: config.model, thinkingLevel: config.reasoning ?? "off" },
			signal,
		);
		if (signal?.aborted) break;
		if (request) {
			currentContext = request.context ?? currentContext;
			config = updateConfig(config, request);
		}
		const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction, commit);
		if (!message) break;
		newMessages.push(message);

		// A response that already declared tool calls still needs every result, even on abort.
		const terminal = message.stopReason === "error" || message.stopReason === "aborted";
		const calls = terminal ? [] : message.content.filter((part) => part.type === "toolCall");
		const batch = calls.length
			? await executeToolBatch(calls, currentContext, message, config, signal, emit, commit)
			: undefined;
		const toolResults = batch?.messages ?? [];
		for (const result of toolResults) {
			currentContext.messages.push(result);
			newMessages.push(result);
		}

		lastCompletedTurn = { message, toolResults, context: currentContext, newMessages };
		const decision = await finishTurn(config, lastCompletedTurn, signal);
		await emit({ type: "turn_end", message, toolResults });
		turnOpen = false;
		if (terminal || signal?.aborted || decision?.action === "end") break;

		next = batch && !batch.terminate ? "tools" : decision?.action === "continue" ? "requested" : "queued";
		if (config.selectQueue) {
			if (next === "queued" && !config.selectQueue("any")) break;
		} else {
			pending = (await config.getSteeringMessages?.()) ?? [];
			if (!signal?.aborted && next !== "tools" && !pending.length)
				pending = (await config.getFollowUpMessages?.()) ?? [];
			if (next === "queued" && !pending.length) break;
		}
	}

	// Preserve the aborted assistant tail (#9124) without asking a provider to generate it.
	if (
		signal?.aborted &&
		currentContext.messages.at(-1)?.role !== "assistant" &&
		(turnOpen || newMessages.at(-1)?.role === "toolResult")
	) {
		if (!turnOpen) await emit({ type: "turn_start" });
		const draft = localResponse(config.model, "aborted", "Operation aborted");
		await emit({ type: "message_start", message: draft });
		const message = await finishMessage(draft, emit, commit);
		currentContext.messages.push(message);
		newMessages.push(message);
		await finishTurn(config, { message, toolResults: [], context: currentContext, newMessages }, signal);
		await emit({ type: "turn_end", message, toolResults: [] });
	} else if (turnOpen) {
		await emit({ type: "turn_cancelled" });
	}
	await emit({ type: "agent_end", messages: newMessages });
}

async function finishTurn(config: AgentLoopConfig, turn: PrepareNextTurnContext, signal?: AbortSignal) {
	// This turn already has a committed response. A failed boundary write must not
	// re-enter the host to record a second assistant in place of the first.
	try {
		return await config.finishTurn?.(turn, signal);
	} catch (error) {
		throw new AgentHostError(error);
	}
}

function updateConfig(config: AgentLoopConfig, update: AgentRequestUpdate): AgentLoopConfig {
	const level = update.thinkingLevel;
	return {
		...config,
		model: update.model ?? config.model,
		reasoning: level === undefined ? config.reasoning : level === "off" ? undefined : level,
	};
}

/**
 * Declare tool loadout changes to the model.
 *
 * `context.tools` is what the runtime can execute; the transcript's system messages declare
 * what the model may call. Before each request the difference becomes `toolsAdded` and
 * `toolsRemoved` on a system message. When a pending system message exists, its tool fields
 * are treated as intent and replaced with the delta between the committed transcript and
 * the executable set, so replay always yields exactly `context.tools`. Otherwise a new
 * system message is inserted before the first non-system pending message.
 */
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
	let systemIndex = -1;
	for (let i = pendingMessages.length - 1; i >= 0; i--) {
		if (pendingMessages[i].role === "system") {
			systemIndex = i;
			break;
		}
	}
	const pending = pendingMessages[systemIndex] as SystemMessage | undefined;
	const baseline = pending
		? pendingMessages.map((message, index) =>
				index === systemIndex ? withToolChanges(pending, NO_CHANGES) : message,
			)
		: pendingMessages;
	const changes = getToolStateChanges(
		getCurrentTools([...context.messages, ...baseline]),
		(context.tools ?? []).map(toToolDeclaration),
	);
	const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0;

	if (pending) {
		// Keep the caller's message object when it already declares no tool changes.
		if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) return pendingMessages;
		return baseline.map((message, index) => (index === systemIndex ? withToolChanges(pending, changes) : message));
	}
	if (unchanged) return pendingMessages;
	const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes);
	const insertIndex = pendingMessages.findIndex((message) => message.role !== "system");
	const index = insertIndex === -1 ? pendingMessages.length : insertIndex;
	return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)];
}

const NO_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] };

/** Copy a system message with its tool fields replaced by `changes`; empty lists omit the field. */
function withToolChanges(message: SystemMessage, { toolsAdded, toolsRemoved }: ToolStateChanges): SystemMessage {
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return {
		...rest,
		...(toolsAdded.length > 0 ? { toolsAdded } : {}),
		...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
	};
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFunction: StreamFn,
	commit?: CommitMessage,
): Promise<AssistantMessage | undefined> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
		if (signal?.aborted) return undefined;
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);
	if (signal?.aborted) return undefined;

	const llmContext = normalizeContext({ messages: llmMessages });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	if (signal?.aborted) return undefined;
	const response = await streamFunction(config.model, llmContext, {
		...config,
		apiKey: resolvedApiKey,
		identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
		signal,
	});
	// Stream partials to observers without adding drafts to the transcript.
	let started = false;
	stream: for await (const event of response) {
		switch (event.type) {
			case "start":
				started = true;
				await emit({ type: "message_start", message: { ...event.partial } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (started) {
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...event.partial },
					});
				}
				break;

			case "done":
			case "error":
				break stream;
		}
	}

	// Record the requested level, whichever stream function answered.
	const draft = Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" });
	if (!started) await emit({ type: "message_start", message: { ...draft } });
	// A failed write must not be retried. A failed notification, on the other hand,
	// leaves a committed assistant whose tool calls still require answers.
	let accepted: AgentMessage | undefined;
	try {
		return await finishMessage(draft, emit, commit, (message) => {
			accepted = message;
			context.messages.push(message);
		});
	} catch (error) {
		if (accepted?.role === "assistant" && accepted.stopReason !== "error" && accepted.stopReason !== "aborted") {
			await recordUnstarted(
				accepted.content.filter((part) => part.type === "toolCall"),
				emit,
				commit,
			);
		}
		throw error;
	}
}
