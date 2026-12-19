import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtInExtensions } from "../../src/extensions/index.ts";
import * as images from "../../src/utils/image-resize.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const files = ["read", "edit", "write"];
const extensionFactories = builtInExtensions.filter(
	(input) => typeof input !== "function" && (files.includes(input.name) || input.name === "codemode"),
);

describe("CLI file tools", () => {
	let h: Harness;
	afterEach(() => {
		vi.restoreAllMocks();
		h?.cleanup();
	});

	it("registers inactive tools and allows read without granting either mutation", async () => {
		h = await createHarness({ extensionFactories });
		expect(h.session.getCallableToolNames()).toEqual([]);
		expect(h.session.getActiveToolNames()).toEqual(["task__wait", "task__cancel"]);
		h.session.setActiveToolsByName(["read", "codemode"]);
		expect(h.session.getCallableToolNames()).toEqual(["read"]);
		expect(h.session.getToolDefinition("read")?.readsSkillFiles).toBe(true);
		expect(h.session.systemPrompt).toContain("- read: Read file contents");
		expect(h.session.systemPrompt).not.toContain("- write:");
	});

	it("runs direct file calls in the session directory and returns ordinary tool results", async () => {
		h = await createHarness({ extensionFactories, allowedToolNames: [...files, "task__wait"] });
		const path = "nested/example.txt";
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path, content: "first\nsecond" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("edit", { path, edits: [{ oldText: "second", newText: "last" }] }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { path, offset: 2, limit: 1 }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("task__wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("write, edit and read");
		expect(getMessageText(getToolResult(h, "write"))).toBe(`Wrote ${path} (2 lines, 12 bytes).`);
		expect(getMessageText(getToolResult(h, "edit"))).toBe(`Edited ${path} (+1 -1 lines, changes at line 2).`);
		expect(getToolResult(h, "edit").details).toMatchObject({ patch: expect.stringContaining("+last") });
		expect(getMessageText(getToolResult(h, "read"))).toBe("last");
		expect(readFileSync(join(h.tempDir, path), "utf8")).toBe("first\nlast");
		expect(getMessageText(getToolResult(h, "task__wait"))).toBe("No background tasks to wait for.");
	});

	it("shows the registered signature, not a copy of malformed file arguments", async () => {
		h = await createHarness({ extensionFactories, initialActiveToolNames: files });
		const payload = "do not repeat".repeat(2000);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { file_path: "a.txt", content: payload }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("edit", { path: "a.txt", edits: [{ old_text: payload }] }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("invalid arguments");
		const write = getMessageText(getToolResult(h, "write"));
		const edit = getMessageText(getToolResult(h, "edit"));
		expect(write).toContain("Unlisted arguments: file_path");
		expect(write).toContain("Expected: write(path: string, content: string)");
		expect(edit).toContain("edits.0.oldText: missing");
		expect(edit).toContain("Expected: edit(path: string, edits: { oldText: string, newText: string }[])");
		expect(write + edit).not.toContain("do not repeat");
	});

	it("returns plain values to scripts, serializes parallel edits and honors image settings", async () => {
		h = await createHarness({ extensionFactories, initialActiveToolNames: [...files, "codemode"] });
		await h.session.bindExtensions({});
		h.settingsManager.setImageAutoResize(false);
		const resize = vi.spyOn(images, "resizeImage");
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
		writeFileSync(join(h.tempDir, "pixel.png"), Buffer.from(png, "base64"));
		const code = `
			const path = "example.txt";
			const written = await tools.write({path, content: "first second"});
			const edits = await Promise.all(["first", "second"].map(oldText =>
				tools.edit({path, edits: [{oldText, newText: oldText.toUpperCase()}]})));
			const picture = await tools.read({path: "pixel.png"});
			return [written, ...edits, await tools.read({path}), picture.type, picture.mimeType, picture.note];`;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await h.session.prompt("use the file tools in a script");
		const result = getToolResult(h, "codemode");
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain("Wrote example.txt (1 line, 12 bytes).");
		expect(getMessageText(result)).toContain("Edited example.txt (+1 -1 lines, changes at line 1).");
		expect(getMessageText(result)).toContain('"FIRST SECOND","image","image/png","Image pixel.png [image/png]"');
		expect(resize).not.toHaveBeenCalled();
		for (const name of files) {
			const tool = getCurrentTools(h.session.messages).find((t) => t.name === name);
			expect(tool?.description).toContain(`Codemode: \`tools.${name}(args)\` resolves to`);
			expect(tool?.parameters).not.toHaveProperty("properties.wait_ms");
		}
	});
});
