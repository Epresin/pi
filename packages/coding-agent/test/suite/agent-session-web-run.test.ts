// The real session, Codemode and credential resolver, with a faux model and no network.
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultModelPerProvider } from "../../src/core/model-resolver.ts";
import { builtInExtensions, CLI_DEFAULT_TOOL_NAMES } from "../../src/extensions/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const extensionFactories = builtInExtensions.filter(
	(input) => typeof input !== "function" && (input.name === "web-run" || input.name === "codemode"),
);
const endpoint = "https://chatgpt.com/backend-api/codex/alpha/search";
const query = { search_query: [{ q: "pathlib", domains: ["docs.python.org"], recency: 30 }], response_length: "short" };
const request = vi.fn<typeof fetch>();
let h: Harness;

function token(account: string) {
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: account } };
	return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

async function signIn(access = token("test-account"), expires = Date.now() + 3_600_000) {
	const runtime = h.session.modelRuntime;
	vi.spyOn(runtime.getProvider("openai-codex")!.auth.oauth!, "login").mockResolvedValueOnce({
		type: "oauth",
		access,
		refresh: "refresh",
		expires,
	});
	await runtime.login("openai-codex", "oauth", { prompt: async () => "", notify: () => {} });
}

async function call(args: ToolCall["arguments"], name = "web_run") {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("private context");
	return getToolResult(h, name);
}

