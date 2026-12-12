// Real subagents extension against the suite's faux provider, with controlled turn ordering.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import subagents from "../../src/extensions/subagents/index.ts";
import { ACTIVITY_ENTRY_TYPE, MAILBOX_MESSAGE_TYPE } from "../../src/extensions/subagents/mailbox.ts";
import { createHarness, createTestUiContext, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

let h: Harness;
let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(async () => {
	vi.useRealTimers();
	await h.session.abort();
	await emitSessionShutdownEvent(h.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
	h.cleanup();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

async function setup(mode: "print" | "tui" = "print", ...extensions: ExtensionFactory[]) {
	const boundary = Promise.withResolvers<void>();
	const child = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	let rootStep = 0;
	const reply: FauxResponseStep = async (context) => {
		if (context.messages.some((m) => m.role === "user" && getMessageText(m).includes("initial task"))) {
			child.resolve();
			await finish.promise;
			return fauxAssistantMessage("worker report");
		}
		rootStep++;
		if (rootStep === 1)
			return fauxAssistantMessage([fauxToolCall("spawn_agent", { task_name: "worker", message: "initial task" })], {
				stopReason: "toolUse",
			});
		return fauxAssistantMessage(`root step ${rootStep}`);
	};
	h = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.on("agent_before_settle", (event) => {
					if (rootStep !== 2) return;
					boundary.resolve();
					return { entries: [...event.entries, { type: "custom", customType: "other:marker", data: 42 }] };
				});
			},
			subagents,
			...extensions,
		],
	});
	await h.session.bindExtensions({ mode, uiContext: mode === "tui" ? createTestUiContext() : undefined });
	h.setResponses([reply, reply, reply, reply]);
	const run = h.session.prompt("start");
	await Promise.all([boundary.promise, child.promise]);
	return { run, release: () => finish.resolve() };
}

function receipts() {
	return h.sessionManager
		.getBranch()
		.filter((e) => e.type === "custom_message" && e.customType === MAILBOX_MESSAGE_TYPE);
}

async function finishWorker(release: () => void) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	release();
	await vi.advanceTimersByTimeAsync(500);
	expect(h.sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === ACTIVITY_ENTRY_TYPE)).toBe(
		true,
	);
}

describe("mail at settlement", () => {
	it("appends to prior proposals and continues once in print mode", async () => {
		const { run, release } = await setup();
		release();
		await run;
		const entries = h.sessionManager.getBranch();
		expect(entries.some((e) => e.type === "custom" && e.customType === "other:marker")).toBe(true);
		expect(receipts()).toHaveLength(1);
		expect(h.session.messages.map(getMessageText).join("\n")).toContain("worker report");
		expect(getAssistantTexts(h).at(-1)).toBe("root step 3");
	});
	it("unblocks abort before the child completes in print mode", async () => {
		const { run, release } = await setup();
		try {
			await h.session.abort();
			await run;
			expect(getAssistantTexts(h).at(-1)).toBe("root step 2");
			expect(h.eventsOfType("agent_settled").at(-1)?.aborted).toBe(true);
		} finally {
			await finishWorker(release);
		}
		expect(h.getPendingResponseCount()).toBe(1);
		expect(receipts()).toHaveLength(0);
	});
	it("keeps a late result queued after a UI interrupt until the next user request", async () => {
		const { run, release } = await setup("tui");
		await run;
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<void>();
		const requests: string[] = [];
		h.setResponses([
			async () => {
				started.resolve();
				await response.promise;
				return fauxAssistantMessage("interrupted");
			},
			(context) => {
				requests.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("continued");
			},
		]);
		const next = h.session.prompt("new instructions");
		await started.promise;
		const stopping = h.session.abort();
		response.resolve();
		await Promise.all([stopping, next]);
		expect(h.eventsOfType("agent_settled").at(-1)?.aborted).toBe(true);
		await finishWorker(release);
		expect(requests).toHaveLength(0);
		expect(receipts()).toHaveLength(0);
		await h.session.prompt("resume");
		await vi.advanceTimersByTimeAsync(500);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("resume");
		expect(requests[0].match(/worker report/g)).toHaveLength(1);
		expect(receipts()).toHaveLength(1);
		expect(getAssistantTexts(h).at(-1)).toBe("continued");
	});

	it.each(["complete", "cancel", "user prompt", "threshold"] as const)(
		"defers a worker result across compaction and delivers it once (%s)",
		async (outcome) => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const { run, release } = await setup("tui", (pi) => {
				pi.on("session_before_compact", async ({ signal, preparation }) => {
					signal.addEventListener("abort", () => finish.resolve(), { once: true });
					started.resolve();
					await finish.promise;
					return {
						compaction: {
							summary: "checkpoint",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					};
				});
			});
			await run;
			// Force the pre-prompt threshold check for one request only.
			const automatic = outcome === "threshold";
			h.settingsManager.applyOverrides({
				compaction: { keepRecentTokens: 1, reserveTokens: automatic ? h.getModel().contextWindow : 0 },
			});
			const compacting = automatic ? h.session.prompt("continue") : h.session.compact();
			await started.promise;
			await finishWorker(release);
			expect(h.session.isCompacting).toBe(true);
			expect(h.session.isStreaming).toBe(automatic);
			expect(receipts()).toHaveLength(0);
			expect(h.getPendingResponseCount()).toBe(1);
			if (outcome === "cancel") {
				h.session.abortCompaction();
				await expect(compacting).rejects.toThrow("Compaction cancelled");
			} else {
				h.settingsManager.applyOverrides({ compaction: { reserveTokens: 0 } });
				finish.resolve();
				await compacting;
				expect(h.eventsOfType("compaction_end")).toMatchObject([
					{ reason: automatic ? "threshold" : "manual", result: { summary: "checkpoint" } },
				]);
			}
			if (outcome === "user prompt") await h.session.prompt("continue");
			await vi.advanceTimersByTimeAsync(1000);
			await h.session.waitForIdle();
			expect(receipts()).toHaveLength(1);
			expect(
				h.session.messages
					.map(getMessageText)
					.join("\n")
					.match(/worker report/g),
			).toHaveLength(1);
			expect(getAssistantTexts(h).at(-1)).toBe("root step 3");
			expect(h.eventsOfType("agent_start")).toHaveLength(2);
			expect(h.eventsOfType("compaction_end").at(-1)?.aborted).toBe(outcome === "cancel");
		},
	);

	it("wakes an idle UI root only once on a terminal result", async () => {
		const { run, release } = await setup("tui");
		await run;
		expect(getAssistantTexts(h).at(-1)).toBe("root step 2");
		release();
		await vi.waitFor(() => expect(getAssistantTexts(h).at(-1)).toBe("root step 3"));
		await h.session.waitForIdle();
		expect(
			h.session.messages.filter((m) => m.role === "custom" && m.customType === MAILBOX_MESSAGE_TYPE),
		).toHaveLength(1);
	});
});
