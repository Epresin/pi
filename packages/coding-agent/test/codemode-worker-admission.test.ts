import { Worker } from "node:worker_threads";
import * as codemode from "@earendil-works/pi-codemode";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const run = (code: string, signal?: AbortSignal, ctx?: ExtensionToolContext) =>
	executeCodemode("worker", { code }, signal, undefined, ctx);

type ScriptResult = Awaited<ReturnType<typeof run>>;

/** A session tool can await another session's script, even though tools.codemode itself is hidden. */
function gateContext(gate: (signal?: AbortSignal) => Promise<ScriptResult>): ExtensionToolContext {
	const executeTool: ExtensionToolContext["executeTool"] = async (name, _args, options) => {
		const result = await gate(options?.signal);
		return { toolCall: { type: "toolCall", name, id: "gate", arguments: {} }, result, isError: !!result.isError };
	};
	return {
		tools: [{ name: "gate", description: "Wait for a result", parameters: { type: "object" } }],
		sessionManager: { getBranch: () => [] },
		executeTool,
	} as unknown as ExtensionToolContext;
}

describe("codemode workers", () => {
	// #11184: a process-wide cap can deadlock scripts waiting for a subagent in the same process.
	it("lets four running scripts wait for a fifth script in another session", async () => {
		const terminate = vi.spyOn(Worker.prototype, "terminate");
		const gate = Promise.withResolvers<ScriptResult>();
		let waiting = 0;
		const ctx = gateContext((signal) => {
			if (++waiting === 4) gate.resolve(run("return 42", signal));
			return gate.promise;
		});
		const results = await Promise.all(
			Array.from({ length: 4 }, () =>
				run('// @options: {"timeout_ms": 5000}\nreturn await tools.gate({})', undefined, ctx),
			),
		);
		for (const result of results) {
			expect(result.isError).toBeUndefined();
			expect(result.content[1]).toEqual({
				type: "text",
				text: expect.stringMatching(/^Script completed[\s\S]*42$/),
			});
			expect(result.details.calls).toMatchObject([{ name: "gate", status: "ok" }]);
		}
		expect(terminate).toHaveBeenCalledTimes(5);
	});

	it.each(["abort", "timeout"] as const)("cancels pending calls and terminates the worker on %s", async (how) => {
		vi.useFakeTimers();
		const terminate = vi.spyOn(Worker.prototype, "terminate");
		const called = Promise.withResolvers<AbortSignal | undefined>();
		const ctx = gateContext((signal) => {
			called.resolve(signal);
			return new Promise(() => {});
		});
		const controller = new AbortController();
		const pending = run(
			'// @options: {"timeout_ms": 200}\ntext("partial"); await tools.gate({})',
			controller.signal,
			ctx,
		);
		const signal = await called.promise;
		if (how === "abort") controller.abort(new Error("cancelled"));
		else await vi.advanceTimersByTimeAsync(200);
		const result = await pending;
		expect(result.isError).toBe(true);
		expect(result.content[1]).toEqual({
			type: "text",
			text: expect.stringContaining(
				`partial\nScript error:\n${how === "abort" ? "Script aborted: cancelled" : "Script timed out: Execution timed out after 200 ms"}`,
			),
		});
		expect(result.details.calls).toMatchObject([{ name: "gate", status: "cancelled" }]);
		expect(signal?.aborted).toBe(true);
		expect(terminate).toHaveBeenCalledTimes(1);
	});

	it("does not load WASM or start a worker for an already aborted script", async () => {
		const load = vi.spyOn(codemode, "loadQuickJSWasm");
		const result = await run("return 1", AbortSignal.abort(new Error("cancelled")));
		expect(result.isError).toBe(true);
		expect(result.content[1]).toEqual({ type: "text", text: expect.stringContaining("Script aborted: cancelled") });
		expect(load).not.toHaveBeenCalled();
	});

	// #10748: late WASM loads must not launch workers for finished scripts.
	it("starts no worker when WASM loading resumes after timeout or cancellation", async () => {
		const wasm = await codemode.loadQuickJSWasm();
		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValue(loading.promise);
		const terminate = vi.spyOn(Worker.prototype, "terminate");
		try {
			const controller = new AbortController();
			const aborted = run("while (true) {}", controller.signal);
			controller.abort();
			const results = await Promise.all([
				aborted,
				...Array.from({ length: 3 }, () => run('// @options: {"timeout_ms": 20}\nwhile (true) {}')),
			]);
			expect(results.every((result) => result.isError)).toBe(true);
			expect(terminate).not.toHaveBeenCalled();
			loading.resolve(wasm);
			expect((await run("return 1")).isError).toBeUndefined();
			expect(terminate).toHaveBeenCalledTimes(1);
		} finally {
			loading.resolve(wasm);
		}
	});
});
