// Exercise the real selection, OAuth resolution and compaction paths with a mock catalog and faux replies.
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { allowNetwork } from "../test-network-env.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const extensionFactories = builtInExtensions.filter(
	(item) => typeof item !== "function" && item.name === "openai-context",
);
const astra = "gpt-6.3-astra";
const sol = "gpt-6.2-sol";
const codex = "openai-codex";
const request = vi.fn<typeof fetch>();
let h: Harness;

function token(account: string) {
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: account } };
	return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

async function login(provider = codex, access = token("first"), expires = Date.now() + 3_600_000) {
	const runtime = h.session.modelRuntime;
	vi.spyOn(runtime.getProvider(provider)!.auth.oauth!, "login").mockResolvedValueOnce({
		type: "oauth",
		access,
		refresh: "test-refresh",
		expires,
	});
	await runtime.login(provider, "oauth", { prompt: async () => "", notify: () => {} });
}

function catalog(maximum = 872000) {
	return Response.json({
		models: [
			{
				slug: astra,
				context_window: 272000,
				max_context_window: maximum,
				max_output_tokens: 1,
				base_url: "https://untrusted.invalid",
				base_instructions: "not a prompt",
			},
			{ slug: sol, context_window: 500000, max_context_window: 811000 },
		],
	});
}

async function setup(options: HarnessOptions = {}) {
	h = await createHarness({ extensionFactories, ...options });
	const seen: number[] = [];
	h.session.agent.streamFunction = (model) => {
		seen.push(model.contextWindow);
		const stream = createAssistantMessageEventStream();
		stream.push({
			type: "done",
			reason: "stop",
			message: {
				...fauxAssistantMessage("done"),
				api: model.api,
				provider: model.provider,
				model: model.id,
			},
		});
		return stream;
	};
	return seen;
}

function select(provider = codex, id = astra) {
	return h.session.setModel(h.session.modelRuntime.getModel(provider, id)!);
}

