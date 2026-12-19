import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

function failOnce(manager: SessionManager, matches: (entry: SessionEntry) => boolean) {
	const failure = new Error("timeout");
	const persist = manager._persist.bind(manager);
	let failed = false;
	vi.spyOn(manager, "_persist").mockImplementation((entry) => {
		if (!failed && matches(entry)) {
			failed = true;
			throw failure;
		}
		persist(entry);
	});
	return failure;
}

describe("AgentSession write recovery", () => {
	let harness: Harness | undefined;
	let directory: string;

	async function start(options: HarnessOptions = {}) {
		directory = mkdtempSync(join(tmpdir(), "pi-write-recovery-"));
		harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
			...options,
			sessionManager: SessionManager.create(directory, directory),
		});
		await harness.session.bindExtensions({});
		return harness;
	}

	afterEach(() => {
		vi.restoreAllMocks();
		harness?.cleanup();
		harness = undefined;
		rmSync(directory, { recursive: true, force: true });
	});

	it("rejects a routing state write before the provider call without recording a second failure", async () => {
		const { session, sessionManager, faux } = await start({
			models: [{ id: "physical" }],
			extensionFactories: [
				(pi) => {
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						thinkingLevels: ["low"],
						contextWindow: 50_000,
						route: (_request, ctx) => ({
							model: ctx.modelRegistry.find("faux", "physical")!,
							thinkingLevel: "off",
							state: { turn: 1 },
						}),
					});
				},
			],
		});
		await session.setModel(session.modelRuntime.getModel("router", "auto")!);
		const failure = failOnce(sessionManager, (entry) => entry.type === "custom");
		await expect(session.prompt("route")).rejects.toBe(failure);
		expect(faux.state.callCount).toBe(0);
		expect(session.messages.at(-1)?.role).toBe("user");
	});

	it("reports a withdrawn queue-only turn to extensions without a second boundary", async () => {
		const turns: string[] = [];
		const run = await start({
			extensionFactories: [
				(pi) => {
					pi.on("turn_start", (event) => {
						turns.push(`start:${event.turnIndex}`);
					});
					pi.on("turn_end", (event) => {
						turns.push(`end:${event.turnIndex}`);
					});
					pi.on("turn_cancelled", (event) => {
						turns.push(`cancel:${event.turnIndex}`);
					});
				},
			],
		});
		run.setResponses([
			async () => {
				await run.session.followUp("withdrawn");
				return fauxAssistantMessage("reply");
			},
		]);
		run.session.subscribe((e) => {
			if (e.type === "turn_start" && run.faux.state.callCount) run.session.clearQueue();
		});
		await run.session.prompt("start");
		expect(turns).toEqual(["start:0", "end:0", "start:1", "cancel:1"]);
		expect(run.faux.state.callCount).toBe(1);
	});

	it("rejects a turn_end write failure after a tool result without synthesizing a provider failure", async () => {
		const { session, sessionManager, setResponses, eventsOfType, faux } = await start({
			tools: [
				{
					name: "probe",
					label: "Probe",
					description: "Return a result",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				},
			],
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", ({ toolResults }) => {
						if (toolResults.length)
							return { entries: [{ type: "custom", customType: "probe-note", data: true }] };
					});
				},
			],
		});
		const failure = failOnce(sessionManager, (entry) => entry.type === "custom" && entry.customType === "probe-note");
		setResponses([
			fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("unexpected retry"),
		]);

		await expect(session.prompt("run")).rejects.toBe(failure);
		expect(faux.state.callCount).toBe(1);
		expect(eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(eventsOfType("agent_end")).toHaveLength(1);
		expect(eventsOfType("agent_settled")).toHaveLength(1);
		const disk = SessionManager.open(sessionManager.getSessionFile()!, directory);
		expect(
			disk
				.getEntries()
				.flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
				.filter((message) => message.role === "assistant" || message.role === "toolResult"),
		).toMatchObject([
			{ role: "assistant", stopReason: "toolUse" },
			{ role: "toolResult", toolName: "probe", isError: false },
		]);
		expect(session.messages).toEqual(disk.buildSessionProjection().messages);
	});

	it.each(["context_edit", "assistant"])(
		"ends a retry when writing its %s fails and restores the next prompt's budget",
		async (target) => {
			const run = await start();
			const { session, sessionManager, setResponses, eventsOfType } = run;
			const failure = failOnce(sessionManager, (entry) =>
				target === "context_edit"
					? entry.type === "context_edit"
					: entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop",
			);
			const timeout = fauxAssistantMessage("", { stopReason: "error", errorMessage: "timeout" });
			setResponses([timeout, fauxAssistantMessage("retry reply")]);
			await expect(session.prompt("first")).rejects.toBe(failure);
			expect(session.retryAttempt).toBe(0);
			expect(session.isRetrying).toBe(false);
			expect(eventsOfType("auto_retry_end")).toMatchObject([{ success: false, attempt: 1 }]);

			setResponses([timeout, fauxAssistantMessage("recovered")]);
			await session.prompt("second");
			expect(eventsOfType("auto_retry_start").map((event) => event.attempt)).toEqual([1, 1]);
			expect(eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([false, true]);
			expect(getAssistantTexts(run).at(-1)).toBe("recovered");
		},
	);

	it.each(["custom", "bash"])("resumes deferred %s writes at the first uncommitted item", async (kind) => {
		const { session, sessionManager, setResponses } = await start();
		const failure = failOnce(sessionManager, (entry) =>
			kind === "custom"
				? entry.type === "custom_message" && entry.content === "B"
				: entry.type === "message" && entry.message.role === "bashExecution" && entry.message.output === "B",
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("first reply");
			},
			fauxAssistantMessage("next reply"),
		]);
		const first = session.prompt("start");
		await entered.promise;
		try {
			for (const value of ["A", "B", "C"]) {
				if (kind === "custom") {
					await session.sendCustomMessage(
						{ customType: "note", content: value, display: false, details: {} },
						{ triggerTurn: false },
					);
				} else {
					session.recordBashResult(`echo ${value}`, {
						output: value,
						exitCode: 0,
						cancelled: false,
						truncated: false,
					});
				}
			}
		} finally {
			release.resolve();
		}
		await expect(first).rejects.toBe(failure);
		await session.prompt("next");
		const disk = SessionManager.open(sessionManager.getSessionFile()!, directory);
		const values = disk.getEntries().flatMap((entry) => {
			if (entry.type === "custom_message") return [getMessageText(entry)];
			if (entry.type === "message" && entry.message.role === "bashExecution") return [entry.message.output];
			return [];
		});
		expect(values).toEqual(["A", "B", "C"]);
		expect(session.messages).toEqual(disk.buildSessionProjection().messages);
	});
});
