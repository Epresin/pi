// Run the real shell backend in an isolated directory; the model and its replies are offline.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type ToolCall } from "@earendil-works/pi-ai";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { compile } from "@earendil-works/pi-schema";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { builtInExtensions } from "../../src/extensions/index.ts";
import { createTaskBashExtension } from "../../src/extensions/task-bash.ts";
import * as shell from "../../src/utils/shell.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";
import { expireWait } from "./task-fixtures.ts";

const tools = ["wait", "cancel", "bash"];
let h: Harness;

async function setup(options: HarnessOptions = {}, bash: ExtensionFactory = createTaskBashExtension()) {
	h = await createHarness({
		initialActiveToolNames: tools,
		...options,
		extensionFactories: [bash, ...(options.extensionFactories ?? [])],
	});
	await h.session.bindExtensions({});
}

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await h.session.beginShutdown();
	h.cleanup();
});

async function call(name: string, args: ToolCall["arguments"]) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" }),
		fauxAssistantMessage("ok"),
		fauxAssistantMessage("received"),
	]);
	await h.session.prompt(name);
	return getToolResult(h, name);
}

function notifications() {
	return h.session.messages.filter((m) => m.role === "custom" && m.customType === "task-result").map(getMessageText);
}

async function captureResults() {
	const outputs: unknown[] = [];
	await setup({
		extensionFactories: [
			(pi) => {
				pi.on("tool_result", (e) => {
					if (e.toolName === "bash") outputs.push(e.structuredContent);
				});
			},
		],
	});
	return outputs;
}

// The shell emits the first chunk, waits for a test-owned file, then exits non-zero.
const held =
	'echo $$ > pid; echo start >> starts; printf "first\\n"; while [ ! -f release ]; do sleep 0.03; done; printf "second\\n" >&2; exit 7';

