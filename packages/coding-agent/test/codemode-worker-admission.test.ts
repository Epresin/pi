import { Worker } from "node:worker_threads";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import * as codemode from "@earendil-works/pi-codemode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";

const terminate = Worker.prototype.terminate;
const terminations = new Map<Worker, (code: number) => void>();

beforeEach(() => {
	vi.spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
		this.ref();
		return new Promise<number>((resolve) => {
			terminations.set(this, resolve);
		});
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(
		[...terminations].map(async ([worker, resolve]) => {
			resolve(await terminate.call(worker));
		}),
	);
	terminations.clear();
});

const tool = { name: "codemode", execute: executeCodemode };
const run = (code: string, signal?: AbortSignal) =>
	executeToolDirect(tool, { code }, { toolCallId: "worker-admission", signal });

/** Let the first held worker actually exit. */
async function releaseOne(): Promise<void> {
	const [worker, resolve] = [...terminations][0];
	terminations.delete(worker);
	resolve(await terminate.call(worker));
}

describe("codemode worker admission", () => {
	// #10748: settling a result is not proof the terminated worker has exited.
	it.each(["abort", "success"] as const)("counts live workers after %s, without queuing", async (how) => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const once = vi.spyOn(Worker.prototype, "once");
		const controller = new AbortController();
		const pending = run(how === "abort" ? "while (true) {}" : "return 1", controller.signal);
		if (how === "abort") {
			await vi.waitFor(() => expect(once.mock.calls.some(([event]) => event === "exit")).toBe(true));
			controller.abort();
		}
		const first = await pending;
		if (how === "abort") {
			expect(first.isError).toBe(true);
			expect(first.content).toContainEqual({ type: "text", text: expect.stringContaining("Script aborted:") });
		} else expect(first.isError).toBeUndefined();
		expect(terminations.size).toBe(1);
		expect(await run("return 2")).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "Codemode concurrency limit reached (1/1)." }],
		});
		await releaseOne();
		expect((await run("return 3")).content).toContainEqual({ type: "text", text: "3" });
		expect(terminations.size).toBe(1);
	});

	// #10748: cancellation during WASM loading must not leak capacity or start a late worker.
	it("releases a cancelled reservation before the delayed launch resumes", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		const wasm = await codemode.loadQuickJSWasm();
		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValue(loading.promise);
		try {
			const controller = new AbortController();
			const pending = run("while (true) {}", controller.signal);
			controller.abort();
			expect((await pending).isError).toBe(true);
			expect(terminations.size).toBe(0);
			const next = run("return 1");
			loading.resolve(wasm);
			expect((await next).isError).toBeUndefined();
			expect(terminations.size).toBe(1);
		} finally {
			loading.resolve(wasm);
		}
	});

	it("releases the slot when WASM fails to load", async () => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", "1");
		vi.spyOn(codemode, "loadQuickJSWasm").mockRejectedValueOnce(new Error("cannot load wasm"));
		expect((await run("return 1")).isError).toBe(true);
		expect(terminations.size).toBe(0);
		expect((await run("return 2")).isError).toBeUndefined();
	});

	it.each([undefined, "0", "17"])("reserves at most 16 slots before launching (limit %s)", async (limit) => {
		vi.stubEnv("PI_CODEMODE_MAX_WORKERS", limit);
		const loading = Promise.withResolvers<codemode.CodemodeWasmModule>();
		const load = vi.spyOn(codemode, "loadQuickJSWasm").mockReturnValue(loading.promise);
		const controller = new AbortController();
		const pending = Array.from({ length: 16 }, () => run("return 1", controller.signal));
		try {
			expect(await run("return 2")).toMatchObject({
				isError: true,
				content: [{ type: "text", text: "Codemode concurrency limit reached (16/16)." }],
			});
			expect(load).toHaveBeenCalledTimes(16);
		} finally {
			controller.abort();
			await Promise.all(pending);
			loading.reject(new Error("end test"));
		}
		expect(terminations.size).toBe(0);
	});
});
