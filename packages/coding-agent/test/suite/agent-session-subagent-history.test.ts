// Exercise child history through model-facing tools, without retaining the child runtime.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../src/config.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { BACKGROUND_COMPLETION } from "../../src/core/background-results.ts";
import { emitSessionShutdownEvent } from "../../src/core/extensions/runner.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { loadRecords, readHistory } from "../../src/core/subagents/history.ts";
import subagents from "../../src/extensions/subagents/index.ts";
import { userMsg } from "../utilities.ts";
import { createHarness, getMessageText } from "./harness.ts";

async function setup(storage: "memory" | "disk") {
	const models = [{ id: "main" }, { id: "reasoner", reasoning: true }];
	const h = await createHarness({ models });
	onTestFinished(h.cleanup);
	const cwd = h.tempDir;
	const dir = join(cwd, "sessions");
	const forbidden = join(cwd, "forbidden");
	vi.stubEnv(ENV_AGENT_DIR, cwd);
	vi.stubEnv(ENV_SESSION_DIR, forbidden);
	let provider = h.faux;
	let callId = 0;

	async function open(sessionManager: SessionManager) {
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager: h.settingsManager,
			extensionFactories: [{ name: "subagents", factory: subagents, builtin: true }],
			noContextFiles: true,
			noSkills: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			settingsManager: h.settingsManager,
			modelRuntime: h.session.modelRuntime,
			model: h.getModel(),
			sessionManager,
			resourceLoader,
			tools: ["read", "bash", "agent", "agent_control"],
			excludeTools: ["bash"],
		});
		onTestFinished(async () => {
			await session.abort();
			await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" });
			session.dispose();
		});
		await session.bindExtensions({});
		return session;
	}

	const manager = storage === "disk" ? SessionManager.create(cwd, dir) : SessionManager.inMemory(cwd);
	manager.appendMessage(userMsg("private parent prompt"));
	const root = await open(manager);

	async function reload() {
		await root.reload();
		// Reload clears the API registry, including the harness's faux API.
		provider = registerFauxProvider({ api: h.faux.api, models });
		onTestFinished(provider.unregister);
	}

	async function turn(session: AgentSession, action: "create" | "send", message: string) {
		let texts: string[] = [];
		let tools: string[] = [];
		provider.setResponses([
			({ messages }, options, _state, model) => {
				texts = messages.filter((m) => m.role === "user" || m.role === "assistant").map(getMessageText);
				tools = getCurrentTools(messages).map((tool) => tool.name);
				return fauxAssistantMessage(`${model.id}:${options?.reasoning}`);
			},
		]);
		const name = action === "create" ? "agent" : "agent_control";
		const args = action === "create" ? { model: "faux/reasoner", reasoning_effort: "low" } : { action };
		const tool = session.agent.state.tools.find((item) => item.name === name)!;
		const done = Promise.withResolvers<void>();
		const unsubscribe = session.subscribe((event) => {
			if (
				event.type === "entry_appended" &&
				event.entry.type === "custom" &&
				event.entry.customType === BACKGROUND_COMPLETION
			) {
				done.resolve();
			}
		});
		try {
			const receipt = await tool.execute(`call-${++callId}`, { name: "worker", message, ...args });
			expect(receipt.details).toMatchObject({ backgroundTask: { agentName: "worker" } });
			await done.promise;
		} finally {
			unsubscribe();
		}
		const record = loadRecords(session.sessionManager).get("worker")!;
		expect(record, record.lastError).toMatchObject({ status: "completed", lastSummary: "reasoner:low" });
		return { record, texts, tools };
	}

	return { root, manager, dir, forbidden, open, reload, turn };
}

describe("subagent history", () => {
	it.each(["memory", "disk"] as const)(
		"keeps a private, restricted conversation across reload (%s)",
		async (storage) => {
			const { root, manager, dir, forbidden, reload, turn } = await setup(storage);
			const first = await turn(root, "create", "child assignment");
			expect(first.texts).toEqual(["child assignment"]);
			expect(first.tools).toEqual(["read"]);
			expect(
				manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "subagent-session"),
			).toMatchObject([
				{ data: { status: "running" } },
				{ data: { status: "completed", childId: first.record.childId, leaf: first.record.leaf } },
			]);
			await reload();
			const next = await turn(root, "send", "continue");
			expect(next.texts).toEqual(["child assignment", "reasoner:low", "continue"]);
			expect(next.tools).toEqual(["read"]);
			expect(next.record.childId).toBe(first.record.childId);
			expect(next.record.leaf).not.toBe(first.record.leaf);
			expect(root.messages.map(getMessageText)).not.toContain("child assignment");
			expect(existsSync(forbidden)).toBe(false);
			if (storage === "memory") {
				expect(next.record.file).toBeUndefined();
				expect(existsSync(dir)).toBe(false);
			} else {
				const parentFile = manager.getSessionFile()!;
				expect(readFileSync(parentFile, "utf8")).not.toContain("child assignment");
				const child = SessionManager.open(join(dir, "subagents", next.record.file!));
				expect(child.getHeader()?.parentSession).toBe(parentFile);
				expect(child.getLeafId()).toBe(next.record.leaf);
				expect(loadRecords(SessionManager.open(parentFile)).get("worker")).toEqual(next.record);
			}
		},
	);

	it("resumes from the child leaf pinned by the selected parent branch", async () => {
		const { root, manager, turn } = await setup("disk");
		const before = manager.getLeafId()!;
		const first = await turn(root, "create", "base");
		const base = manager.getLeafId()!;
		const left = await turn(root, "send", "left only");
		await root.navigateTree(base);
		const right = await turn(root, "send", "right only");
		expect(right.texts).toEqual(["base", "reasoner:low", "right only"]);
		expect(right.record.childId).toBe(first.record.childId);
		const leftTexts = readHistory(manager, left.record).flatMap((entry) =>
			entry.type === "message" ? [getMessageText(entry.message)] : [],
		);
		expect(leftTexts).toContain("left only");
		expect(leftTexts).not.toContain("right only");
		await root.navigateTree(before);
		const control = root.agent.state.tools.find((item) => item.name === "agent_control")!;
		expect((await control.execute("list", { action: "list" })).details).toEqual({ agents: [] });
	});

	it("continues an in-memory fork more than once without losing the child session", async () => {
		const { root, manager, reload, turn } = await setup("memory");
		await turn(root, "create", "base");
		const base = manager.getLeafId()!;
		await turn(root, "send", "original only");
		// In-memory forks replace the contents and session ID of the same parent manager.
		manager.createBranchedSession(base);
		await reload();
		await turn(root, "send", "fork only");
		const next = await turn(root, "send", "continue");
		expect(next.texts).toEqual(["base", "reasoner:low", "fork only", "reasoner:low", "continue"]);
	});

	it("forks from the saved leaf without appending to the original child file", async () => {
		const { root, manager, dir, open, turn } = await setup("disk");
		const first = await turn(root, "create", "base");
		const base = manager.getLeafId()!;
		await turn(root, "send", "original only");
		const original = join(dir, "subagents", first.record.file!);
		const before = readFileSync(original, "utf8");
		const fork = SessionManager.open(manager.getSessionFile()!, dir);
		fork.createBranchedSession(base);
		const resumed = await turn(await open(fork), "send", "fork only");
		expect(resumed.texts).toEqual(["base", "reasoner:low", "fork only"]);
		expect(resumed.record.owner).toBe(fork.getSessionId());
		expect(resumed.record.childId).not.toBe(first.record.childId);
		expect(resumed.record.file).not.toBe(first.record.file);
		expect(readFileSync(original, "utf8")).toBe(before);
	});
});