/** Advance just the foreground window, not the process. Wait for actual OS output before advancing. */
async function background(command = held) {
	const preview = Promise.withResolvers<void>();
	const unsubscribe = h.session.subscribe((e) => {
		if (e.type === "tool_execution_update" && getMessageText(e.partialResult).includes("first")) preview.resolve();
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const started = call("bash", { command });
		await Promise.race([
			preview.promise,
			started.then((m) => {
				throw new Error(getMessageText(m));
			}),
		]);
		await setImmediate();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(h.eventsOfType("tool_execution_end")).toHaveLength(0);
		expect(h.session.getBackgroundTasks()).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		const receipt = getMessageText(await started);
		expect(receipt).toContain("first\n");
		const id = receipt.match(/^Task (task_[a-f0-9]+) \(bash\) running\./)?.[1];
		if (!id) throw new Error(`Missing Bash receipt: ${receipt}`);
		return id;
	} finally {
		unsubscribe();
		vi.useRealTimers();
	}
}

async function finishWhileWaiting() {
	const waiting = Promise.withResolvers<void>();
	const unsubscribe = h.session.subscribe((e) => {
		if (e.type === "tool_execution_start" && e.toolName === "wait") waiting.resolve();
	});
	const pending = call("wait", { wait_ms: 5000 });
	await waiting.promise;
	unsubscribe();
	writeFileSync(join(h.tempDir, "release"), "");
	expect(getMessageText(await pending)).toBe("Notification available.");
	expect(notifications()).toHaveLength(1);
	return notifications()[0];
}

describe("Bash registration and foreground calls", () => {
	it("shares the command-only schema with scripts and describes backgrounding only on direct calls", async () => {
		const selection = ["bash", "codemode", "wait", "cancel"];
		await setup({
			initialActiveToolNames: selection,
			allowedToolNames: selection,
			extensionFactories: [createCodemodeExtension()],
		});
		h.setResponses([fauxAssistantMessage("ok")]);
		await h.session.prompt("tools");
		const head = h.session.messages[0];
		if (head?.role !== "system") throw new Error("Missing initial system message");
		expect(head.sections?.tools).toBe(`<tools>
- bash: Execute Bash commands (e.g. ls, grep, find)
- codemode: Run JavaScript that calls other tools
- wait: Wait for the next background task event
- cancel: Cancel a running task
</tools>`);
		const run = head.toolsAdded?.find((tool) => tool.name === "bash");
		expect(run?.description).toContain("If still running after 30 seconds, the command continues in the background.");
		expect(run?.description).toContain("2000 lines or 50 KiB keeps the beginning and end");
		expect(run?.description).not.toMatch(/wait_ms|Not available in codemode scripts/);
		expect(run?.parameters).toEqual({
			type: "object",
			additionalProperties: false,
			required: ["command"],
			properties: { command: { type: "string", minLength: 1, description: "Shell command to execute" } },
		});
		const definition = h.session.getToolDefinition("bash");
		expect(definition?.nested?.parameters).toBe(definition?.parameters);
	});

	it("is an opt-in CLI extension, not an automatic grant of shell access", async () => {
		const builtin = builtInExtensions.find((input) => typeof input !== "function" && input.name === "bash");
		if (!builtin || typeof builtin === "function") throw new Error("Missing built-in Bash extension");
		await setup({ initialActiveToolNames: tools.slice(0, 2) }, builtin.factory);
		expect(h.session.getActiveToolNames()).toEqual(tools.slice(0, 2));
		expect(h.session.getCallableToolNames()).toEqual([]);
		expect(h.session.getAllTools().map((t) => t.name)).toEqual(tools);
		h.session.setActiveToolsByName(tools);
		expect(h.session.getCallableToolNames()).toEqual(["bash"]);
		expect(h.session.getToolDefinition("bash")?.namespace).toBeUndefined();
		expect(h.session.getToolDefinition("bash__run")).toBeUndefined();
	});

	it("exposes only command and runs in the session cwd with its prefix and environment", async () => {
		await setup({ settings: { shellCommandPrefix: "export TEST_PREFIX=hello" } });
		const result = await call("bash", {
			command: 'echo "$TEST_PREFIX $PI_SESSION_ID"; echo ok > started',
		});
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain(`hello ${h.session.sessionId}`);
		expect(getMessageText(result)).toContain("Command exited with code 0");
		expect(readFileSync(join(h.tempDir, "started"), "utf8").trim()).toBe("ok");
		const declarations = convertResponsesTools(getCurrentTools(h.session.messages), { strict: null });
		const tool = declarations.find((item) => item.type === "function" && item.name === "bash");
		if (tool?.type !== "function" || !tool.parameters) throw new Error("Expected Bash parameters");
		expect(tool.strict).toBe(true);
		expect(Object.keys(tool.parameters.properties ?? {})).toEqual(["command"]);
		const validator = compile(tool.parameters);
		expect(validator.errors({ command: "true" })).toEqual([]);
		expect(validator.errors({ command: "true", wait_ms: 5000 })).not.toEqual([]);
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
		expect(notifications()).toEqual([]);
	});

	it("rejects invalid options before spawning", async () => {
		await setup();
		const command = "echo bad > unexpected";
		const invalid: ToolCall["arguments"][] = [
			{ timeout: 2 },
			{ time_out: 2 },
			{ wait_ms: 5000 },
			{ input: "yes" },
			{ mode: "background" },
			{ pty: true },
			{ task_id: "T" },
		];
		for (const args of invalid) {
			const result = await call("bash", { command, ...args });
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain("Validation failed");
			expect(getMessageText(result)).toContain("Expected: bash(command: string)");
			expect(getMessageText(result)).not.toContain(command);
		}
		expect(existsSync(join(h.tempDir, "unexpected"))).toBe(false);
	});

	it("does not issue a receipt for a spawn failure", async () => {
		await setup();
		vi.spyOn(shell, "getShellConfig").mockReturnValueOnce({ shell: join(h.tempDir, "missing"), args: ["-c"] });
		const failed = await call("bash", { command: "true" });
		expect(failed.isError).toBe(true);
		expect(getMessageText(failed)).toContain("ENOENT");
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
		expect(notifications()).toEqual([]);
	});

	it("keeps nonzero exit output and supplies no interactive stdin", async () => {
		await setup();
		const result = await call("bash", {
			command: "if read -r unused; then exit 8; fi; echo failure >&2; exit 3",
		});
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toMatch(/^failure\s+Command exited with code 3$/);
		expect(notifications()).toEqual([]);
	});
});

describe("Bash output and lifetime", () => {
	it("splits output across a 30-second receipt, committed waits and an automatic exit notification", async () => {
		const outputs: unknown[] = [];
		let reject = true;
		await setup({
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", (e) => {
						if (e.toolName === "bash") outputs.push(e.structuredContent);
						if (e.toolName === "wait" && reject) {
							reject = false;
							return { content: [{ type: "text", text: "wait failed" }], isError: true };
						}
					});
				},
			],
		});
		const task_id = await background(
			held.replace(
				"while",
				"while [ ! -f next ]; do sleep 0.03; done; printf 'stale\\rmiddle\\n'; touch sent; while",
			),
		);
		expect(outputs).toHaveLength(0);
		writeFileSync(join(h.tempDir, "next"), "");
		await vi.waitFor(() => expect(existsSync(join(h.tempDir, "sent"))).toBe(true));
		const wait = () => call("wait", { wait_ms: 5000 });
		expect((await expireWait(wait)).isError).toBe(true);
		const progress = getMessageText(await expireWait(wait));
		expect(progress).toContain(`${task_id} (bash) running; elapsed`);
		expect(progress).toContain("middle\n");
		expect(progress).not.toMatch(/first|stale|\r/);
		const quiet = getMessageText(await expireWait(wait));
		expect(quiet).toContain(`${task_id} (bash) running`);
		expect(quiet).not.toMatch(/first|middle|No new output/);
		const message = await finishWhileWaiting();
		expect(message).toContain(`${task_id} (bash) completed; tool error follows`);
		expect(h.session.getBackgroundTasks()).toMatchObject([{ taskId: task_id, status: "failed", inspectable: false }]);
		expect(message).toMatch(/second\s+Command exited with code 7$/);
		expect(message).not.toMatch(/first|middle/);
		expect(outputs).toEqual([
			{
				output: "first\nstale\rmiddle\nsecond\n",
				exit_code: 7,
				truncated: false,
				timed_out: false,
				wall_time_seconds: expect.any(Number),
			},
		]);
		expect(readFileSync(join(h.tempDir, "starts"), "utf8").trim()).toBe("start");
		expect(notifications()).toHaveLength(1);
	});

	it("cancels after the fixed foreground window without returning unread bytes", async () => {
		await setup();
		const task_id = await background();
		const pid = Number(readFileSync(join(h.tempDir, "pid"), "utf8"));
		const reply = await call("cancel", { task_id });
		expect(reply).toMatchObject({ isError: false, details: { taskId: task_id, status: "cancelled" } });
		expect(getMessageText(reply)).toBe(`Task ${task_id} cancelled.`);
		if (process.platform !== "win32") expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
		expect(notifications()).toEqual([]);
	});

	it("lets the operator stop a real job without exposing the configured prefix or requiring the cancel tool", async () => {
		await setup({ excludedToolNames: ["cancel"], settings: { shellCommandPrefix: "export PRIVATE_PREFIX=yes" } });
		const id = await background();
		const [row] = h.session.getBackgroundTasks();
		expect(row).toMatchObject({ taskId: id, tool: "bash", title: held, inspectable: false, status: "running" });
		expect(h.session.inspectBackgroundTask(row)).toBeUndefined();
		const pid = Number(readFileSync(join(h.tempDir, "pid"), "utf8"));
		expect(h.session.cancelBackgroundTask(row)).toBe(true);
		expect(h.session.cancelBackgroundTask(row)).toBe(false);
		await vi.waitFor(() => expect(notifications()).toEqual([`Task ${id} (bash) cancelled by user.`]));
		await h.session.waitForIdle();
		expect(h.session.getBackgroundTasks()).toMatchObject([{ status: "cancelled" }]);
		if (process.platform !== "win32") expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
	});

	it("delivers the remaining tail even when no wait tool is registered", async () => {
		await setup({ excludedToolNames: ["wait"] });
		await background();
		writeFileSync(join(h.tempDir, "release"), "");
		await vi.waitFor(() => expect(notifications()).toHaveLength(1));
		expect(notifications()[0]).toContain("second\n");
		expect(notifications()[0]).not.toContain("first\n");
	});

	it("strips terminal controls from receipt and notification text but preserves the program value", async () => {
		const outputs = await captureResults();
		const command = held.replace("first", "\\033[32mfirst\\033[0m").replace("second", "second\\007");
		await background(command);
		expect(getMessageText(getToolResult(h, "bash"))).not.toContain("\x1b");
		const message = await finishWhileWaiting();
		expect(message).toContain("second\n");
		expect(message).not.toContain("\x07");
		expect(outputs).toMatchObject([{ output: "\x1b[32mfirst\x1b[0m\nsecond\x07\n" }]);
	});

	it("collapses progress within each line without losing CRLF lines or changing the program result", async () => {
		const outputs = await captureResults();
		const result = await call("bash", { command: `printf 'one\\r\\n10%%\\r20%%\\r30%%\\r\\n\\rfoo\\rbar\\r'` });
		expect(getMessageText(result)).toBe("one\n30%\nbar\nCommand exited with code 0");
		expect(outputs).toMatchObject([{ output: "one\r\n10%\r20%\r30%\r\n\rfoo\rbar\r" }]);
	});

	it("keeps the final progress frame before the next log line even if the redraws alone exceed the byte limit", async () => {
		const outputs = await captureResults();
		vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", h.tempDir);
		const result = await call("bash", { command: `printf 'start\\n0%%\\r%060000d\\r100%%\\r\\ndone\\n' 1` });
		const display = getMessageText(result);
		expect(display).toContain("start\n[Omitted 60004 bytes starting at offset 6.]\n100%\ndone\n");
		expect(outputs).toMatchObject([{ output: `start\n0%\r${"0".repeat(59999)}1\r100%\r\ndone\n` }]);
	});

	it("keeps raw offsets when a receipt collapses frames and ends inside an ANSI sequence", async () => {
		const outputs = await captureResults();
		const command = held.replace("first\\n", "old\\rfirst\\n\\033[3").replace("second", "1mstale\\rsecond\\033[0m");
		await background(command);
		expect(getMessageText(getToolResult(h, "bash"))).not.toMatch(/old|\r|\[3/);
		const message = await finishWhileWaiting();
		expect(message).toContain("[Continuing from byte offset 10.]\nsecond\n");
		expect(message).not.toMatch(/first|stale|\r|1m/);
		expect(outputs).toMatchObject([{ output: "old\rfirst\n\x1b[31mstale\rsecond\x1b[0m\n" }]);
	});

	it("starts a large final delivery after the receipt, not at the beginning of the log", async () => {
		await setup();
		vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", h.tempDir);
		await background(held.replace("second", "next\\n%0300000d\\nsecond"));
		const message = await finishWhileWaiting();
		expect(message).toContain(
			"[Continuing from byte offset 6.]\nnext\n[Omitted 300001 bytes starting at offset 11.]\nsecond\n",
		);
		expect(message).not.toContain("first\n");
	});

	it("does not acknowledge a collapsed receipt rewritten in place by a message hook", async () => {
		await setup({
			extensionFactories: [
				(pi) => {
					pi.on("message_end", ({ message }) => {
						if (message.role !== "toolResult" || message.toolName !== "bash") return;
						for (const block of message.content) {
							if (block.type === "text" && block.text === "first\n") block.text = "modified first\n";
						}
						return { message };
					});
				},
			],
		});
		await background(held.replace("first", "stale\\rfirst"));
		expect(getMessageText(getToolResult(h, "bash"))).toContain("modified first\n");
		expect(await finishWhileWaiting()).toContain("first\nsecond\n");
	});

	it("bounds the displayed beginning and end independently of the structured value and saves the full log", async () => {
		const outputs = await captureResults();
		vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", h.tempDir);
		const result = await call("bash", { command: `printf 'start\\n%01200000d\\nend\\n' 1` });
		const display = getMessageText(result);
		const path = display.match(/\[Full output: (.+)\]/)?.[1];
		if (!path) throw new Error("Missing Bash log");
		expect(display).toMatch(/^start\n\[Omitted 1200001 bytes starting at offset 6\.\]\nend\n/);
		expect(result.isError).toBe(false);
		expect(outputs[0]).toMatchObject({
			output: expect.stringMatching(/^start\n0+\n\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n\n0+1\nend\n$/),
			truncated: true,
			full_output_path: path,
			exit_code: 0,
		});
		expect(readFileSync(path, "utf8")).toBe(`start\n${"0".repeat(1_199_999)}1\nend\n`);
	});

	it("keeps output and reports omissions if the spill directory is unavailable", async () => {
		await setup();
		vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", join(h.tempDir, "missing"));
		const result = await call("bash", { command: `printf '%01200000d' 1; printf '\\nlast-line\\n'; exit 3` });
		expect(getMessageText(result)).toMatch(/Omitted \d+ bytes.*\nlast-line\n/);
		expect(getMessageText(result)).toContain("Could not save the full output");
		expect(getMessageText(result)).not.toContain("Full output:");
		expect(result.isError).toBe(true);
	});
});

