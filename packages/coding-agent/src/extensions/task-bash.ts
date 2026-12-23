// Session-managed non-interactive Bash. The CLI selects it by default; SDK hosts opt in.
import { type Static, Type } from "typebox";
import type { ExtensionFactory, ExtensionToolContext } from "../core/extensions/types.ts";
import { withTaskRenderers } from "../core/tasks/renderer.ts";
import { TASK_INITIAL_WAIT_MS, type TaskWork } from "../core/tasks/runtime.ts";
import {
	type BashOperations,
	type BashSpawnContext,
	bashOutputSchema,
	createLocalBashOperations,
	createShellOutput,
	readShellOutput,
	resolveSpawnContext,
	ShellTimeoutError,
} from "../core/tools/bash.ts";
import type { OutputDelta } from "../core/tools/output-accumulator.ts";
import { fields } from "../core/tools/render-utils.ts";
import { renderShellOutput, shellCall } from "../core/tools/renderers/bash.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../core/tools/truncate.ts";
import { stripAnsi } from "../utils/ansi.ts";
import { normalizePath } from "../utils/paths.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import { lastLineFrame } from "../utils/text.ts";

const parameters = Type.Object(
	{ command: Type.String({ minLength: 1, description: "Shell command to execute" }) },
	{ additionalProperties: false },
);
const outputSchema = Type.Object({
	...bashOutputSchema.properties,
	exit_code: Type.Union([Type.Integer(), Type.Null()], {
		description: "Shell exit code, or null if the deadline prevented exit.",
	}),
	timed_out: Type.Boolean(),
});
type BashResult = Static<typeof outputSchema>;

/** The host may set a safety deadline; neither models nor scripts select a command timeout. */
export function createTaskBashExtension(options: { timeoutSeconds?: number } = {}): ExtensionFactory {
	return (pi) => {
		// Reuse the Windows shell lookup across commands, but honor live shellPath changes.
		let shell: { path: string | undefined; ops: BashOperations } | undefined;
		pi.registerTool({
			name: "bash",
			label: "Bash",
			defaultActive: false,
			constrainedSampling: { type: "json_schema", strict: "prefer" },
			description: `Start a non-interactive Bash task in the current working directory. If still running after ${TASK_INITIAL_WAIT_MS / 1000} seconds, the command continues in the background. Returns stdout and stderr with progress bars collapsed. Output over ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024} KiB keeps the beginning and end; the full output is saved to a temporary file.`,
			promptSnippet: "Execute Bash commands (e.g. ls, grep, find)",
			parameters,
			outputSchema,
			nested: {
				description:
					"Wait for the command and return combined stdout and stderr (up to 1 MiB plus a truncation notice), even for non-zero exit codes. No interactive input.",
				parameters,
			},
			execute(args, ctx) {
				const { shellPath, shellCommandPrefix } = pi.getSettings();
				const spawn = resolveSpawnContext(args.command, ctx.cwd, { commandPrefix: shellCommandPrefix }, ctx);
				if (!shell || shell.path !== shellPath) {
					shell = {
						path: shellPath,
						ops: createLocalBashOperations({ shellPath: shellPath && normalizePath(shellPath) }),
					};
				}
				return runBash(spawn, args.command, shell.ops, options.timeoutSeconds, ctx);
			},
			...withTaskRenderers({
				renderCall: shellCall("$"),
				renderOutput(result, theme, context) {
					// Remove only our final status line. The command itself can print identical text.
					const { from, to } = fields(result.details);
					const [block] = result.content;
					if (
						!context.expanded &&
						!context.isPartial &&
						!context.isError &&
						typeof from === "number" &&
						typeof to === "number" &&
						result.content.length === 1 &&
						block.type === "text"
					) {
						const text = block.text.replace(/(?:^|\n)Command exited with code 0$/, "");
						return renderShellOutput({ ...result, content: [{ type: "text", text }] }, theme, context);
					}
					return renderShellOutput(result, theme, context);
				},
			}),
		});
	};
}

