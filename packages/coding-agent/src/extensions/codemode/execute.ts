/**
 * Runs one codemode script in the sandbox. Split from tool.ts and loaded through
 * execute.lazy.ts so the sandbox runtime only loads when a script runs.
 */

import type { AgentTool, AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type {
	AnyModel,
	ClassifierContext,
	ImageContent,
	ImagesContext,
	ImagesOptions,
	ModelType,
	ModelTypeMap,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai";
import {
	type CodemodeOutputItem,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	findToolNamed,
	loadQuickJSWasm,
	parseCodemodeSource,
	pendingNamespaceOf,
	renderToolSample,
} from "@earendil-works/pi-codemode";
import {
	DISCOVERY_GLOBALS,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	discover,
	namedNamespaces,
} from "@earendil-works/pi-codemode/discovery";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import type { PendingNamespace, ToolInfo, ToolNamespace } from "../../core/extensions/types.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { MAX_PROGRESS_IMAGES } from "../../core/tasks/progress.ts";
import { TASK_INITIAL_WAIT_MS, type TaskProgress, type TaskWork } from "../../core/tasks/runtime.ts";
import { formatToolDuration } from "../../core/tools/render-utils.ts";
import type { BuiltinToolContext } from "../../core/tools/tool-definition-wrapper.ts";
import { formatSize, sliceHead, sliceTail } from "../../core/tools/truncate.ts";
import { combineUsage } from "../../core/usage-totals.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { writeOutputFile } from "../../utils/output-files.ts";
import {
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	type CodemodeModelRuntime,
	type CodemodeNestedCall,
	type CodemodeStoreEntryData,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	DEFAULT_MAX_OUTPUT_TOKENS,
	getCodemodeCallableTools,
	toCodemodeDeclaration,
} from "./tool.ts";

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
/** `models.classify()` and `models.generateImages()` calls one script may have in flight; `Promise.all` over many items queues the rest. */
const MAX_CONCURRENT_MODEL_CALLS = 4;
/**
 * Heap limit for the QuickJS VM. The worker shares pi's process, so without a limit a runaway
 * script can grow to wasm32's 4 GiB and take the session down. Overruns throw
 * `InternalError: out of memory` inside the script.
 */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;
// Reserve synchronously before creating a task. All sessions in this process share the limit.
const MAX_CODEMODE_WORKERS = 16;
let activeCodemodeWorkers = 0;

/** SDK hosts can lower the limit without allowing a seventeenth worker. */
function maxCodemodeWorkers(): number {
	const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
	return Number.isInteger(value) && value > 0 ? Math.min(value, MAX_CODEMODE_WORKERS) : MAX_CODEMODE_WORKERS;
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
}

const MODEL_TYPES: ReadonlySet<string> = new Set<ModelType>(["chat", "image", "classifier"]);

function truncateText(text: string, maxChars: number): string {
	return text.length > maxChars ? `${sliceHead(text, maxChars - 3)}...` : text;
}

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		return truncateText(JSON.stringify(args) ?? "", ARGS_PREVIEW_CHARS);
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function toModelType(value: unknown): ModelType {
	if (typeof value === "string" && MODEL_TYPES.has(value)) return value as ModelType;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function toProvider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("provider must be a string");
	return value;
}

/** Catalog entry for scripts. `headers` is dropped because models.json headers can carry credentials. */
function toModelInfo(model: AnyModel): Record<string, unknown> {
	const info: Record<string, unknown> = { ...model };
	delete info.headers;
	return info;
}

/** `an image`, `a classifier`. */
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

/** A JSON value from a script, read field by field: values that are not objects have no fields. */
type ScriptValue = { readonly [key: string]: unknown } | null | undefined;

/** A script value in an error message: `undefined`, `a string`, `an array`, or its keys (`{ prompt }`). */
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';

/** Check a script's classifier context, so mistakes fail with the expected shape instead of a provider error. */
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(
			`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}. See "Classify" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { state, images, questions } = context as Record<string, unknown>;
	if (typeof state !== "object" || state === null || Array.isArray(state)) {
		throw fail(`context.state must be an object, got ${describeValue(state)}`);
	}
	if (images !== undefined) {
		if (!Array.isArray(images)) throw fail(`context.images must be an array, got ${describeValue(images)}`);
		images.forEach((image: ScriptValue, index) => {
			if (image?.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string") {
				throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
			}
		});
	}
	if (
		typeof questions !== "object" ||
		questions === null ||
		Array.isArray(questions) ||
		Object.keys(questions).length === 0
	) {
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	}
	const isStrings = (values: unknown[]) => values.length > 0 && values.every((value) => typeof value === "string");
	for (const [id, question] of Object.entries(questions)) {
		const at = `context.questions.${id}`;
		if (typeof question !== "object" || question === null || Array.isArray(question)) {
			throw fail(`${at} must be a question object, got ${describeValue(question)}`);
		}
		const { type, instructions, criteria } = question as Record<string, unknown>;
		if (typeof instructions !== "string") throw fail(`${at}.instructions must be a string`);
		if (type === "choice") {
			if (
				typeof criteria !== "object" ||
				criteria === null ||
				Array.isArray(criteria) ||
				!isStrings(Object.values(criteria))
			) {
				throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
			}
		} else if (type === "score") {
			if (!Array.isArray(criteria) || !isStrings(criteria)) {
				throw fail(`${at} is a "score" question, so criteria must list the levels as strings, lowest first`);
			}
		} else if (type === "bool") {
			const labels = criteria as ScriptValue;
			if (typeof labels?.true !== "string" || typeof labels.false !== "string") {
				throw fail(`${at} is a "bool" question, so criteria must be { true: string, false: string }`);
			}
		} else {
			throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(type)}`);
		}
	}
	return context as unknown as ClassifierContext;
}

