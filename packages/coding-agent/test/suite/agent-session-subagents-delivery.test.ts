// Real subagents extension against the suite's faux provider, with controlled turn ordering.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import subagents from "../../src/extensions/subagents/index.ts";
import { MAILBOX_MESSAGE_TYPE } from "../../src/extensions/subagents/mailbox.ts";
import { createHarness, createTestUiContext, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

let h: Harness;
let agentDir: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});
afterEach(async () => {
	await h.session.abort();
	await emitSessionShutdownEvent(h.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
	h.cleanup();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

async function setup(mode: "print" | "tui" = "print") {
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
		],
	});
	await h.session.bindExtensions({ mode, uiContext: mode === "tui" ? createTestUiContext() : undefined });
	h.setResponses([reply, reply, reply, reply]);
	const run = h.session.prompt("start");
	await Promise.all([boundary.promise, child.promise]);
	return { run, release: () => finish.resolve() };
}

describe("mail at settlement", () => {
	it("appends to prior proposals and continues once in print mode", async () => {
		const { run, release } = await setup();
		release();
		await run;
		const entries = h.sessionManager.getBranch();
		expect(entries.some((e) => e.type === "custom" && e.customType === "other:marker")).toBe(true);
		const mail = entries.filter((e) => e.type === "custom_message" && e.customType === MAILBOX_MESSAGE_TYPE);
		expect(mail).toHaveLength(1);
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
			release();
		}
	});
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