describe("web_run", () => {
	beforeEach(async () => {
		vi.stubGlobal("fetch", request.mockReset());
		h = await createHarness({ extensionFactories, initialActiveToolNames: [...CLI_DEFAULT_TOOL_NAMES] });
		await h.session.bindExtensions({});
	});

	afterEach(async () => {
		await h.session.beginShutdown();
		h.cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("activates on Codex sign-in with the CLI defaults and advertises only search commands, also to scripts", async () => {
		expect(h.session.getActiveToolNames()).toEqual(["codemode", "wait", "cancel"]);
		expect(h.session.getCallableToolNames()).toEqual([]);
		await signIn();
		expect(h.session.getActiveToolNames()).toEqual(["codemode", "wait", "cancel", "web_run"]);
		expect(h.session.getCallableToolNames()).toEqual(["web_run"]);
		expect(h.session.getToolDefinition("web_run")?.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
		h.session.setActiveToolsByName(["web_run", "codemode"]);
		expect(h.session.getCallableToolNames()).toEqual(["web_run"]);
		const result = await call({ code: 'return await api("web_run")' }, "codemode");
		expect(getMessageText(result)).toContain("tools.web_run(");
		const declarations = convertResponsesTools(getCurrentTools(h.session.messages), { strict: null });
		const tool = declarations.find((t) => t.type === "function" && t.name === "web_run");
		if (tool?.type !== "function" || !tool.parameters) throw new Error("Missing web_run declaration");
		expect(tool.description).toContain("Codemode: `tools.web_run(args)` resolves to");
		expect(tool.strict).not.toBe(true);
		expect(Object.keys(tool.parameters.properties ?? {})).toEqual([
			"search_query",
			"image_query",
			"open",
			"click",
			"find",
			"screenshot",
			"response_length",
		]);
		expect(request).not.toHaveBeenCalled();
	});

	it.each(["on", "only"] as const)("follows Codex login and logout without a reload in Codemode %s", async (mode) => {
		const { session } = h;
		const model = session.model;
		h.settingsManager.applyOverrides({ codemode: { mode } });
		session.setActiveToolsByName(["web_run", "codemode"]);
		async function checkHidden() {
			const script = await call({ code: "return [Object.keys(tools), await api()]" }, "codemode");
			expect(script.isError).toBe(false);
			expect(getMessageText(script)).not.toContain("web_run");
			expect(getCurrentTools(session.messages).map((tool) => tool.name)).toEqual(["codemode"]);
			expect(getCurrentSystemPrompt(session.messages)).not.toContain("web_run");
			expect(session.getAllTools().map((tool) => tool.name)).not.toContain("web_run");
			expect(session.getActiveToolNames()).toEqual(["codemode"]);
			expect(session.getCallableToolNames()).toEqual([]);
		}
		await checkHidden();
		await signIn();
		const script = await call({ code: "return Object.keys(tools)" }, "codemode");
		expect(getMessageText(script)).toContain("web_run");
		expect(getCurrentSystemPrompt(session.messages)).toContain("web_run");
		const tool = session.agent.state.tools.find((t) => t.name === "web_run")!;
		await session.modelRuntime.logout("openai-codex");
		await checkHidden();
		// A previously captured tool cannot keep using a logged-out account.
		await expect(executeToolDirect(tool, query)).rejects.toThrow("/login openai-codex");
		await signIn();
		expect(session.getCallableToolNames()).toEqual(["web_run"]);
		expect(session.model).toBe(model);
		expect(request).not.toHaveBeenCalled();
	});

	it("never treats a provider API key as OAuth or enables a deselected tool at login", async () => {
		const { session } = h;
		await signIn();
		session.setActiveToolsByName(["web_run"]);
		expect(session.getActiveToolNames()).toEqual(["web_run"]);
		await session.modelRuntime.setRuntimeApiKey("openai-codex", "not-oauth");
		expect(session.modelRuntime.getProviderAuthStatus("openai-codex").configured).toBe(true);
		expect(session.getActiveToolNames()).toEqual([]);
		expect(session.systemPrompt).not.toContain("web_run");
		await session.modelRuntime.removeRuntimeApiKey("openai-codex");
		expect(session.getActiveToolNames()).toEqual(["web_run"]);
		await session.modelRuntime.logout("openai-codex");
		session.setActiveToolsByName(["wait"]);
		await signIn();
		expect(session.getActiveToolNames()).toEqual(["wait"]);
		expect(session.getCallableToolNames()).toEqual([]);
		expect(request).not.toHaveBeenCalled();
	});

	it("shares references across direct and nested calls and returns only unmodified output", async () => {
		h.session.setActiveToolsByName(["web_run", "codemode"]);
		await signIn();
		const output = "  Search result 【turn0search0】\n";
		const page = "【turn1view0】\nL10: 【3†Read more】";
		request
			.mockResolvedValueOnce(
				Response.json({ output, encrypted_output: "private", results: [{ snippet: "ignored" }] }),
			)
			.mockResolvedValueOnce(Response.json({ output: page, results: [] }))
			.mockResolvedValueOnce(Response.json({ output: "L12: next page" }));
		const direct = await call(query);
		expect(direct.isError).toBe(false);
		expect(direct.content).toEqual([{ type: "text", text: output }]);
		expect(direct.details).toBeUndefined();
		const script = await call(
			{
				code: `const page = await tools.web_run({open:[{ref_id:"turn0search0",lineno:10}]}); return page.split("\\n")[1]`,
			},
			"codemode",
		);
		expect(getMessageText(script)).toContain("L10: 【3†Read more】");
		const commands = { click: [{ ref_id: "turn1view0", id: 3 }], find: [{ ref_id: "turn1view0", pattern: "Read" }] };
		expect(getMessageText(await call(commands))).toBe("L12: next page");
		expect(request).toHaveBeenCalledTimes(3);
		const expected = [query, { open: [{ ref_id: "turn0search0", lineno: 10 }] }, commands];
		for (const [i, [url, init]] of request.mock.calls.entries()) {
			expect(url).toBe(endpoint);
			expect(init).toMatchObject({ method: "POST", redirect: "error" });
			const headers = new Headers(init?.headers);
			expect(headers.get("authorization")).toBe(`Bearer ${token("test-account")}`);
			expect(headers.get("chatgpt-account-id")).toBe("test-account");
			expect(headers.get("user-agent")).toMatch(/^pi\/\S+ \([^)]+\)$/);
			expect(JSON.parse(String(init?.body))).toEqual({
				id: h.session.sessionId,
				model: defaultModelPerProvider["openai-codex"],
				commands: expected[i],
				settings: { external_web_access: true, allowed_callers: ["direct"] },
				max_output_tokens: 10_000,
			});
		}
	});

	it("keeps multi-query, image and zero-based PDF operations together and does not hide partial errors", async () => {
		h.session.setActiveToolsByName(["web_run"]);
		await signIn();
		const commands = {
			search_query: [{ q: "one" }, { q: "two" }],
			image_query: [{ q: "three" }],
			open: [{ ref_id: "https://example.org" }],
			screenshot: [{ ref_id: "turn0view1", pageno: 0 }],
			response_length: "long",
		};
		const output = "One result\nCould not open page: invalid ref_id";
		request.mockResolvedValueOnce(Response.json({ output }));
		expect(getMessageText(await call(commands))).toBe(output);
		expect(request).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(request.mock.calls[0][1]?.body)).commands).toEqual(commands);
	});

	it("rejects missing operations, invalid fields and transport overrides before authentication", async () => {
		await signIn();
		h.session.setActiveToolsByName(["web_run"]);
		const invalid: ToolCall["arguments"][] = [
			{},
			{ response_length: "medium", open: [] },
			{ open: [{ url: "https://example.org" }] },
			{ click: [{ ref_id: "turn1view0", id: -1 }] },
			{ ...query, model: "other" },
			{ ...query, response_length: "huge" },
			{ search_query: [{ q: "one", unknown: true }] },
		];
		for (const args of invalid) {
			const result = await call(args);
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toMatch(/Provide at least one|Validation failed/);
		}
		expect(request).not.toHaveBeenCalled();
	});

	it("requires Pi's Codex login, not the active model's API key, and reads current credentials per call", async () => {
		h.session.setActiveToolsByName(["web_run"]);
		expect(getMessageText(await call(query))).toContain("Tool web_run not found");
		for (const invalid of ["invalid.secret.signature", `${token("a")}\nsecret`]) {
			await signIn(invalid);
			const result = await call(query);
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain("/login openai-codex");
			expect(getMessageText(result)).not.toContain("secret");
		}
		expect(request).not.toHaveBeenCalled();
		for (const account of ["a", "b"]) {
			await signIn(token(account));
			request.mockResolvedValueOnce(Response.json({ output: "ok" }));
			expect((await call(query)).isError).toBe(false);
			expect(new Headers(request.mock.lastCall?.[1]?.headers).get("chatgpt-account-id")).toBe(account);
		}
	});

	it("uses the refreshed account for search when Pi rotates an expired token", async () => {
		h.session.setActiveToolsByName(["web_run"]);
		await signIn(token("old"), 0);
		expect(h.session.getActiveToolNames()).toEqual(["web_run"]);
		expect(request).not.toHaveBeenCalled();
		request
			.mockResolvedValueOnce(
				Response.json({ access_token: token("new"), refresh_token: "rotated", expires_in: 3600 }),
			)
			.mockResolvedValueOnce(Response.json({ output: "ok" }));
		expect(getMessageText(await call(query))).toBe("ok");
		expect(request.mock.calls.map(([url]) => url)).toEqual(["https://auth.openai.com/oauth/token", endpoint]);
		const headers = new Headers(request.mock.calls[1][1]?.headers);
		expect(headers.get("chatgpt-account-id")).toBe("new");
		expect(headers.get("authorization")).toBe(`Bearer ${token("new")}`);
	});

	it("does not send a search or leak a provider response if token refresh fails", async () => {
		await signIn(token("expired"), 0);
		h.session.setActiveToolsByName(["web_run"]);
		request.mockResolvedValueOnce(new Response("private refresh error", { status: 401 }));
		const result = await call(query);
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toContain("/login openai-codex");
		expect(getMessageText(result)).not.toContain("private");
		expect(request.mock.calls.map(([url]) => url)).toEqual(["https://auth.openai.com/oauth/token"]);
	});

	it("reports HTTP and malformed response failures without echoing response bodies", async () => {
		h.session.setActiveToolsByName(["web_run"]);
		await signIn();
		for (const [response, message] of [
			[new Response("private", { status: 401 }), "401"],
			[new Response("private", { status: 429 }), "429"],
			[new Response("private"), "invalid JSON"],
			[Response.json({ results: [], encrypted_output: "private" }), "no text output"],
		] as const) {
			request.mockResolvedValueOnce(response);
			const result = await call(query);
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain(message);
			expect(getMessageText(result)).not.toContain("private");
		}
	});

	it("propagates caller cancellation to an in-flight search", async () => {
		await signIn();
		h.session.setActiveToolsByName(["web_run"]);
		const start = Promise.withResolvers<AbortSignal>();
		request.mockImplementationOnce(async (_, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error("Missing search signal");
			start.resolve(signal);
			return new Promise((_, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
			);
		});
		const controller = new AbortController();
		const call = executeToolDirect(h.session.agent.state.tools[0], query, { signal: controller.signal });
		const signal = await start.promise;
		controller.abort(new Error("stop search"));
		await expect(call).rejects.toThrow("stop search");
		expect(signal.aborted).toBe(true);
	});
});
