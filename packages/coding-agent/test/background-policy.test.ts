import { type AgentTool, runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolCall } from "@earendil-works/pi-ai";
import { resolveGrammarConstrainedSampling } from "@earendil-works/pi-ai/api/constrained-sampling";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	asNestedTool,
	type BackgroundPolicy,
	normalizeBackgroundPolicy,
	withBackgroundPolicy,
} from "../src/core/background-policy.ts";
import {
	createAllToolDefinitions,
	createBashTool,
	createBashToolDefinition,
	createPowerShellToolDefinition,
} from "../src/core/tools/index.ts";
import { createToolDefinitionFromAgentTool, wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { createCodemodeToolDefinition } from "../src/extensions/codemode/tool.ts";
import { createMcpResourceToolDefinitions } from "../src/extensions/mcp/resources.ts";
import { createMcpToolDefinition } from "../src/extensions/mcp/tools.ts";
import { createToolSearchToolDefinition } from "../src/extensions/tool-search/tool.ts";

const auto = { mode: "auto", yieldMs: 10_000, allowOverride: true } as const;
const disabled = { mode: "disabled" } as const;
const hostMinimum = process.platform === "win32" ? 10_000 : 3_000;

function call(tool: AgentTool, args: ToolCall["arguments"]) {
	const toolCall = fauxToolCall(tool.name, args, { id: "call" });
	return runToolCall(toolCall, {
		tools: [tool],
		assistantMessage: fauxAssistantMessage(toolCall, { stopReason: "toolUse" }),
		context: { messages: [] },
	});
}

function fixture(policy: BackgroundPolicy) {
	const execute = vi.fn(async () => ({ content: [], details: "finished" }));
	const run = vi.fn(async () => ({ content: [], details: "scheduled" }));
	const tool: AgentTool = {
		name: "example",
		label: "Example",
		description: "Example",
		parameters: Type.Object({ path: Type.String() }, { additionalProperties: false }),
		execute,
	};
	return { tool, model: withBackgroundPolicy(tool, policy, run), nested: asNestedTool(tool, policy), execute, run };
}

describe("background policy declarations", () => {
	it("requires explicit opt-in even for a replacement named bash", () => {
		const { tool, model, nested } = fixture(normalizeBackgroundPolicy());
		expect(model).toBe(tool);
		expect(nested).toBe(tool);
		const replacement = createToolDefinitionFromAgentTool({ ...tool, name: "bash" });
		expect(normalizeBackgroundPolicy(replacement.background)).toEqual(disabled);
		expect(createToolDefinitionFromAgentTool(createBashTool(".")).background).toEqual(auto);
	});

	it("derives public labels without copying shell arguments or JavaScript literals", () => {
		for (const shell of [createBashToolDefinition("."), createPowerShellToolDefinition(".")]) {
			const label = shell.backgroundLabel!;
			expect(label({ command: "  npm run build:offline -- --token=private" })).toBe("npm run build:offline");
			expect(label({ command: "dotnet test Example.csproj" })).toBe("dotnet test");
			expect(label({ command: "./gradlew build --no-daemon" })).toBe("./gradlew build");
			expect(label({ command: "curl https://example.com/private" })).toBe("curl");
			expect(label({ command: "TOKEN=private npm run build" })).toBeUndefined();
		}
		const sdk = createToolDefinitionFromAgentTool(createBashTool("."));
		expect(sdk.backgroundLabel?.({ command: "git status --short" })).toBe("git status");
		const script = createCodemodeToolDefinition().backgroundLabel!;
		expect(
			script({
				code: '// @options: {"timeout_ms":2000}\n\n// private\nreturn await tools.bash({command:"private"})',
			}),
		).toBe("tools.bash");
		expect(script({ code: "const jobs = await Promise.allSettled([])" })).toBe("Promise.allSettled");
		expect(script({ code: 'text("private tools.secret()")' })).toBeUndefined();
	});

	it("enables only the shell tools and codemode among the built-ins", () => {
		for (const definition of Object.values(createAllToolDefinitions("."))) {
			expect(definition.background).toEqual(["bash", "powershell"].includes(definition.name) ? auto : disabled);
		}
		expect(createCodemodeToolDefinition().background).toEqual(auto);
		expect(createToolSearchToolDefinition().background).toEqual(disabled);
		const resources = createMcpResourceToolDefinitions({ exposure: "direct", servers: () => [] });
		for (const definition of resources) expect(definition.background).toEqual(disabled);
		const mcp = createMcpToolDefinition({
			name: "mcp__docs__search",
			server: "docs",
			namespace: { name: "mcp__docs" },
			tool: { name: "search", inputSchema: { type: "object" } },
			timeoutMs: 1_000,
			exposure: "direct",
			getClient: async () => {
				throw new Error("not called");
			},
		});
		expect(mcp.background).toEqual(disabled);
	});

	it("rejects malformed JavaScript declarations", () => {
		for (const policy of [null, "always", {}, { mode: "invalid" }]) {
			expect(() => normalizeBackgroundPolicy(policy)).toThrow("background");
		}
		for (const allowOverride of [undefined, "false", 1]) {
			expect(() => normalizeBackgroundPolicy({ ...auto, allowOverride })).toThrow("allowOverride");
		}
	});

	it("rejects invalid defaults and never overwrites a tool's own parameter", () => {
		for (const yieldMs of [-1, 1.5, Number.NaN, 2_147_483_648]) {
			expect(() => normalizeBackgroundPolicy({ ...auto, yieldMs })).toThrow("yieldMs");
		}
		const { tool, run } = fixture(disabled);
		tool.parameters = Type.Object({ yield_time_ms: Type.String() });
		expect(withBackgroundPolicy(tool, disabled, run)).toBe(tool);
		expect(() => withBackgroundPolicy(tool, auto, run)).toThrow("yield_time_ms");
		tool.parameters = { type: "object", required: ["yield_time_ms"] };
		expect(() => withBackgroundPolicy(tool, auto, run)).toThrow("yield_time_ms");
	});

	it("rejects a sequential SDK tool that could yield, but leaves a foreground tool alone", () => {
		const { tool, run } = fixture(disabled);
		tool.executionMode = "sequential";
		expect(withBackgroundPolicy(tool, disabled, run)).toBe(tool);
		for (const policy of [auto, { mode: "manual" }, { mode: "always" }] as const) {
			expect(() => withBackgroundPolicy(tool, policy, run)).toThrow("sequential");
		}
	});
});

describe("top-level yield_time_ms", () => {
	it.each([
		["linux", 3_000],
		["darwin", 3_000],
		["win32", 10_000],
	] as const)("advertises and enforces the %s foreground window", async (platform, minimum) => {
		const original = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { configurable: true, value: platform });
		onTestFinished(() => {
			Object.defineProperty(process, "platform", original);
		});

		const range = `${minimum}-30000 ms`;
		for (const shell of [createBashToolDefinition("."), createPowerShellToolDefinition(".")]) {
			const run = vi.fn(async () => ({ content: [], details: undefined }));
			const model = withBackgroundPolicy(wrapToolDefinition(shell), shell.background, run);
			expect(model.parameters).toMatchObject({
				properties: { yield_time_ms: { minimum: 0, maximum: 30_000 } },
			});
			expect(model.description).toContain(shell.description);
			expect(model.description).not.toContain("`tools.*`");
			expect(model.description).toContain(range);
			expect(model.parameters).not.toHaveProperty("properties.yield_time_ms.description");
			const params = { command: "test", timeout: 120 };
			for (const [requested, effective] of [
				[0, 0],
				[1, minimum],
				[1_000, minimum],
				[minimum - 1, minimum],
				[minimum, minimum],
				[minimum + 1, minimum + 1],
				[12_345, 12_345],
				[30_000, 30_000],
				[60_000, 30_000],
			] as const) {
				expect((await call(model, { ...params, yield_time_ms: requested })).isError).toBe(false);
				expect(run).toHaveBeenLastCalledWith(effective, "call", params, undefined, expect.any(Function));
			}
		}
		const script = createCodemodeToolDefinition();
		expect(script.description).not.toContain("yield_time_ms");
		const run = vi.fn(async () => ({ content: [], details: undefined }));
		const model = withBackgroundPolicy(wrapToolDefinition(script), script.background, run);
		expect(model.description).toContain(range);
		expect(model.description).toContain("Omit for ordinary calls (default 10000 ms)");
		const code = '// @options: {"yield_time_ms":250,"timeout_ms":60000}\nreturn 1';
		expect((await call(model, { code })).isError).toBe(false);
		expect(run).toHaveBeenCalledWith(
			minimum,
			"call",
			{ code: '// @options: {"timeout_ms":60000}\nreturn 1' },
			undefined,
			expect.any(Function),
		);
		for (const [yieldMs, expected] of [
			[1, minimum],
			[0, 0],
			[60_000, 30_000],
		] as const) {
			expect(normalizeBackgroundPolicy({ ...auto, yieldMs })).toEqual({ ...auto, yieldMs: expected });
		}
	});

	it("reapplies the limits if a tool_call hook changes the validated request", async () => {
		const { model, run } = fixture({ mode: "manual" });
		await model.execute("id", { path: "p", yield_time_ms: 60_000 });
		expect(run).toHaveBeenCalledWith(30_000, "id", { path: "p" }, undefined, undefined);
		await model.execute("id", { path: "p", yield_time_ms: 1 });
		expect(run).toHaveBeenLastCalledWith(hostMinimum, "id", { path: "p" }, undefined, undefined);
		await expect(model.execute("id", { path: "p", yield_time_ms: -1 })).rejects.toThrow("yield_time_ms");
	});

	it("adds an optional wait to just the model schema and keeps the hard timeout", async () => {
		const bash = createBashToolDefinition(".");
		const run = vi.fn(async () => ({ content: [], details: undefined }));
		const model = withBackgroundPolicy(wrapToolDefinition(bash), bash.background, run);
		expect(model.parameters).toMatchObject({
			required: ["command"],
			properties: { yield_time_ms: { type: "integer", minimum: 0 } },
		});
		expect(bash.parameters.properties).not.toHaveProperty("yield_time_ms");
		const args = { command: "example", timeout: 30 };
		for (const wait of [undefined, null, 0, 400]) {
			const input = wait === undefined ? args : { ...args, yield_time_ms: wait };
			expect((await call(model, input)).isError).toBe(false);
			expect(run).toHaveBeenLastCalledWith(
				wait === 400 ? hostMinimum : (wait ?? 10_000),
				"call",
				args,
				undefined,
				expect.any(Function),
			);
		}
	});

	it("keeps the manual default synchronous and isolates tool-specific argument preparation", async () => {
		const { tool, execute, run } = fixture(disabled);
		const prepareArguments = vi.fn(() => ({ path: "prepared" }));
		const model = withBackgroundPolicy({ ...tool, prepareArguments }, { mode: "manual" }, run);
		expect(model.description).toContain("Omit to wait for completion.");
		await call(model, { path: "input" });
		expect(execute).toHaveBeenCalledWith("call", { path: "prepared" }, undefined, expect.any(Function));
		expect(run).not.toHaveBeenCalled();
		await call(model, { path: "input", yield_time_ms: 0 });
		expect(prepareArguments).toHaveBeenLastCalledWith({ path: "input" });
		expect(run).toHaveBeenCalledWith(0, "call", { path: "prepared" }, undefined, expect.any(Function));
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("does not expose or accept overrides for fixed waits and always-background calls", async () => {
		for (const policy of [{ mode: "always" }, { ...auto, allowOverride: false }] as const) {
			const { tool, model, run } = fixture(policy);
			expect(model.parameters).toBe(tool.parameters);
			expect(model.description).toBe(tool.description);
			const rejected = await call(model, { path: "p", yield_time_ms: 1 });
			expect(rejected.isError).toBe(true);
			expect(rejected.result.content).toMatchObject([{ text: "yield_time_ms is not supported for this call" }]);
			expect(run).not.toHaveBeenCalled();
			await call(model, { path: "p" });
			expect(run).toHaveBeenCalledWith(
				policy.mode === "always" ? 0 : policy.yieldMs,
				"call",
				{ path: "p" },
				undefined,
				expect.any(Function),
			);
		}
	});

	it("rejects invalid waits before integer coercion or task creation", async () => {
		const { model, run, execute } = fixture(auto);
		for (const wait of [-1, -0.25, 1.5, 2_147_483_648, "bad", true]) {
			expect((await call(model, { path: "p", yield_time_ms: wait })).isError).toBe(true);
		}
		expect(run).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it("runs nested calls normally and rejects overrides even for open schemas", async () => {
		const { tool, execute } = fixture(auto);
		tool.parameters = Type.Object({ path: Type.String() });
		const nested = asNestedTool(tool, auto);
		expect(nested.parameters).toBe(tool.parameters);
		expect(nested.description).toBe(tool.description);
		expect((await call(nested, { path: "p", yield_time_ms: 0 })).isError).toBe(true);
		expect((await call(nested, { path: "p" })).result.details).toBe("finished");
		expect(execute).toHaveBeenCalledTimes(1);
	});
});

describe("codemode yield_time_ms", () => {
	it("sends one shared wait description with both JSON and grammar tools", () => {
		const script = createCodemodeToolDefinition();
		const { run } = fixture(disabled);
		const model = withBackgroundPolicy(wrapToolDefinition(script), script.background, run);
		const [json] = convertResponsesTools([model]);
		const [grammar] = convertResponsesTools([model], { supportsOpenAIGrammarTools: true });
		expect(json).toMatchObject({ type: "function", description: model.description });
		expect(json).toHaveProperty("parameters.properties.yield_time_ms", {
			type: "integer",
			minimum: 0,
			maximum: 30_000,
		});
		expect(grammar).toMatchObject({ type: "custom", description: model.description, format: { syntax: "lark" } });
		expect(grammar).not.toHaveProperty("parameters");
		expect(model.description).toContain("// @options:");
		expect(model.description).toContain("Only the whole script can run in the background");
		expect(model.description).toContain("Do not pass the foreground wait option to `tools.*`");
		expect(model.description.match(/yield_time_ms/g)).toHaveLength(1);
		expect(model.description.match(/Maximum foreground wait/g)).toHaveLength(1);
	});

	it("keeps the single grammar input, script line numbers and sandbox options", async () => {
		const definition = createCodemodeToolDefinition();
		const run = vi.fn(async (_wait: number, _id: string, args: Record<string, unknown>) => ({
			content: [],
			details: parseCodemodeSource(String(args.code)),
		}));
		const model = withBackgroundPolicy(wrapToolDefinition(definition), definition.background, run);
		expect(resolveGrammarConstrainedSampling(model, true)).toMatchObject({ inputProperty: "code", format: "lark" });
		expect(model.description).toContain("yield_time_ms");
		const code = '// @options: {"timeout_ms":500,"yield_time_ms":0,"max_output_tokens":20}\r\nreturn 1';
		const { result, toolCall } = await call(model, { code });
		expect(toolCall.arguments).toEqual({ code });
		expect(result.details).toEqual({ code: "\nreturn 1", options: { timeoutMs: 500, maxOutputTokens: 20 } });
		expect(run.mock.calls[0][0]).toBe(0);
		expect(run.mock.calls[0][2]).not.toHaveProperty("yield_time_ms");
		expect((await call(model, { code, yield_time_ms: 1 })).isError).toBe(true);
		expect((await call(model, { code: "return 1", yield_time_ms: 50 })).isError).toBe(false);
		expect(run).toHaveBeenLastCalledWith(hostMinimum, "call", { code: "return 1" }, undefined, expect.any(Function));
	});
});
