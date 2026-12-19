import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";

function hookGate() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		pause: async () => {
			entered.resolve();
			await release.promise;
		},
		entered: entered.promise,
		release: release.resolve,
	};
}

function pauseInput(gate: ReturnType<typeof hookGate>) {
	return createHarness({
		extensionFactories: [
			(pi) => {
				pi.on("input", gate.pause);
			},
		],
	});
}

function seedHistory({ sessionManager, session }: Harness) {
	sessionManager.appendMessage(userMsg("first"));
	const target = sessionManager.appendMessage(assistantMsg("first reply"));
	sessionManager.appendMessage(userMsg("second"));
	sessionManager.appendMessage(assistantMsg("second reply"));
	session.refreshContext();
	return target;
}

// A competing operation must reject without waiting for the paused hook to return.
async function expectBlocked(gate: ReturnType<typeof hookGate>, operations: Promise<unknown>[]) {
	const results = Promise.allSettled(operations);
	try {
		const early = await Promise.race([results, setImmediate()]);
		expect(early?.map((result) => result.status)).toEqual(operations.map(() => "rejected"));
	} finally {
		gate.release();
		await results;
	}
}

describe("AgentSession operation coordination", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("keeps input preflight busy and rejects compaction and reload without interrupting the prompt", async () => {
		const gate = hookGate();
		harness = await pauseInput(gate);
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("done")]);
		const prompt = session.prompt("start");
		await Promise.race([gate.entered, prompt]);
		const idle = session.waitForIdle();
		const wasIdle = session.isIdle;
		const returned = await Promise.race([idle.then(() => true), setImmediate(false)]);
		try {
			await expectBlocked(gate, [session.compact(), session.reload()]);
		} finally {
			await Promise.all([prompt, idle]);
		}
		expect(wasIdle).toBe(false);
		expect(returned).toBe(false);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(1);
		expect(session.isIdle).toBe(true);
	});

	it.each(["abort", "dispose"] as const)("does not start a prompt after %s during input", async (operation) => {
		const gate = hookGate();
		harness = await pauseInput(gate);
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("unexpected")]);
		const prompt = session.prompt("start");
		await Promise.race([gate.entered, prompt]);
		const stopped = session[operation]();
		gate.release();
		await Promise.all([Promise.allSettled([prompt]), stopped]);
		if (operation === "dispose") await expect(session.prompt("again")).rejects.toThrow();
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(0);
		expect(getUserTexts(harness)).toEqual([]);
	});

	it("keeps settlement idle for extensions but makes external abort and idle wait for the hook", async () => {
		const gate = hookGate();
		let idleInHook: boolean | undefined;
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async (_event, ctx) => {
						if (idleInHook !== undefined) return;
						idleInHook = ctx.isIdle();
						pi.sendMessage({ customType: "note", content: "deferred", display: false }, { triggerTurn: true });
						await gate.pause();
					});
				},
			],
		});
		const { session } = harness;
		const seen: string[][] = [];
		harness.setResponses([
			fauxAssistantMessage("done"),
			(ctx) => {
				seen.push(ctx.messages.map(getMessageText));
				return fauxAssistantMessage("resumed");
			},
		]);
		const prompt = session.prompt("start");
		await Promise.race([gate.entered, prompt]);
		const idle = session.waitForIdle();
		const abort = session.abort();
		const early = await Promise.race([idle.then(() => "idle"), abort.then(() => "abort"), setImmediate()]);
		gate.release();
		await Promise.all([prompt, idle, abort]);
		expect(idleInHook).toBe(true);
		expect(early).toBeUndefined();
		expect(harness.faux.state.callCount).toBe(1);
		await session.prompt("resume");
		expect(harness.faux.state.callCount).toBe(2);
		expect(seen[0]).toContain("resume");
		expect(seen[0].filter((text) => text === "deferred")).toHaveLength(1);
	});

	it("reserves reload through session_shutdown and releases external idle waiters afterwards", async () => {
		const gate = hookGate();
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_shutdown", async (event) => {
						if (event.reason === "reload") await gate.pause();
					});
				},
			],
		});
		const { session } = harness;
		const target = seedHistory(harness);
		harness.setResponses([fauxAssistantMessage("unexpected")]);
		const reload = session.reload();
		await Promise.race([gate.entered, reload]);
		const idle = session.waitForIdle();
		const returned = await Promise.race([idle.then(() => true), setImmediate(false)]);
		try {
			await expectBlocked(gate, [session.prompt("unexpected"), session.reload(), session.navigateTree(target)]);
		} finally {
			await Promise.all([reload, idle]);
		}
		expect(returned).toBe(false);
		expect(session.isIdle).toBe(true);
		expect(getUserTexts(harness)).toEqual(["first", "second"]);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it.each(["success", "terminal", "aborted"] as const)(
		"accepts a fresh prompt during %s settlement and waits for its run",
		async (outcome) => {
			const gate = hookGate();
			const reply = hookGate();
			harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("agent_settled", gate.pause);
					},
				],
			});
			const { session } = harness;
			harness.setResponses([
				async () => {
					if (outcome === "aborted") void session.abort();
					return outcome === "terminal"
						? fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" })
						: fauxAssistantMessage("ok");
				},
				async () => {
					await reply.pause();
					return fauxAssistantMessage("new reply");
				},
			]);
			const first = session.prompt("first");
			await gate.entered;
			const second = session.prompt("new request");
			const early = await Promise.race([second.then(() => true), setImmediate(false)]);
			gate.release();
			const result = await Promise.race([reply.entered.then(() => "started"), second.then(() => "returned")]);
			reply.release();
			await Promise.all([first, second]);
			expect(early).toBe(false);
			expect(result).toBe("started");
			expect(getUserTexts(harness)).toEqual(["first", "new request"]);
			expect(harness.faux.state.callCount).toBe(2);
		},
	);

	it.each(["abort", "dispose"] as const)(
		"rejects an earlier deferred prompt on %s instead of losing or replaying it",
		async (operation) => {
			const gate = hookGate();
			harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("agent_settled", gate.pause);
					},
				],
			});
			const { session } = harness;
			harness.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("next")]);
			const first = session.prompt("first");
			await gate.entered;
			const stale = Promise.allSettled([session.prompt("stale")]);
			const stopped = session[operation]();
			gate.release();
			await Promise.all([first, stopped]);
			expect(await stale).toMatchObject([{ status: "rejected", reason: expect.any(Error) }]);
			if (operation === "abort") await session.prompt("next");
			expect(getUserTexts(harness)).not.toContain("stale");
		},
	);

	it("does not deadlock a hook that awaits its own deferred prompt", async () => {
		let once = false;
		const run = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						if (once) return;
						once = true;
						await setImmediate();
						await run.session.prompt("from hook");
					});
				},
			],
		});
		harness = run;
		run.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("new reply")]);
		await run.session.prompt("first");
		expect(getUserTexts(run)).toEqual(["first", "from hook"]);
	});

	it("gives a public settled observer the real outcome of a fresh prompt after failure", async () => {
		harness = await createHarness();
		const { session } = harness;
		let result: Promise<PromiseSettledResult<void>[]> | undefined;
		session.subscribe((event) => {
			if (event.type === "agent_settled" && !result) result = Promise.allSettled([session.prompt("fresh")]);
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
			fauxAssistantMessage("reply"),
		]);
		await session.prompt("first");
		expect(await result).toEqual([{ status: "fulfilled", value: undefined }]);
		expect(getUserTexts(harness)).toEqual(["first", "fresh"]);
	});

	it("allows a deferred command to wait for the previous run without waiting for later prompts", async () => {
		const hook = hookGate();
		const command = hookGate();
		const idle = Promise.withResolvers<void>();
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", hook.pause);
					pi.registerCommand("after-idle", {
						handler: async (_args, ctx) => {
							await command.pause();
							await ctx.waitForIdle();
							idle.resolve();
						},
					});
				},
			],
		});
		const { session } = harness;
		await session.bindExtensions({
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async () => ({ cancelled: true }),
				fork: async () => ({ cancelled: true }),
				navigateTree: async () => ({ cancelled: true }),
				switchSession: async () => ({ cancelled: true }),
				reload: async () => {},
			},
		});
		harness.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("later")]);
		const first = session.prompt("first");
		await hook.entered;
		const firstCommand = session.prompt("/after-idle");
		const later = session.prompt("later");
		const outcomes = Promise.allSettled([first, firstCommand, later]);
		hook.release();
		await command.entered;
		const waiter = session.waitForIdle();
		const reload = await session.reload().then(
			() => "accepted",
			() => "rejected",
		);
		const idleTooEarly = await Promise.race([waiter.then(() => true), setImmediate(false)]);
		command.release();
		const commandFinished = await Promise.race([idle.promise.then(() => true), setImmediate(false)]);
		if (!commandFinished) void session.abort();
		expect(reload).toBe("rejected");
		expect(idleTooEarly).toBe(false);
		expect(commandFinished).toBe(true);
		expect((await outcomes).map((o) => o.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
		await waiter;
		expect(getUserTexts(harness)).toEqual(["first", "later"]);
	});

	it("does not switch branches after abort during session_before_tree without a summary", async () => {
		const gate = hookGate();
		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", gate.pause);
				},
			],
		});
		const target = seedHistory(harness);
		const { session, sessionManager } = harness;
		const leaf = sessionManager.getLeafId();
		const navigation = session.navigateTree(target);
		await Promise.race([gate.entered, navigation]);
		const abort = session.abort();
		gate.release();
		const [result] = await Promise.all([navigation, abort]);
		expect(result).toMatchObject({ cancelled: true, aborted: true });
		expect(sessionManager.getLeafId()).toBe(leaf);
		expect(getUserTexts(harness)).toEqual(["first", "second"]);
	});
});