/** Check a script's image context, so mistakes such as `{ prompt }` fail with the expected shape. */
function checkImagesContext(context: unknown): ImagesContext {
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof context !== "object" || context === null || Array.isArray(context)) {
		throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	}
	const { input } = context as Record<string, unknown>;
	if (!Array.isArray(input) || input.length === 0) {
		throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
	}
	input.forEach((block: ScriptValue, index) => {
		if (block?.type === "text" && typeof block.text === "string") return;
		if (block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") return;
		throw fail(`context.input[${index}] must be a text or image block, got ${describeValue(block)}`);
	});
	return context as unknown as ImagesContext;
}

type CodemodeImagesOptions = Pick<ImagesOptions, "aspectRatio" | "size">;

const IMAGES_OPTION_KEYS = new Set(["aspectRatio", "size"]);

/** Validate optional generation options from a script; unknown keys throw, so typos and request fields such as `apiKey` never pass silently. */
function checkImagesOptions(options: unknown): CodemodeImagesOptions | undefined {
	if (options === undefined || options === null) return undefined;
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected options: { aspectRatio?, size? }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (typeof options !== "object" || Array.isArray(options)) {
		throw fail(`expects an options object as its third argument, got ${describeValue(options)}`);
	}
	const record = options as Record<string, unknown>;
	const unknownKey = Object.keys(record).find((key) => !IMAGES_OPTION_KEYS.has(key));
	if (unknownKey !== undefined) throw fail(`does not accept options.${unknownKey}`);
	const checked: CodemodeImagesOptions = {};
	if (record.aspectRatio !== undefined) {
		if (typeof record.aspectRatio !== "string" || record.aspectRatio.trim().length === 0) {
			throw fail(`options.aspectRatio must be a non-empty string, got ${describeValue(record.aspectRatio)}`);
		}
		checked.aspectRatio = record.aspectRatio.trim();
	}
	if (record.size !== undefined) {
		if (typeof record.size !== "string" || record.size.trim().length === 0) {
			throw fail(`options.size must be a non-empty string, got ${describeValue(record.size)}`);
		}
		checked.size = record.size.trim();
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}

/** The fields of `ClassifierResult` and `AssistantImages` that a nested call row reports. */
interface ModelCallResult {
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	usage?: Usage;
}

/** Runs at most `limit` calls at once, in call order. */
function createLimiter(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async (run) => {
		if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		active++;
		try {
			return await run();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	if (typeof data !== "object" || data === null) return false;
	const { set, delete: deleted } = data as Partial<CodemodeStoreEntryData>;
	return (
		typeof set === "object" &&
		set !== null &&
		Array.isArray(deleted) &&
		deleted.every((key: unknown) => typeof key === "string")
	);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(branch: readonly SessionEntry[]): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isStoreEntryData(entry.data)) {
			continue;
		}
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}

/** Characters per token when estimating. */
const CHARS_PER_TOKEN = 4;

/** Like the script's `text()`: strings as is, other values as compact JSON. */
function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	return JSON.stringify(value) ?? String(value);
}

/**
 * Lay out the script's output so the model can tell items apart: providers join adjacent text
 * blocks with a newline or with nothing. With more than one text item (`text()` or the returned
 * value), each starts with a `==> text N/M <==` line. `console.*` lines follow all other output in
 * one `<console_output>` block.
 */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") {
			items.push(item);
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/**
 * Join adjacent text items into one, each part starting on its own line. The separator check looks
 * at the last non-empty part, not the joined text: reading the end of a growing concatenation makes
 * V8 copy it on every item, which is quadratic (#10678).
 */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatCallSummary(calls: readonly CodemodeNestedCall[]): string {
	if (calls.length === 0) return "No tool calls were made.";
	return `Tool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ")}`;
}

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	return `${head}\n\n${formatCallSummary(calls)}`;
}

