import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

function notify({ session }: Harness, text: string) {
	return session.enqueueNotification({ customType: "notice", content: text, display: false });
}

function delivered(h: Harness): string[] {
	return h.sessionManager.getBranch().flatMap((e) => (e.type === "custom_message" ? [getMessageText(e)] : []));
}

describe("Session notification delivery", () => {
	let harness: Harness;
	async function start(options?: HarnessOptions) {
		harness = await createHarness(options);
		return harness;
	}
	afterEach(() => harness.cleanup());

	it("does not race an async input handler that resumes during settlement", async () => {
		const input = Promise.withResolvers<void>();
		const inputReady = Promise.withResolvers<void>();
		const settling = Promise.withResolvers<void>();
		const settle = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		const running = Promise.withResolvers<void>();
		const h = await start({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (e) => {
						if (e.text === "second") {
							inputReady.resolve();
							await input.promise;
						}
					});
					pi.on("agent_settled", async () => {
						settling.resolve();
						await settle.promise;
					});
				},
			],
		});
		h.setResponses([
			async () => {
				running.resolve();
				await reply.promise;
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("second reply"),
		]);
		const first = h.session.prompt("first");
		await running.promise;
		const second = h.session.prompt("second", { streamingBehavior: "followUp" });
		await inputReady.promise;
		reply.resolve();
		await settling.promise;
		input.resolve();
		await new Promise<void>((resolve) => setImmediate(resolve));
		const early = h.faux.state.callCount;
		settle.resolve();
		await Promise.all([first, second]);
		expect(early).toBe(1);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("keeps terminal and late notifications for explicit input", async () => {
		const h = await start();
		h.setResponses([
			async () => {
				await notify(h, "before error");
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" });
			},
			fauxAssistantMessage("ok"),
		]);
		await h.session.prompt("start");
		await notify(h, "after error");
		expect(delivered(h)).toEqual([]);
		expect(h.faux.state.callCount).toBe(1);
		await h.session.prompt("resume");
		expect(delivered(h)).toEqual(["before error", "after error"]);
	});

	it("keeps the unaccepted suffix when a notification batch is interrupted", async () => {
		const h = await start();
		h.setResponses([
			async () => {
				await notify(h, "first");
				await notify(h, "second");
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("ok"),
		]);
		h.session.subscribe((e) => {
			if (e.type === "message_end" && getMessageText(e.message) === "first") void h.session.abort();
		});
		await h.session.prompt("start");
		expect(delivered(h)).toEqual(["first"]);
		expect(h.faux.state.callCount).toBe(1);
		await notify(h, "late");
		await h.session.prompt("resume");
		expect(delivered(h)).toEqual(["first", "second", "late"]);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("does not publish an idle notification without auth or consume it on failure", async () => {
		const h = await start();
		vi.spyOn(h.session.modelRuntime, "hasConfiguredAuth").mockReturnValueOnce(false);
		vi.spyOn(h.session.modelRuntime, "checkAuth").mockResolvedValueOnce(undefined);
		await expect(notify(h, "needs auth")).rejects.toThrow("No API key");
		expect(h.faux.state.callCount).toBe(0);
		expect(delivered(h)).toEqual([]);
		expect(h.session.isIdle).toBe(true);
		vi.restoreAllMocks();
		h.setResponses([fauxAssistantMessage("ok")]);
		await h.session.prompt("resume");
		expect(delivered(h)).toEqual(["needs auth"]);
	});

	it("retains a burst's unstarted suffix if the idle wakeup is interrupted", async () => {
		const h = await start();
		h.setResponses([fauxAssistantMessage("after restart")]);
		h.session.subscribe((e) => {
			if (e.type === "message_end" && getMessageText(e.message) === "first") void h.session.abort();
		});
		await Promise.all([notify(h, "first"), notify(h, "second"), notify(h, "third")]);
		expect(h.faux.state.callCount).toBe(0);
		expect(delivered(h)).toEqual(["first"]);
		await h.session.prompt("restart");
		expect(delivered(h)).toEqual(["first", "second", "third"]);
	});

	it("does not write a late turn_end draft after the host is disposed", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await start({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", async () => {
						entered.resolve();
						await release.promise;
						return { entries: [{ type: "custom", customType: "late", data: true }] };
					});
				},
			],
		});
		h.setResponses([fauxAssistantMessage("ok")]);
		const running = h.session.prompt("go");
		await entered.promise;
		const leaf = h.sessionManager.getLeafId();
		h.session.dispose();
		release.resolve();
		await running;
		expect(h.sessionManager.getLeafId()).toBe(leaf);
		expect(h.faux.state.callCount).toBe(1);
	});

	it("does not restart a closed session from a late notification", async () => {
		const h = await start();
		await h.session.beginShutdown();
		await expect(notify(h, "too late")).rejects.toThrow("closed");
		await expect(h.session.prompt("late input")).rejects.toThrow("closed");
		expect(h.faux.state.callCount).toBe(0);
		expect(delivered(h)).toEqual([]);
	});

	it("allows an explicit idle extension command to start even after a terminal error", async () => {
		const h = await start();
		h.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
			fauxAssistantMessage("ok"),
		]);
		await h.session.prompt("fail");
		await h.session.sendCustomMessage(
			{ customType: "command", content: "start command", display: true },
			{ triggerTurn: true },
		);
		expect(h.faux.state.callCount).toBe(2);
		expect(delivered(h)).toEqual(["start command"]);
	});

	it("reports a failed settled wakeup separately from the already completed prompt", async () => {
		const h = await start();
		const persist = h.sessionManager._persist.bind(h.sessionManager);
		const failure = Error("wakeup failed");
		const spy = vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
			if (entry.type === "custom_message") throw failure;
			persist(entry);
		});
		const report = vi.spyOn(console, "error").mockImplementation(() => {});
		let sent = false;
		h.session.subscribe((e) => {
			if (e.type === "agent_settled" && !sent) {
				sent = true;
				void notify(h, "deferred");
			}
		});
		h.setResponses([fauxAssistantMessage("ok")]);
		try {
			await expect(h.session.prompt("first")).resolves.toBeUndefined();
			await h.session.waitForIdle();
			expect(report).toHaveBeenCalledWith(expect.any(String), failure);
			expect(h.faux.state.callCount).toBe(1);
			expect(delivered(h)).toEqual([]);
		} finally {
			spy.mockRestore();
			report.mockRestore();
		}
	});

	it("keeps external idle waiters behind all deferred prompts", async () => {
		const h = await start();
		const last = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let sent = false;
		h.session.subscribe((e) => {
			if (e.type !== "agent_settled" || sent) return;
			sent = true;
			void h.session.prompt("a");
			void h.session.prompt("b");
		});
		h.setResponses([
			fauxAssistantMessage("ok"),
			fauxAssistantMessage("a"),
			async () => {
				last.resolve();
				await release.promise;
				return fauxAssistantMessage("b");
			},
		]);
		const firstPrompt = h.session.prompt("first");
		const idle = h.session.waitForIdle();
		const early = await Promise.race([idle.then(() => true), last.promise.then(() => false)]);
		release.resolve();
		await Promise.all([firstPrompt, idle]);
		expect(early).toBe(false);
		expect(h.faux.state.callCount).toBe(3);
	});

	it("does not resurrect a deferred prompt on the next unrelated run", async () => {
		const h = await start();
		let sent = false;
		let stale: Promise<PromiseSettledResult<void>[]> | undefined;
		h.session.subscribe((e) => {
			if (e.type !== "agent_settled" || sent) return;
			sent = true;
			stale = Promise.allSettled([h.session.prompt("stale")]);
			void h.session.abort();
		});
		h.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("next"), fauxAssistantMessage("unwanted")]);
		await h.session.prompt("first");
		await h.session.prompt("unrelated");
		expect(h.faux.state.callCount).toBe(2);
		expect(h.session.messages.map(getMessageText)).not.toContain("stale");
		expect(await stale).toMatchObject([{ status: "rejected", reason: expect.any(Error) }]);
	});

	it("joins an input being prepared rather than starting a competing run", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await start({
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		const requests: string[][] = [];
		h.setResponses([
			(ctx) => {
				requests.push(ctx.messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage("ok");
			},
			fauxAssistantMessage("extra"),
		]);
		const prompt = h.session.prompt("real user");
		await entered.promise;
		await h.session.sendCustomMessage(
			{ customType: "notice", content: "completed", display: false },
			{ triggerTurn: true },
		);
		const callsBeforeRelease = h.faux.state.callCount;
		release.resolve();
		await prompt;
		expect(callsBeforeRelease).toBe(0);
		expect(requests).toEqual([["real user", "completed"]]);
		expect(h.faux.state.callCount).toBe(1);
	});

	it("batches notifications after ordered results independently of the user queue", async () => {
		const h = await start({
			tools: [
				{
					name: "send",
					label: "send",
					description: "send",
					parameters: Type.Object({}),
					async execute() {
						for (const text of ["a", "b", "c"]) await notify(h, text);
						h.session.clearQueue();
						return { content: [{ type: "text", text: "worked" }], details: {} };
					},
				},
			],
		});
		const requests: string[][] = [];
		h.setResponses([
			fauxAssistantMessage([fauxToolCall("send", {}), fauxToolCall("missing", {})], { stopReason: "toolUse" }),
			(ctx) => {
				requests.push(ctx.messages.filter((m) => m.role === "user").map(getMessageText));
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("start");
		expect(h.faux.state.callCount).toBe(2);
		expect(requests).toEqual([["start", "a", "b", "c"]]);
		expect(h.session.messages.filter((m) => m.role !== "system").map((m) => m.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"toolResult",
			"custom",
			"custom",
			"custom",
			"assistant",
		]);
		expect(delivered(h)).toEqual(["a", "b", "c"]);
	});

	it("requests one continuation for a burst during a final answer", async () => {
		const h = await start();
		h.setResponses([
			async () => {
				for (const t of ["a", "b", "c"]) await notify(h, t);
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("ok"),
			fauxAssistantMessage("extra"),
			fauxAssistantMessage("extra"),
		]);
		await h.session.prompt("start");
		expect(h.faux.state.callCount).toBe(2);
		expect(h.eventsOfType("agent_start")).toHaveLength(1);
		expect(delivered(h)).toEqual(["a", "b", "c"]);
	});

	it("acknowledges only accepted drafts and never automatically retries a rejected write", async () => {
		const h = await start();
		const persist = h.sessionManager._persist.bind(h.sessionManager);
		const failure = Error("disk");
		const spy = vi.spyOn(h.sessionManager, "_persist").mockImplementation((entry) => {
			if (entry.type === "custom_message" && entry.content === "b") throw failure;
			persist(entry);
		});
		h.setResponses([
			async () => {
				for (const t of ["a", "b", "c"]) await notify(h, t);
				return fauxAssistantMessage("done");
			},
			fauxAssistantMessage("after resume"),
			fauxAssistantMessage("extra"),
		]);
		try {
			await expect(h.session.prompt("start")).rejects.toBe(failure);
		} finally {
			spy.mockRestore();
		}
		expect(h.faux.state.callCount).toBe(1);
		expect(delivered(h)).toEqual(["a"]);
		await h.session.prompt("resume");
		expect(h.faux.state.callCount).toBe(2);
		expect(delivered(h)).toEqual(["a", "b", "c"]);
	});

	it("does not change a provider retry request or let the user clear a notification", async () => {
		const h = await start({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
		const requests: string[][] = [];
		h.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "timeout" }),
			...Array.from({ length: 2 }, () => (ctx: { messages: unknown[] }) => {
				requests.push(ctx.messages.map(getMessageText).filter(Boolean));
				return fauxAssistantMessage("recovered");
			}),
		]);
		h.session.subscribe((e) => {
			if (e.type === "auto_retry_start") {
				void notify(h, "notice");
				h.session.clearQueue();
			}
		});
		await h.session.prompt("start");
		expect(requests).toHaveLength(2);
		expect(requests[0]).not.toContain("notice");
		expect(requests[1]).toContain("notice");
		expect(delivered(h)).toEqual(["notice"]);
	});

	it("keeps a result arriving after navigation bound to the branch where work began", async () => {
		const h = await start();
		h.sessionManager.appendMessage(userMsg("first"));
		const target = h.sessionManager.appendMessage(assistantMsg("answer"));
		h.sessionManager.appendMessage(userMsg("old"));
		const source = h.sessionManager.appendMessage(assistantMsg("answer 2"));
		h.session.refreshContext();
		h.setResponses([fauxAssistantMessage("new branch"), fauxAssistantMessage("noticed")]);
		await h.session.navigateTree(target);
		await h.session.enqueueNotification({ customType: "note", content: "old result", display: false }, source);
		await h.session.prompt("unrelated");
		expect(delivered(h)).toEqual([]);
		await h.session.navigateTree(source);
		await h.session.waitForIdle();
		expect(delivered(h)).toEqual(["old result"]);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("holds an old-branch notification until its source is reachable again", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await start({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", async () => {
						entered.resolve();
						await release.promise;
					});
				},
			],
		});
		h.sessionManager.appendMessage(userMsg("first"));
		const target = h.sessionManager.appendMessage(assistantMsg("answer"));
		h.sessionManager.appendMessage(userMsg("old"));
		const source = h.sessionManager.appendMessage(assistantMsg("answer 2"));
		h.session.refreshContext();
		h.setResponses([fauxAssistantMessage("noticed")]);
		const switching = h.session.navigateTree(target);
		await entered.promise;
		await notify(h, "old result");
		release.resolve();
		await switching;
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(0);
		expect(delivered(h)).toEqual([]);
		await h.session.navigateTree(source);
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(1);
		expect(delivered(h)).toEqual(["old result"]);
	});

	it("delivers only after manual compaction finishes", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await start({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }) => {
						entered.resolve();
						await release.promise;
						return {
							compaction: {
								summary: "short",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		h.sessionManager.appendMessage(userMsg("long user prompt"));
		h.sessionManager.appendMessage(assistantMsg("long answer"));
		h.session.refreshContext();
		h.setResponses([fauxAssistantMessage("noticed")]);
		const compact = h.session.compact();
		await Promise.race([entered.promise, compact]);
		await notify(h, "finished");
		const before = h.faux.state.callCount;
		release.resolve();
		await compact;
		await h.session.waitForIdle();
		expect(before).toBe(0);
		expect(h.faux.state.callCount).toBe(1);
		expect(delivered(h)).toEqual(["finished"]);
	});
});