describe("Bash in Codemode", () => {
	it("returns raw redrawn lines to scripts, including bytes omitted from a direct model call", async () => {
		await setup({ initialActiveToolNames: [...tools, "codemode"], extensionFactories: [createCodemodeExtension()] });
		vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", h.tempDir);
		const command = `printf 'start\\n0%%\\r%060000d\\r100%%\\r\\ndone\\n' 1`;
		const result = await call("codemode", {
			code: `const r = await tools.bash({command:${JSON.stringify(command)}}); return [r.output.length, r.output.slice(0, 9), r.output.slice(-12), r.truncated];`,
		});
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain('[60021,"start\\n0%\\r","\\r100%\\r\\ndone\\n",false]');
	});

	it("documents only command in api() and returns one structured value on nonzero exit", async () => {
		await setup({ initialActiveToolNames: [...tools, "codemode"], extensionFactories: [createCodemodeExtension()] });
		const result = await call("codemode", {
			code: `text(await api("bash")); const r = await tools.bash({command:"echo out; exit 3"}); return [r.output, r.exit_code, r.timed_out];`,
		});
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain('["out\\n",3,false]');
		expect(getMessageText(result)).toContain("tools.bash(args: { command: string");
		expect(getMessageText(result)).toContain("up to 1 MiB");
		expect(getMessageText(result)).not.toMatch(/wait_ms|bash__read|task_id|30 seconds|50 KiB/);
		const run = getCurrentTools(h.session.messages).find((tool) => tool.name === "bash");
		expect(run?.description).toContain("\n\nCodemode: `tools.bash({ command })` resolves to `{ output,");
		expect(run?.description).not.toContain("wait_ms");
		for (const code of [
			'return tools.bash({command:"true",wait_ms:0})',
			'return tools.bash({command:"true",timeout:1})',
			'return tools.bash.read({task_id:"T"})',
		]) {
			expect((await call("codemode", { code })).isError).toBe(true);
		}
		expect(notifications()).toEqual([]);
	});

	it("lists Bash as a standalone function, not a namespace", async () => {
		await setup({ initialActiveToolNames: [...tools, "codemode"], extensionFactories: [createCodemodeExtension()] });
		const result = await call("codemode", { code: "return await api()" });
		expect(getMessageText(result)).toMatch(/Output:\n+tools\.bash$/);
		expect((await call("codemode", { code: 'return tools.bash.run({command:"true"})' })).isError).toBe(true);
	});

	it("reports a host deadline as a structured value, not a cancellation", async () => {
		await setup(
			{ initialActiveToolNames: [...tools, "codemode"], extensionFactories: [createCodemodeExtension()] },
			createTaskBashExtension({ timeoutSeconds: 0.5 }),
		);
		const result = await call("codemode", {
			code: `const r = await tools.bash({command:"echo ready; sleep 15"}); return [r.output,r.timed_out,r.exit_code];`,
		});
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toContain('["ready\\n",true,null]');
		expect(notifications()).toEqual([]);
	});

	it("cancels a real command when the enclosing script is aborted without leaving a background task", async () => {
		await setup({ initialActiveToolNames: [...tools, "codemode"], extensionFactories: [createCodemodeExtension()] });
		const running = call("codemode", { code: `return await tools.bash({command:${JSON.stringify(held)}});` });
		const path = join(h.tempDir, "pid");
		await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 5000 });
		await h.session.abort();
		expect((await running).isError).toBe(true);
		if (process.platform !== "win32")
			expect(() => process.kill(Number(readFileSync(path, "utf8")), 0)).toThrow(/ESRCH/);
		expect(getMessageText(await call("wait", {}))).toBe("No background tasks to wait for.");
		expect(notifications()).toEqual([]);
	});

	it("samples only the root and keeps the entire Bash value for its parent", async () => {
		await setup({
			initialActiveToolNames: [...tools, "parent"],
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "parent",
						label: "Parent",
						description: "Nested Bash",
						parameters: Type.Object({}),
						exposure: "model-only",
						execute(_args, { tasks }) {
							return tasks.run({ yieldMs: 0 }, (work) => ({
								done: work
									.executeTool("bash", { command: held })
									.then(({ result }) => result.structuredContent),
								finish: (value) => ({ content: [{ type: "text", text: "parent finished" }], details: value }),
							}));
						},
					});
				},
			],
		});
		await call("parent", {});
		await vi.waitFor(() =>
			expect(
				h.eventsOfType("tool_execution_update").some((e) => getMessageText(e.partialResult).includes("first")),
			).toBe(true),
		);
		const progress = getMessageText(await expireWait(() => call("wait", { wait_ms: 5000 })));
		expect(progress).toContain("(parent) running");
		expect(progress).not.toMatch(/bash|first/);
		expect(await finishWhileWaiting()).toContain("parent finished");
		expect(h.session.messages.find((m) => m.role === "custom" && m.customType === "task-result")).toMatchObject({
			details: { tool: "parent", result: { output: "first\nsecond\n", exit_code: 7 } },
		});
	});
});