async function runBash(
	spawn: BashSpawnContext,
	command: string,
	ops: BashOperations,
	timeout: number | undefined,
	ctx: ExtensionToolContext,
) {
	const { output, handleData, finishOutput, stopPreview } = createShellOutput(
		"pi-bash",
		ctx.execution.hasUpdateListener ? ctx.execution.update : undefined,
	);
	let seen = 0;

	function progress() {
		const delta = output.readSince(seen);
		if (delta.end === seen) return;
		return {
			content: renderOutput(delta, seen).content,
			// A later chunk may arrive while this snapshot is still a draft.
			accept: () => {
				seen = delta.end;
			},
		};
	}

	async function execute(signal: AbortSignal, onSpawn: () => void): Promise<BashResult> {
		const started = performance.now();
		let exitCode: number | null;
		let timedOut = false;
		try {
			({ exitCode } = await ops.exec(spawn.command, spawn.cwd, {
				onData: handleData,
				onSpawn,
				signal,
				env: spawn.env,
				timeout,
			}));
		} catch (error) {
			// The shell backend reports cancellation as "aborted"; keep that convention local to Bash.
			if (signal.aborted && error instanceof Error && error.message === "aborted") throw signal.reason;
			if (!(error instanceof ShellTimeoutError)) throw error;
			// The shell may have exited before a descendant holding the pipes timed out.
			exitCode = error.shellExit?.exitCode ?? null;
			timedOut = true;
		} finally {
			await finishOutput();
		}
		const wallTimeSeconds = Math.round((performance.now() - started) / 100) / 10;
		return {
			...(await readShellOutput(output)),
			exit_code: exitCode,
			timed_out: timedOut,
			wall_time_seconds: wallTimeSeconds,
		};
	}

	async function start({ signal }: TaskWork) {
		const spawned = Promise.withResolvers<void>();
		const done = execute(signal, spawned.resolve);
		// The backend rejects before spawn on invalid settings, cwd or executable. No receipt in that case.
		void done.catch(spawned.reject);
		await spawned.promise;
		return {
			done,
			view: { title: command },
			progress,
			finish: (value: BashResult) => renderOutput(output.readSince(seen), seen, value),
		};
	}

	try {
		return await ctx.tasks.run({ yieldMs: TASK_INITIAL_WAIT_MS }, start);
	} finally {
		// Yielding ends the preview, not the output capture or the process.
		stopPreview();
	}
}

/** A carriage return redraws one line; CRLF terminates it. Keep the last nonempty frame per delivery. */
function displayOutput(raw: string): string {
	const text = sanitizeBinaryOutput(stripAnsi(raw));
	if (!text.includes("\r")) return text;
	return text
		.split("\n")
		.map((line) => {
			const { start, end } = lastLineFrame(line);
			return line.slice(start, end);
		})
		.join("\n");
}

function renderOutput(delta: OutputDelta, seen: number, value?: BashResult) {
	const lines: string[] = [];
	if (value && seen && delta.end > seen) lines.push(`[Continuing from byte offset ${seen}.]`);
	if (delta.omittedBytes) {
		const head = delta.head ?? "";
		if (head) lines.push(displayOutput(head).replace(/\n$/, ""));
		lines.push(`[Omitted ${delta.omittedBytes} bytes starting at offset ${seen + Buffer.byteLength(head)}.]`);
	}
	const display = displayOutput(delta.content);
	if (display) lines.push(display);
	const file = delta.fullOutputFile;
	if (file?.kind === "saved") lines.push(`[${value ? "Full output" : "Live log"}: ${file.path}]`);
	if (file?.kind === "failed") lines.push(`[Could not save the full output: ${file.error}]`);
	if (value?.timed_out) lines.push("Command timed out.");
	if (value && value.exit_code !== null) lines.push(`Command exited with code ${value.exit_code}`);
	return {
		content: [{ type: "text" as const, text: lines.join("\n") }],
		details: {
			from: seen,
			to: delta.end,
			omittedBytes: delta.omittedBytes,
			file,
			...(value ? { exitCode: value.exit_code, timedOut: value.timed_out } : {}),
		},
		...(value ? { structuredContent: value, isError: value.timed_out || value.exit_code !== 0 } : {}),
	};
}

export default createTaskBashExtension();
