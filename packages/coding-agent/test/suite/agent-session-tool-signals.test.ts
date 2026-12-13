import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { createHarness, getMessageText } from "./harness.ts";

interface Invocation {
	ctx: ExtensionToolContext;
	signal: AbortSignal | undefined;
}

async function startJob() {
	const parent = Promise.withResolvers<Invocation>();
	const nested = Promise.withResolvers<Invocation>();
	const finishParent = Promise.withResolvers<void>();
	const finishNested = Promise.withResolvers<void>();
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "job",
					label: "Job",
					description: "Run a background job.",
					parameters: Type.Object({}),
					background: { mode: "always" },
					async execute(_id, _args, signal, _update, ctx) {
						parent.resolve({ ctx, signal });
						await finishParent.promise;
						return { content: [], details: {} };
					},
				});
				pi.registerTool({
					name: "nested",
					label: "Nested",
					description: "Wait for release.",
					parameters: Type.Object({}),
					async execute(_id, _args, signal, _update, ctx) {
						nested.resolve({ ctx, signal });
						await finishNested.promise;
						signal?.throwIfAborted();
						return { content: [], details: {} };
					},
				});
			},
		],
	});
	onTestFinished(() => {
		harness.cleanup();
		finishNested.resolve();
		finishParent.resolve();
	});
	await harness.session.bindExtensions({});
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("job", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("running"),
	]);
	await harness.session.prompt("start");
	return { harness, job: await parent.promise, nested: nested.promise, finishNested: finishNested.resolve };
}

describe("Extension tool cancellation", () => {
	it("keeps the job signal across turns while contexts without a tool signal follow the current run", async () => {
		const { harness, job } = await startJob();
		const { session } = harness;
		const fallback = session.extensionRunner.createToolContext("direct", undefined);
		expect(job.signal).toBeDefined();
		expect(job.ctx.signal).toBe(job.signal);
		expect(fallback.signal).toBeUndefined();
		let runSignal: AbortSignal | undefined;
		let fallbackSignal: AbortSignal | undefined;
		let jobSignal: AbortSignal | undefined;
		harness.setResponses([
			() => {
				runSignal = session.agent.signal;
				fallbackSignal = fallback.signal;
				jobSignal = job.ctx.signal;
				return fauxAssistantMessage("another turn");
			},
		]);
		await session.prompt("next");
		expect(runSignal).toBeDefined();
		expect(fallbackSignal).toBe(runSignal);
		expect(jobSignal).toBe(job.signal);
		expect(jobSignal).not.toBe(runSignal);
		expect(fallback.signal).toBeUndefined();
		await session.reload();
		expect(job.signal?.aborted).toBe(true);
		expect(() => job.ctx.signal).toThrow("stale");
		await expect(job.ctx.executeTool("nested", {})).rejects.toThrow("stale");
	});

	it.each(["job", "nested"])("stops nested work when the %s signal aborts", async (source) => {
		const { harness, job, nested, finishNested } = await startJob();
		const { session } = harness;
		// Pause automatic delivery without cancelling the detached job.
		await session.abort();
		const controller = new AbortController();
		const pending = job.ctx.executeTool("nested", {}, { signal: controller.signal });
		const child = await nested;
		expect(child.ctx.signal).toBe(child.signal);
		expect(child.signal?.aborted).toBe(false);
		if (source === "job") {
			expect(session.cancelBackgroundTask(session.getBackgroundTasks()[0].id)).toBe(true);
			expect(controller.signal.aborted).toBe(false);
		} else {
			controller.abort();
			expect(job.signal?.aborted).toBe(false);
		}
		expect(child.signal?.aborted).toBe(true);
		finishNested();
		expect((await pending).isError).toBe(true);

		const late = await job.ctx.executeTool("nested", {}, { signal: controller.signal });
		expect(late.isError).toBe(true);
		expect(getMessageText(late.result)).toContain("aborted");
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toEqual(["job", "nested"]);
	});
});
