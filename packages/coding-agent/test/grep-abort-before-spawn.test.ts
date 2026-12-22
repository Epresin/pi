import type * as childProcess from "node:child_process";
import { tmpdir } from "node:os";
import { executeToolDirect } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { createGrepTool } from "../src/core/tools/grep.ts";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn: mocks.spawn,
}));

vi.mock("../src/utils/tools-manager.ts", () => ({
	ensureTool: async () => "rg",
}));

describe("grep abort before ripgrep starts", () => {
	it("does not start ripgrep after an abort while it looks up the path's spellings", async () => {
		const controller = new AbortController();
		const tool = createGrepTool(tmpdir(), {
			operations: {
				isDirectory: async () => {
					controller.abort();
					throw Object.assign(new Error("missing"), { code: "ENOENT" });
				},
			},
		});
		await expect(
			executeToolDirect(tool, { pattern: "a", path: "meeting\u3000notes" }, { signal: controller.signal }),
		).rejects.toThrow("Operation aborted");
		expect(mocks.spawn).not.toHaveBeenCalled();
	});
});