/** Write the full text output to a temp file. */
async function spillOutput(text: string): Promise<{ kind: "saved"; path: string } | { kind: "error"; error: string }> {
	try {
		return { kind: "saved", path: await writeOutputFile("pi-codemode", ".txt", text) };
	} catch (error) {
		return { kind: "error", error: error instanceof Error ? error.message : String(error) };
	}
}

/** File extensions of the image types `image()` accepts. Must list every type the sandbox's `image()` detects. */
const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

/**
 * Save each image to a temp file and put a text item with its path before it. Scripts do not have
 * direct filesystem access. Images shown more than once are saved once.
 */
async function saveImages(
	items: (TextContent | ImageContent)[],
	labels: Map<string, Promise<string>>,
): Promise<(TextContent | ImageContent)[]> {
	const label = async ({ data, mimeType }: ImageContent): Promise<string> => {
		const bytes = Buffer.from(data, "base64");
		const kind = `${mimeType}, ${formatSize(bytes.length)}`;
		const extension = IMAGE_EXTENSIONS[mimeType];
		if (!extension) throw new Error(`No file extension for image type ${mimeType}`);
		// A failed write (disk full, unwritable temp dir) must not discard the result of a script whose
		// tool calls already ran, so it becomes part of the label.
		try {
			const path = await writeOutputFile("pi-codemode", extension, bytes);
			return `[Image saved to ${path} (${kind})]`;
		} catch (error) {
			return `[Image (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
		}
	};
	const result = await Promise.all(
		items.map(async (item): Promise<(TextContent | ImageContent)[]> => {
			if (item.type !== "image") return [item];
			let pending = labels.get(item.data);
			if (!pending) {
				pending = label(item);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

/**
 * Apply the token budget: when the combined text exceeds it, the text items become one
 * item that keeps the start and end of the text, and images follow it. The full text is written to
 * a temp file.
 */
async function truncateOutput(
	items: (TextContent | ImageContent)[],
	maxTokens: number,
): Promise<{ items: (TextContent | ImageContent)[]; fullOutputPath?: string }> {
	const texts = items.filter((item): item is TextContent => item.type === "text").map((item) => item.text);
	const combined = texts.join("\n");
	const budget = maxTokens * CHARS_PER_TOKEN;
	if (texts.length === 0 || combined.length <= budget) return { items };
	const headChars = Math.floor(budget / 2);
	const tailChars = budget - headChars;
	const removed = combined.length - headChars - tailChars;
	const head = sliceHead(combined, headChars);
	const tail = sliceTail(combined, tailChars);
	let text = `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\nTotal output lines: ${combined.split("\n").length}\n\n${head}…${Math.ceil(removed / CHARS_PER_TOKEN)} tokens truncated…${tail}`;
	const spilled = await spillOutput(combined);
	text +=
		spilled.kind === "saved"
			? `\n\n[Full output: ${spilled.path}]`
			: `\n\n[Could not save the full output: ${spilled.error}]`;
	return {
		items: [{ type: "text", text }, ...items.filter((item) => item.type === "image")],
		...(spilled.kind === "saved" ? { fullOutputPath: spilled.path } : {}),
	};
}

/**
 * The value a script receives for a nested call: a tool that declares
 * `outputSchema` resolves to its `structuredContent`, also for error results that carry one (such
 * as MCP results with `isError`); any other tool resolves to its text content. Other failures
 * reject with the tool's error text.
 */
function toScriptValue(tool: AgentTool<any>, outcome: AgentToolCallOutcome): unknown {
	const { result } = outcome;
	if (tool.outputSchema && result.structuredContent !== undefined) return result.structuredContent;
	const text = textOf(result);
	if (outcome.isError) throw new Error(text || `Tool "${tool.name}" failed`);
	return text;
}

interface ActiveCall {
	name: string;
	startedAt: number;
	taskId?: string;
}

/** A script owns its output cursor. The raw results of its calls never enter this stream. */
class ScriptProgress {
	readonly calls: CodemodeNestedCall[] = [];
	readonly output: CodemodeOutputItem[] = [];
	private seen = 0;
	private readonly running = new Map<ActiveCall, Promise<unknown>>();
	private readonly labels = new Map<string, Promise<string>>();
	private readonly maxTokens: number;
	private readonly startedAt = performance.now();
	private elapsed = 0;
	private usage?: Usage;
	private generatedImages = 0;

	constructor(maxTokens: number) {
		this.maxTokens = maxTokens;
	}

	addUsage(usage: Usage): void {
		this.usage = this.usage ? combineUsage(this.usage, usage) : usage;
	}

	addImages(count: number): void {
		this.generatedImages += count;
	}

	async track<T>(name: string, execute: (call: ActiveCall) => Promise<T>): Promise<T> {
		const call: ActiveCall = { name, startedAt: performance.now() };
		const pending = execute(call);
		this.running.set(call, pending);
		try {
			return await pending;
		} finally {
			this.running.delete(call);
		}
	}

	/** The sandbox has signalled unawaited calls. Wait for their cleanup, including model calls. */
	async close(): Promise<void> {
		if (this.running.size) await Promise.allSettled(this.running.values());
		for (const call of this.calls) {
			if (call.status === "running") call.status = "cancelled";
		}
		this.elapsed = performance.now() - this.startedAt;
	}

	private async format(items: (TextContent | ImageContent)[], maxTokens = this.maxTokens) {
		const truncated = await truncateOutput(joinAdjacentText(items), maxTokens);
		// Image paths must remain next to their images, even when truncation rearranges the text.
		const content = joinAdjacentText(await saveImages(truncated.items, this.labels));
		return { content, fullOutputPath: truncated.fullOutputPath };
	}

	async snapshot(): Promise<TaskProgress | undefined> {
		// Fix the output range and active calls before file I/O. A fifth image starts the next batch.
		const from = this.seen;
		let to = from;
		let images = 0;
		while (to < this.output.length) {
			if (this.output[to].type === "image" && ++images > MAX_PROGRESS_IMAGES) break;
			to++;
		}
		if (to === from && !this.running.size) return;
		const more = to < this.output.length;
		const now = performance.now();
		const running = Array.from(
			this.running.keys(),
			({ name, startedAt, taskId }) =>
				`  ${name} (${taskId ? `${taskId}, ` : ""}${formatToolDuration(now - startedAt)})`,
		);
		const { content } = await this.format(
			formatOutput(this.output.slice(from, to)),
			Math.min(this.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS),
		);
		if (more) content.push({ type: "text", text: "[More output pending.]" });
		if (running.length) {
			content.push({ type: "text", text: `Running calls:\n${running.join("\n")}` });
		}
		return {
			content: joinAdjacentText(content),
			accept: () => {
				this.seen = to;
			},
		};
	}

	async finish(result: CodemodeResult): Promise<AgentToolResult<CodemodeToolDetails>> {
		const unread = result.output.slice(this.seen);
		if (result.ok && result.value !== undefined) unread.push({ type: "text", text: valueText(result.value) });
		const items = formatOutput(unread);
		if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, this.calls)}` });
		if (this.generatedImages && !result.output.some((item) => item.type === "image")) {
			items.push({
				type: "text",
				text: `Note: models.generateImages() returned ${this.generatedImages} image${this.generatedImages === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
			});
		}
		const { content, fullOutputPath } = await this.format(items);
		const wallTime = (this.elapsed / 1000).toFixed(1);
		const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds${content.length || !this.seen ? "\nOutput:\n" : ""}`;
		return {
			content: [{ type: "text", text: header }, ...content],
			details: { calls: this.calls, ...(fullOutputPath ? { fullOutputPath } : {}) },
			...(this.usage ? { usage: this.usage } : {}),
			...(result.ok ? {} : { isError: true }),
		};
	}
}

/** A delayed delivery retains the write set, not the worker, full output or branch snapshot. */
function storeCommit(append: CodemodeToolOptions["appendEntry"], result: CodemodeResult) {
	if (!append || !result.ok) return;
	const writes = result.storeWrites;
	if (writes.delete.length || Object.keys(writes.set).length) return () => append(CODEMODE_STORE_ENTRY_TYPE, writes);
}

/** Run one script, using the same sandbox for session tasks and foreground-only SDK calls. */
export async function executeCodemode(
	input: CodemodeToolInput,
	ctx: BuiltinToolContext,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<unknown>> {
	const { code, options: sourceOptions } = parseCodemodeSource(input.code);
	const limit = maxCodemodeWorkers();
	if (activeCodemodeWorkers >= limit) {
		return {
			content: [{ type: "text", text: `Codemode concurrency limit reached (${activeCodemodeWorkers}/${limit}).` }],
			details: { calls: [] },
			isError: true,
		};
	}
	const { tasks, sessionManager } = ctx;
	const { toolCallId, signal, update, hasUpdateListener } = ctx.execution;
	const progress = new ScriptProgress(sourceOptions.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS);
	const callable = getCodemodeCallableTools(ctx.tools ?? []);
	const metadata = options.getToolMetadata?.();
	const store = sessionManager ? readCodemodeStore(sessionManager.getBranch()) : {};
	let preview = hasUpdateListener;
	const publish = () => {
		if (preview) update({ content: [], details: { calls: progress.calls.map((call) => ({ ...call })) } });
	};
	const pending = createPendingCalls(ctx, options.getPendingNamespaces?.() ?? []);
	const globals = createDiscoveryGlobals(callable, metadata, pending, options, progress);
	if (options.models && ctx.modelRegistry) {
		const models = createModelGlobals(
			ctx.modelRegistry,
			toolCallId,
			sessionManager?.getSessionId(),
			progress,
			publish,
		);
		globals.push(...models);
	}

	// Until acquireWorker runs, every startup failure (including task admission) must release the slot here.
	let reserved = true;
	activeCodemodeWorkers++;
	try {
		if (!tasks) {
			const result = await run(signal, ctx.executeTool);
			const output = await progress.finish(result);
			storeCommit(options.appendEntry, result)?.();
			return output;
		}
		return await tasks.run<CodemodeResult>({ yieldMs: TASK_INITIAL_WAIT_MS }, async (work) => {
			const started = Promise.withResolvers<void>();
			const done = run(work.signal, work.executeTool, started.resolve);
			// A failed launch can settle without ever creating a worker. Never issue a receipt for it.
			void done.then(() => started.resolve(), started.reject);
			await started.promise;
			return {
				done,
				view: { title: code.trimStart().split("\n", 1)[0] },
				progress: () => progress.snapshot(),
				finish: async (result) => ({
					...(await progress.finish(result)),
					onCommit: storeCommit(options.appendEntry, result),
				}),
			};
		});
	} finally {
		preview = false;
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
	}

	async function run(
		workSignal: AbortSignal | undefined,
		executeTool: TaskWork["executeTool"] | undefined,
		onStarted?: () => void,
	): Promise<CodemodeResult> {
		publish();
		// Count the wait in the same row as the call. Both paths must use the work's executor after a receipt.
		const invoke = (name: string, args: unknown, callSignal: AbortSignal, known?: AgentTool) =>
			progress.track(name, async (call) => {
				if (!executeTool) throw new Error("Tool calls need a session");
				const record: CodemodeNestedCall = {
					id: `${toolCallId}/?`,
					name,
					args: previewArgs(args),
					status: "running",
				};
				progress.calls.push(record);
				publish();
				try {
					const tool = known ?? (await pending.resolve(name, callSignal));
					callSignal.throwIfAborted();
					call.name = record.name = tool.name;
					const outcome = await executeTool(tool.name, args, {
						signal: callSignal,
						onTaskStarted: (id) => {
							call.taskId = id;
						},
					});
					record.id = outcome.toolCall.id;
					const value = toScriptValue(tool, outcome);
					record.status = outcome.isError ? "error" : "ok";
					if (outcome.isError) record.error = truncateText(textOf(outcome.result), ERROR_PREVIEW_CHARS);
					return value;
				} catch (error) {
					record.status = "error";
					record.error = truncateText(error instanceof Error ? error.message : String(error), ERROR_PREVIEW_CHARS);
					throw error;
				} finally {
					if (callSignal.aborted) record.status = "cancelled";
					record.durationMs = performance.now() - call.startedAt;
					publish();
				}
			});
		const tools: CodemodeTool[] = callable.map((tool) => ({
			name: tool.name,
			description: renderToolSample(toCodemodeDeclaration(tool, metadata?.get(tool.name)?.promptGuidelines)),
			execute: (args, { signal }) => invoke(tool.name, args, signal, tool),
		}));
		let exited: Promise<void> | undefined;
		const sandbox = new CodemodeSandbox({
			tools,
			globals,
			timeoutMs: Number.POSITIVE_INFINITY,
			memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			wasm: loadQuickJSWasm(getQuickJSWasmPath()),
			workerUrl: getCodemodeWorkerSpecifier(),
			// Managed calls join the worker below, even in a headless SDK without a foreground timer.
			keepAliveUntilExit: onStarted !== undefined,
			acquireWorker: () => {
				workSignal?.throwIfAborted();
				if (!reserved) throw new Error("The script already settled");
				reserved = false;
				return releaseCodemodeWorker;
			},
			onWorkerStarted: (exit) => {
				exited = exit;
				onStarted?.();
			},
		});
		try {
			const result = await sandbox.execute(code, {
				signal: workSignal,
				store,
				onOutput: onStarted && ((item) => progress.output.push(item)),
				pendingNamespaces: pending.names,
				executePending: (name, args, { signal }) => invoke(name, args, signal),
			});
			if (onStarted && !result.ok && result.error.kind === "aborted") workSignal?.throwIfAborted();
			return result;
		} finally {
			await sandbox.close();
			await progress.close();
			if (onStarted) await exited;
		}
	}
}

/** How long a call, or a lookup, waits for a pending namespace's tools. */
const PENDING_WAIT_MS = 60_000;

/** Tools a missing tool's error lists of its namespace. */
const MISSING_TOOL_LIST = 10;

/** The namespaces pending when a script starts, and what it knows of them while it runs. */
interface ScriptPending {
	/** Their names: the script calls their tools by name (`CodemodeExecuteOptions.pendingNamespaces`). */
	names: string[];
	/** Resolve a late tool against the session's callable view, never all registrations. */
	resolve(name: string, signal: AbortSignal): Promise<AgentTool>;
	/** Waits until each of the namespaces `names` names stopped being pending, a minute at most. */
	waitFor(names: readonly string[], signal: AbortSignal): Promise<void>;
	/** Those still pending. */
	stillPending(): ToolNamespace[];
	/** Tools registered since the script started under one of them. */
	arrived(): AgentTool[];
	/** How many of them stopped being pending so far: a catalog built before a change is stale. */
	settled(): number;
}

/**
 * The namespaces pending when the script starts (`CodemodeToolOptions.getPendingNamespaces`). A call to one of their
 * tools that the script started without shows as a running row while it waits for the namespace, a minute at most,
 * then runs the tool the name names among the namespace's ({@link findToolNamed}: `tools.Docs.Search` calls
 * `docs__Search`, which runs `docs__search`), or fails saying whether the namespace failed, is still connecting, or has
 * no such tool.
 */
function createPendingCalls(ctx: BuiltinToolContext, pending: readonly PendingNamespace[]): ScriptPending {
	const names = pending.map(({ namespace }) => namespace.name);
	/** How each one stopped being pending: its tools came, or why they will not. */
	const outcomes = new Map<PendingNamespace, { ok: true } | { ok: false; reason: string }>();
	for (const entry of pending) {
		entry.ready.then(
			() => outcomes.set(entry, { ok: true }),
			(error: unknown) =>
				outcomes.set(entry, { ok: false, reason: error instanceof Error ? error.message : String(error) }),
		);
	}
	const named = (wanted: readonly string[]) => pending.filter(({ namespace }) => wanted.includes(namespace.name));
	const unavailable = (name: string, entry: PendingNamespace, callable: readonly AgentTool[]): string => {
		const namespace = entry.namespace.name;
		const outcome = outcomes.get(entry);
		const why =
			outcome === undefined
				? `${namespace} is still connecting after a minute`
				: !outcome.ok
					? `${namespace} failed to connect: ${outcome.reason}`
					: undefined;
		if (why !== undefined) return `Tool "${name}" is not available: ${why}`;
		const tools = callable.map((tool) => tool.name);
		if (tools.length === 0) return `Tool "${name}" is not available: ${namespace} has no tools`;
		const listed = tools.slice(0, MISSING_TOOL_LIST).join(", ") + (tools.length > MISSING_TOOL_LIST ? ", ..." : "");
		return `Tool "${name}" is not available: ${namespace} has no such tool. Its tools: ${listed}`;
	};
	return {
		names,
		waitFor: (wanted, signal) => waitForPending(named(wanted), signal),
		stillPending: () => pending.filter((entry) => !outcomes.has(entry)).map(({ namespace }) => namespace),
		arrived: () =>
			names.length === 0
				? []
				: getCodemodeCallableTools(ctx.tools ?? []).filter(
						(tool) => pendingNamespaceOf(tool.name, names) !== undefined,
					),
		settled: () => outcomes.size,
		resolve: async (name, signal) => {
			// The sandbox calls only under one of `names`, by the namespace's name and the rest as the script wrote it.
			const entry = named([pendingNamespaceOf(name, names)!])[0]!;
			await waitForPending([entry], signal);
			signal.throwIfAborted();
			const prefix = `${entry.namespace.name}__`;
			const callable = getCodemodeCallableTools(ctx.tools ?? []).filter((tool) => tool.name.startsWith(prefix));
			const tool = findToolNamed(callable, name);
			if (!tool) throw new Error(unavailable(name, entry, callable));
			return tool;
		},
	};
}

/** Waits until each of `entries` stopped being pending, `PENDING_WAIT_MS` at most. Rejects when `signal` aborts. */
async function waitForPending(entries: readonly PendingNamespace[], signal: AbortSignal): Promise<void> {
	if (entries.length === 0) return;
	let timer: NodeJS.Timeout | undefined;
	const capped = Promise.race([
		Promise.allSettled(entries.map((entry) => entry.ready)),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, PENDING_WAIT_MS);
		}),
	]);
	try {
		await raceWithAbortSignal(capped, signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * `api()`, `searchTools()`, `describeTool()`, and `describeNamespace()`: lookup and ranked search over the script's
 * nested tools and their namespaces, also the tools that arrived under a pending namespace. A lookup that names a
 * pending namespace (`namedNamespaces`) waits for it first, a minute at most; a search across namespaces answers from
 * what is there and lists the namespaces still connecting. The catalog is built on the first call and again after a
 * pending namespace settled, so scripts that look nothing up do not pay for it.
 */
function createDiscoveryGlobals(
	tools: readonly AgentTool[],
	initialMetadata: ReadonlyMap<string, ToolInfo> | undefined,
	pending: ScriptPending,
	options: CodemodeToolOptions,
	progress: ScriptProgress,
): CodemodeTool[] {
	let catalog: { built: DiscoveryCatalog; settled: number } | undefined;
	const buildCatalog = (): DiscoveryCatalog => {
		const namespaces = new Map<string, DiscoveryNamespace>();
		const arrived = pending.arrived();
		const metadata = arrived.length ? options.getToolMetadata?.() : initialMetadata;
		const known = new Map(tools.map((tool) => [tool.name, tool]));
		for (const tool of arrived) known.set(tool.name, tool);
		const catalogTools = Array.from(known.values(), (tool) => {
			const info = metadata?.get(tool.name);
			const namespace = info?.namespace;
			if (namespace && !namespaces.has(namespace.name)) namespaces.set(namespace.name, namespace);
			return { ...toCodemodeDeclaration(tool, info?.promptGuidelines), namespace: namespace?.name };
		});
		for (const namespace of pending.stillPending()) {
			namespaces.set(namespace.name, { ...(namespaces.get(namespace.name) ?? namespace), pending: true });
		}
		return { tools: catalogTools, namespaces: [...namespaces.values()] };
	};
	const current = (): DiscoveryCatalog => {
		if (catalog?.settled !== pending.settled()) catalog = { built: buildCatalog(), settled: pending.settled() };
		return catalog.built;
	};
	return DISCOVERY_GLOBALS.map((name) => ({
		name,
		spread: true,
		execute: async (args, { signal }) => {
			const named = namedNamespaces(current(), name, args as unknown[]).flatMap((namespace) =>
				namespace.pending === true ? [namespace.name] : [],
			);
			if (named.length) await progress.track(name, () => pending.waitFor(named, signal));
			return discover(current(), name, args as unknown[]);
		},
	}));
}

/**
 * `models.*` for scripts: the model registry methods documented in docs/codemode.md.
 * Classifier and image calls appear as nested call rows so the renderer shows them, and their usage
 * goes to the script. Rows show only the model, never prompts or image data.
 */
function createModelGlobals(
	models: CodemodeModelRuntime,
	toolCallId: string,
	sessionId: string | undefined,
	progress: ScriptProgress,
	publish: () => void,
): CodemodeTool[] {
	const limit = createLimiter(MAX_CONCURRENT_MODEL_CALLS);
	let callCount = 0;

	/**
	 * Resolve the script's model by provider and id only, check the context, then run the call as a
	 * nested call row. A script-supplied baseUrl or headers must never receive the credentials.
	 */
	const runModelCall = async <TType extends "classifier" | "image", TContext, TResult extends ModelCallResult>(
		name: string,
		type: TType,
		[model, context]: unknown[],
		signal: AbortSignal,
		checkContext: (context: unknown) => TContext,
		run: (resolved: ModelTypeMap[TType], context: TContext) => Promise<TResult>,
	): Promise<TResult> => {
		const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
		const given = model as ScriptValue;
		if (typeof given?.provider !== "string" || typeof given.id !== "string") {
			// undefined arrives as null: spread arguments cross the sandbox as a JSON array.
			const undefinedHint =
				model === undefined || model === null
					? " models.getModelOfType() returns undefined for an unknown provider or id."
					: "";
			throw new Error(
				`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
			);
		}
		const provider = given.provider;
		const id = given.id;
		const ref = `${provider}/${id}`;
		const resolved = models.getModelOfType(type, provider, id);
		if (!resolved) {
			const actualType = [...MODEL_TYPES].find(
				(other) => other !== type && models.getModelOfType(other as ModelType, provider, id) !== undefined,
			);
			throw new Error(
				actualType
					? `"${ref}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
					: `Unknown ${type} model "${ref}". ${listHint}`,
			);
		}
		const checked = checkContext(context);

		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${name}/${++callCount}`,
			name,
			args: `${resolved.provider}/${resolved.id}`,
			status: "running",
		};
		progress.calls.push(record);
		publish();
		const startedAt = performance.now();
		try {
			const result = await limit(() => {
				// A script may have ended while this request was waiting behind four other model calls.
				signal.throwIfAborted();
				return run(resolved, checked);
			});
			record.status = result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error";
			if (result.errorMessage) record.error = truncateText(result.errorMessage, ERROR_PREVIEW_CHARS);
			if (result.usage) {
				record.cost = result.usage.cost.total;
				progress.addUsage(result.usage);
			}
			return result;
		} finally {
			if (signal.aborted) record.status = "cancelled";
			else if (record.status === "running") record.status = "error";
			record.durationMs = performance.now() - startedAt;
			publish();
		}
	};
	const implementations: Record<string, CodemodeTool["execute"]> = {
		"models.getModelsOfType": (args) => {
			const [type, provider] = args as unknown[];
			return models.getModelsOfType(toModelType(type), toProvider(provider)).map(toModelInfo);
		},
		"models.getAvailableOfType": async (args, { signal }) => {
			const [type, provider] = args as unknown[];
			const available = await models.getAvailableOfType(toModelType(type), toProvider(provider), { signal });
			return available.map(toModelInfo);
		},
		"models.getModelOfType": (args) => {
			const [type, provider, id] = args as unknown[];
			if (typeof provider !== "string" || typeof id !== "string") {
				throw new Error(
					`models.getModelOfType(type, provider, id) expects three strings, got (${(args as unknown[]).map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
				);
			}
			const model = models.getModelOfType(toModelType(type), provider, id);
			return model === undefined ? undefined : toModelInfo(model);
		},
		"models.classify": (args, { signal }) =>
			runModelCall(
				"models.classify",
				"classifier",
				args as unknown[],
				signal,
				checkClassifierContext,
				(resolved, context) => models.classify(resolved, context, { signal, ...(sessionId ? { sessionId } : {}) }),
			),
		"models.generateImages": (args, { signal }) => {
			const [, , rawOptions] = args as unknown[];
			return runModelCall(
				"models.generateImages",
				"image",
				args as unknown[],
				signal,
				(context) => ({ context: checkImagesContext(context), options: checkImagesOptions(rawOptions) }),
				async (resolved, { context, options }) => {
					const result = await models.generateImages(resolved, context, {
						...options,
						signal,
						...(sessionId ? { sessionId } : {}),
					});
					progress.addImages(result.output.filter((block) => block.type === "image").length);
					return result;
				},
			);
		},
	};
	return Object.entries(implementations).map(([name, execute]) => ({
		name,
		spread: true,
		execute: (args, ctx) => progress.track(name, async () => execute(args, ctx)),
	}));
}
