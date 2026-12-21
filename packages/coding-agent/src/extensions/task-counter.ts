// Opt-in Task example: ./pi-test.sh -e packages/coding-agent/src/extensions/task-counter.ts --tools 'counter__*,wait,cancel'
import { setTimeout as delay } from "node:timers/promises";
import { type Static, Type } from "typebox";
import { defineTool, type ExtensionAPI } from "../core/extensions/types.ts";
import type { TaskAction, TaskWork, ToolTasks } from "../core/tasks/runtime.ts";

const INITIAL_WAIT_MS = { min: 5_000, default: 10_000, max: 300_000 } as const;
const counter = Type.Object(
	{
		count: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Last number, default 5." })),
		interval_ms: Type.Optional(
			Type.Integer({ minimum: 0, maximum: 60_000, description: "Delay before each number, default 100 ms." }),
		),
		pause_at: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 100,
				description:
					"Only if asked to pause: stop after this number until sent yes. Requires an interactive caller.",
			}),
		),
		wait_ms: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: `Initial wait in ms. Default ${INITIAL_WAIT_MS.default}; clamped to ${INITIAL_WAIT_MS.min}–${INITIAL_WAIT_MS.max}. Returns the result as soon as ready, or a receipt if still running.`,
			}),
		),
	},
	{ additionalProperties: false },
);
const output = Type.Object({ values: Type.Array(Type.Integer()) });
const taskId = Type.String({ minLength: 1, description: "Copy the counter ID from its receipt or input request." });
const metadata = {
	namespace: { name: "counter", description: "Count from 1 with tools.counter.run(args)." },
	constrainedSampling: { type: "json_schema", strict: "prefer" },
} as const;

type Count = Static<typeof counter>;

/** Scripts always await the full count. Only the model can set a wait window or send input. */
export default function taskCounter(pi: ExtensionAPI): void {
	const send = defineTool({
		...metadata,
		name: "counter__send",
		label: "Resume counter",
		exposure: "model-only",
		description: "Resume a paused counter. Use the counter ID from the input request.",
		parameters: Type.Object(
			{ task_id: taskId, input: Type.Enum(["yes"], { type: "string" }) },
			{ additionalProperties: false },
		),
		execute: ({ task_id, input }, { tasks }) => tasks.act(task_id, "send", input),
	});
	pi.registerTool({
		...metadata,
		name: "counter__run",
		label: "Counter",
		parameters: counter,
		taskControls: { send },
		outputSchema: output,
		description: 'Count from 1. To count to 10 use just {"count":10}. Omit unused fields (null if required).',
		nested: {
			description: "Count from 1. Resolves with all numbers.",
			parameters: Type.Omit(counter, ["wait_ms"], { additionalProperties: false }),
		},
		promptSnippet: "Count from 1",
		execute: (args, { tasks }) => runCounter(args, tasks),
	});
	pi.registerTool(send);
}

function runCounter(
	{ count = 5, interval_ms = 100, pause_at, wait_ms = INITIAL_WAIT_MS.default }: Count,
	tasks: ToolTasks,
) {
	if (pause_at !== undefined && pause_at > count) throw new Error("pause_at exceeds count");
	if (!Number.isSafeInteger(wait_ms) || wait_ms < 0) throw new Error("Invalid task wait duration");
	const yieldMs = Math.min(INITIAL_WAIT_MS.max, Math.max(INITIAL_WAIT_MS.min, wait_ms));
	const numbers: number[] = [];
	let seen = 0;
	const actions: Record<string, TaskAction> = {};

	async function run(work: TaskWork) {
		const { signal } = work;
		for (let i = 1; i <= count; i++) {
			if (interval_ms) await delay(interval_ms, undefined, { signal });
			signal.throwIfAborted();
			numbers.push(i);
			// A live preview is not committed progress and must not advance the cursor.
			work.update(text(`running${i}`));
			if (i !== pause_at) continue;
			const clear = work.requestInput(
				`Use counter__send({"task_id":"${work.taskId}","input":"yes"}) to continue.`,
				"send",
			);
			const input = Promise.withResolvers<void>();
			// List and accept send only while this prompt is outstanding.
			actions.send = (answer) => {
				if (answer !== "yes") throw new Error("Expected yes");
				input.resolve();
				return { result: text("Input accepted.") };
			};
			const abort = () => input.reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			try {
				await input.promise;
			} finally {
				delete actions.send;
				clear();
				signal.removeEventListener("abort", abort);
			}
		}
		return numbers;
	}

	function progress() {
		// More numbers can arrive between preparing this response and committing it.
		const end = numbers.length;
		if (end === seen) return;
		return {
			content: text(lines(numbers.slice(seen, end))).content,
			accept: () => {
				seen = end;
			},
		};
	}

	return tasks.run<number[]>({ yieldMs }, (work) => ({
		done: run(work),
		actions,
		progress,
		finish: (values) => ({
			...text(`${lines(values.slice(seen))}Counted ${values.length}.`),
			structuredContent: { values },
		}),
	}));
}

function lines(values: number[]): string {
	return values.map((n) => `running${n}\n`).join("");
}

function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}