describe("builtin:openai-context", () => {
	beforeEach(() => {
		allowNetwork();
		vi.stubGlobal("fetch", request.mockReset());
	});
	afterEach(() => {
		h.cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("uses the authenticated maximum for the active model before pre-prompt compaction without reselecting it", async () => {
		const seen = await setup({ settings: { compaction: { keepRecentTokens: 1 } } });
		await login();
		await select();
		const { session, sessionManager } = h;
		const original = session.model!;
		const history = fauxAssistantMessage("prior response");
		sessionManager.appendMessage({ role: "user", content: "old", timestamp: Date.now() - 1_000 });
		sessionManager.appendMessage({
			...history,
			provider: codex,
			model: astra,
			api: original.api,
			usage: { ...history.usage, input: 300000, totalTokens: 300000 },
		});
		session.refreshContext();
		const entries = sessionManager.getEntryCount();
		request.mockResolvedValueOnce(catalog());
		await session.bindExtensions({});
		expect(session.getContextUsage()).toMatchObject({ tokens: 300000, contextWindow: 872000 });
		expect(session.model).toEqual({ ...original, contextWindow: 872000 });
		expect(session.modelRuntime.getModel(codex, astra)?.contextWindow).toBe(272000);
		expect(sessionManager.getEntryCount()).toBe(entries);
		expect(session.systemPrompt).not.toContain("not a prompt");
		expect(session.getActiveToolNames()).toEqual(["wait", "cancel"]);
		const [url, init] = request.mock.calls[0];
		expect(url).toMatch(/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=\d+\.\d+\.\d+$/);
		expect(init).toMatchObject({ method: "GET", redirect: "error" });
		expect(init?.body).toBeUndefined();
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${token("first")}`);
		expect(headers.get("chatgpt-account-id")).toBe("first");
		expect(headers.get("originator")).toBe("pi");
		expect(headers.get("user-agent")).toMatch(/^pi\/\S+ \([^)]+\)$/);
		await session.prompt("continue");
		expect(seen).toEqual([872000]);
		expect(h.eventsOfType("compaction_start")).toHaveLength(0);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("fetches only on use, reuses the catalog when cycling and leaves other providers untouched", async () => {
		await setup();
		await login();
		await h.session.bindExtensions({});
		expect(request).not.toHaveBeenCalled();
		request.mockResolvedValueOnce(catalog());
		await select();
		const { session } = h;
		session.setScopedModels([astra, sol].map((id) => ({ model: session.modelRuntime.getModel(codex, id)! })));
		expect((await session.cycleModel())?.model.contextWindow).toBe(811000);
		expect(session.getContextUsage()?.contextWindow).toBe(811000);
		await session.setModel(h.getModel());
		expect(session.model).toBe(h.getModel());
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("uses only the public API catalog for Sign in with ChatGPT and restores its default for an API key", async () => {
		await setup();
		await login("openai", "chatgpt-fixture");
		await select("openai");
		const original = h.session.model;
		request.mockResolvedValueOnce(catalog(800000));
		await h.session.bindExtensions({});
		expect(h.session.model?.contextWindow).toBe(800000);
		const [url, init] = request.mock.calls[0];
		expect(url).toBe("https://api.openai.com/v1/models");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe("Bearer chatgpt-fixture");
		expect(headers.has("chatgpt-account-id")).toBe(false);
		await h.session.modelRuntime.setRuntimeApiKey("openai", "not-oauth");
		expect(h.session.model).toBe(original);
		await h.session.prompt("with API key");
		expect(request).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ modelOverrides: { [astra]: { contextWindow: 345000 } } },
		{ models: [{ id: astra, contextWindow: 345000 }] },
		{ baseUrl: "https://gateway.invalid" },
	])("respects explicit user configuration %o", async (config) => {
		await setup({ modelsJson: { providers: { [codex]: config } } });
		await login();
		await select();
		const original = h.session.model;
		await h.session.bindExtensions({});
		expect(h.session.model).toBe(original);
		expect(request).not.toHaveBeenCalled();
	});

	it("does not apply a classifier's context window to a chat model with the same ID", async () => {
		const classifier = {
			type: "classifier",
			id: astra,
			api: "typesafe-system-one",
			baseUrl: "https://classifier.invalid",
			contextWindow: 32768,
		};
		await setup({ modelsJson: { providers: { [codex]: { models: [classifier] } } } });
		await login();
		await select();
		request.mockResolvedValueOnce(catalog());
		await h.session.bindExtensions({});
		expect(h.session.modelRuntime.getModelsOfType("classifier", codex)).toContainEqual(
			expect.objectContaining(classifier),
		);
		expect(h.session.model?.contextWindow).toBe(872000);
	});

	it("skips discovery in offline mode, including token refresh", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		await setup();
		await login(codex, token("expired"), 0);
		await select();
		await h.session.bindExtensions({});
		expect(h.session.model?.contextWindow).toBe(272000);
		expect(request).not.toHaveBeenCalled();
	});

	it("uses a refreshed token and never inherits another account's context", async () => {
		await setup();
		await login(codex, token("old"), 0);
		await select();
		request
			.mockResolvedValueOnce(
				Response.json({ access_token: token("new"), refresh_token: "rotated", expires_in: 3600 }),
			)
			.mockResolvedValueOnce(catalog())
			.mockResolvedValueOnce(catalog(700000));
		await h.session.bindExtensions({});
		expect(request.mock.calls[0][0]).toBe("https://auth.openai.com/oauth/token");
		expect(new Headers(request.mock.calls[1][1]?.headers).get("chatgpt-account-id")).toBe("new");
		expect(h.session.model?.contextWindow).toBe(872000);
		await h.session.modelRuntime.logout(codex);
		expect(h.session.model?.contextWindow).toBe(272000);
		await login(codex, token("other"));
		await vi.waitFor(() => expect(h.session.model?.contextWindow).toBe(700000));
		expect(new Headers(request.mock.calls[2][1]?.headers).get("chatgpt-account-id")).toBe("other");
	});

	it("matches exact slugs, takes a valid default when the maximum is invalid, and ignores malformed entries", async () => {
		await setup();
		await login();
		await select();
		request.mockResolvedValueOnce(
			Response.json({
				models: [
					null,
					true,
					{ slug: astra, max_context_window: -1, context_window: 410000 },
					{ slug: sol, max_context_window: "900000", context_window: 0.5 },
					{ slug: `${sol}-other`, max_context_window: 900000 },
				],
			}),
		);
		await h.session.bindExtensions({});
		expect(h.session.model?.contextWindow).toBe(410000);
		await select(codex, sol);
		expect(h.session.model?.contextWindow).toBe(500000);
	});

	it("keeps a good same-account window on temporary failures but drops it on access denial", async () => {
		await setup();
		await login();
		await select();
		const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		request
			.mockResolvedValueOnce(catalog())
			.mockRejectedValueOnce(new Error("network failure"))
			.mockResolvedValueOnce(new Response("private credentials", { status: 403 }));
		const errors = vi.fn();
		await h.session.bindExtensions({ onError: errors });
		now.mockReturnValue(Date.now() + 301000);
		await h.session.prompt("retry");
		expect(h.session.model?.contextWindow).toBe(872000);
		now.mockReturnValue(Date.now() + 31000);
		await h.session.prompt("denied");
		expect(h.session.model?.contextWindow).toBe(272000);
		expect(request).toHaveBeenCalledTimes(3);
		expect(errors).not.toHaveBeenCalled();
	});

	it("discards a late result after the user selects another provider", async () => {
		await setup();
		await login();
		await h.session.bindExtensions({});
		const started = Promise.withResolvers<AbortSignal>();
		const delayed = Promise.withResolvers<Response>();
		request.mockImplementationOnce(async (_, init) => {
			started.resolve(init!.signal!);
			return delayed.promise;
		});
		const pending = select();
		const signal = await started.promise;
		await h.session.setModel(h.getModel());
		expect(signal.aborted).toBe(true);
		delayed.resolve(catalog());
		await pending;
		expect(h.session.model).toBe(h.getModel());
	});
});
