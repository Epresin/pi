// Exercise the built-in agent tool from real Codemode workers, with faux responses for every session.
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { BACKGROUND_COMPLETION, BACKGROUND_RESULT } from "../../src/core/background-results.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import codemode from "../../src/extensions/codemode/index.ts";
import subagents from "../../src/extensions/subagents/index.ts";
import { createHarness, getMessageText } from "./harness.ts";

async function setup() {
	const harness = await createHarness({ models: [{ id: "plain" }, { id: "reasoner", reasoning: true }] });
	onTestFinished(harness.cleanup);
	const cwd = harness.tempDir;
	vi.stubEnv(ENV_AGENT_DIR, cwd);
	const settingsManager = harness.settingsManager;
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		extensionFactories: [
			{ name: "codemode", factory: codemode, builtin: true },
			{ name: "subagents", factory: subagents, builtin: true },
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		settingsManager,
		resourceLoader,
		modelRuntime: harness.session.modelRuntime,
		model: harness.getModel(),
		sessionManager: SessionManager.inMemory(cwd),
	});
	onTestFinished(async () => {
		await session.abort();
		await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	await session.bindExtensions({});
	return { session, harness };
}

function scripts(...sources: string[]) {
	return fauxAssistantMessage(
		sources.map((code) => fauxToolCall("codemode", { code })),
		{ stopReason: "toolUse" },
	);
}

const parallel = `return await Promise.all([
	tools.agent({ name: "left", message: "alpha" }),
	tools.agent({ name: "right", message: "beta", model: "faux/reasoner", reasoning_effort: "high" }),
]);`;

describe("Codemode subagents", () => {
	// #11184: all three outer workers stay live until the children can run their own scripts.
	it("resolves parallel agent calls to final text without a receipt or separate delivery", async () => {
		const { session, harness } = await setup();
		const gate = Promise.withResolvers<void>();
		const started = new Set<string>();
		const start: FauxResponseFactory = async ({ messages }, options, _state, model) => {
			const task = getMessageText(messages.find((message) => message.role === "user"));
			started.add(task);
			await gate.promise;
			return scripts(`return ${JSON.stringify(`${task}:${model.id}:${options?.reasoning ?? "off"}`)}`);
		};
		const finish: FauxResponseFactory = ({ messages }) => {
			const output = messages.find((message) => message.role === "toolResult")?.content[1];
			return fauxAssistantMessage(output?.type === "text" ? `final ${output.text}` : "missing script output");
		};
		harness.setResponses([
			scripts(
				parallel,
				'return await tools.agent({ name: "third", message: "gamma" })',
				'return await tools.agent({ name: "fourth", message: "delta" })',
			),
			...Array.from({ length: 4 }, () => start),
			...Array.from({ length: 4 }, () => finish),
			fauxAssistantMessage("done"),
		]);
		const pending = session.prompt("start");
		try {
			await vi.waitFor(() => expect(started).toEqual(new Set(["alpha", "beta", "gamma", "delta"])), {
				timeout: 5000,
			});
			expect(session.getBackgroundTasks()).toEqual([]);
			expect(session.getActiveToolNames()).not.toContain("wait");
		} finally {
			gate.resolve();
			await pending;
		}
		const results = session.messages.filter((message) => message.role === "toolResult");
		expect(results.map((result) => result.toolName)).toEqual(["codemode", "codemode", "codemode"]);
		expect(results.map((result) => result.content[1])).toEqual([
			{ type: "text", text: '["final alpha:plain:off","final beta:reasoner:high"]' },
			{ type: "text", text: "final gamma:plain:off" },
			{ type: "text", text: "final delta:plain:off" },
		]);
		expect(session.getBackgroundTasks()).toEqual([]);
		expect(session.messages.some((m) => m.role === "custom" && m.customType === BACKGROUND_RESULT)).toBe(false);
		expect(
			session.sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === BACKGROUND_COMPLETION),
		).toBe(false);
		expect(harness.faux.state.callCount).toBe(10);
	});

	it("cancels both nested children when the yielded script is cancelled", async () => {
		const { session, harness } = await setup();
		const gate = Promise.withResolvers<void>();
		const signals: (AbortSignal | undefined)[] = [];
		// The parent may request its next response before either child starts.
		const reply: FauxResponseFactory = async (_context, options) => {
			if (options?.sessionId === session.sessionId) return fauxAssistantMessage("waiting");
			signals.push(options?.signal);
			await gate.promise;
			return fauxAssistantMessage("late child answer");
		};
		harness.setResponses([
			scripts(`// @options: {"yield_time_ms": 0}\n${parallel}`),
			reply,
			reply,
			reply,
			fauxAssistantMessage("cancelled"),
		]);
		try {
			await session.prompt("start");
			await vi.waitFor(() => expect(signals.map((s) => s?.aborted)).toEqual([false, false]), { timeout: 5000 });
			const tasks = session.getBackgroundTasks();
			expect(tasks).toMatchObject([{ toolName: "codemode", status: "running" }]);
			expect(session.cancelBackgroundTask(tasks[0].id)).toBe(true);
			await vi.waitFor(() => expect(signals.map((s) => s?.aborted)).toEqual([true, true]));
		} finally {
			gate.resolve();
		}
		const control = session.agent.state.tools.find((tool) => tool.name === "agent_control")!;
		await vi.waitFor(async () => {
			const list = await control.execute("list", { action: "list" });
			expect(list.details).toMatchObject({
				agents: expect.arrayContaining([
					expect.objectContaining({ name: "left", status: "interrupted" }),
					expect.objectContaining({ name: "right", status: "interrupted" }),
				]),
			});
			expect(session.messages.map(getMessageText)).toContain("cancelled");
		});
		await session.waitForIdle();
		const deliveries = session.messages.filter((m) => m.role === "custom" && m.customType === BACKGROUND_RESULT);
		expect(deliveries).toMatchObject([
			{ details: { backgroundTasks: [{ toolName: "codemode", status: "cancelled" }] } },
		]);
		expect(session.messages.map(getMessageText).join("\n")).not.toContain("late child answer");
	});
});
