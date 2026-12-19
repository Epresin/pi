// Test-only registry inspection. Production exposes no list operation to the model.
import { setImmediate } from "node:timers/promises";
import { Type } from "typebox";
import { vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";

export function inspectTasks(pi: ExtensionAPI) {
	pi.registerTool({
		name: "inspect_tasks",
		label: "Inspect",
		description: "Inspect the task registry for assertions",
		exposure: "model-only",
		parameters: Type.Object({}),
		async execute(_args, { tasks }) {
			return tasks.list();
		},
	});
}

export function text(value: string) {
	return { content: [{ type: "text" as const, text: value }], details: {} };
}

/** Advance one 5-second window without changing the clock of the real shell or QuickJS worker. */
export async function expireWait<T>(wait: () => Promise<T>): Promise<T> {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const pending = wait();
		await setImmediate();
		await vi.advanceTimersByTimeAsync(5_000);
		return await pending;
	} finally {
		vi.useRealTimers();
	}
}
