// Offline walkthrough: node --import ./src/experimental/source-resolver.ts test/suite/task-demo.ts
// The faux model only sees transcript content. It has no access to the registry or task handles.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, type ToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { loadExtensions } from "../../src/core/extensions/loader.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, getToolResult } from "./harness.ts";

const extension = fileURLToPath(new URL("../../src/extensions/task-counter.ts", import.meta.url));
const extensionsResult = await loadExtensions([extension], process.cwd());
assert.deepEqual(extensionsResult.errors, []);
assert.deepEqual(
	extensionsResult.extensions.flatMap((ext) => [...ext.tools.keys()]),
	["counter__run", "counter__send"],
);
const harness = await createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
const { session } = harness;
const delivered: string[] = [];

function call(name: string, args: ToolCall["arguments"]) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function target({ messages }: TranscriptContext) {
	const prompt = messages.findLast(
		(m) => m.role === "user" && getMessageText(m).startsWith('<task-notification type="input"'),
	);
	const match = getMessageText(prompt).match(
		/^<task-notification type="input" task_id="(task_[a-f0-9-]+)" tool="counter__run">/,
	);
	if (!match) throw new Error("No visible request for input");
	return match[1];
}

try {
	await session.bindExtensions({});
	session.subscribe((event) => {
		if (event.type === "tool_execution_start") console.log(`> ${event.toolName}`, event.args);
		if (event.type !== "message_end") return;
		const { message } = event;
		if (message.role !== "toolResult" && message.role !== "custom") return;
		const text = getMessageText(message);
		console.log(`< ${message.role === "custom" ? message.customType : message.toolName}: ${text.trim()}`);
		if (message.role === "custom" && message.customType === "task-result") delivered.push(text);
	});

	console.log("\n1. Default wait: live previews, one result for the model");
	const stopPreview = session.subscribe((event) => {
		if (event.type === "tool_execution_update") console.log(`  [preview] ${getMessageText(event.partialResult)}`);
	});
	harness.setResponses([call("counter__run", { count: 5 }), fauxAssistantMessage("done")]);
	await session.prompt("count to five");
	stopPreview();
	assert.equal(
		getMessageText(getToolResult(harness, "counter__run")),
		"running1\nrunning2\nrunning3\nrunning4\nrunning5\nCounted 5.",
	);
	assert.equal(delivered.length, 0);

	console.log("\n2. Receipt, timed wait, then automatic delivery: every line appears once");
	harness.setResponses([
		call("counter__run", { count: 5, interval_ms: 2_200, wait_ms: 5_000 }),
		call("task__wait", { wait_ms: 5_000 }),
		call("task__wait", {}),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("wait for five");
	const receipt = getMessageText(getToolResult(harness, "counter__run"));
	assert.match(receipt, /^Task task_.* running\./);
	const progress = session.messages.find((m) => m.role === "toolResult" && m.toolName === "task__wait");
	assert.match(getMessageText(progress), /Wait timed out/);
	assert.equal(getMessageText(getToolResult(harness, "task__wait")), "Notification available.");
	assert.equal(delivered.length, 1);
	assert.match(delivered[0], /running5\nCounted 5\.$/);
	assert.deepEqual(`${receipt}${getMessageText(progress)}${delivered[0]}`.match(/running\d/g), [
		"running1",
		"running2",
		"running3",
		"running4",
		"running5",
	]);

	console.log("\n3. Paused counter: task__wait returns early for input without repeating the receipt");
	harness.setResponses([
		call("counter__run", { interval_ms: 0, pause_at: 2, wait_ms: 5_000 }),
		call("task__wait", { wait_ms: 30_000 }),
		(ctx) => call("counter__send", { task_id: target(ctx), input: "yes" }),
		(ctx) => {
			const notices = ctx.messages
				.filter((m) => m.role === "user" && getMessageText(m).startsWith("<task-notification "))
				.map(getMessageText)
				.filter((body) => body.includes(`task_id="${target(ctx)}"`));
			assert.equal(notices.length, 2);
			assert.ok(
				notices[1].startsWith(
					`<task-notification type="result" task_id="${target(ctx)}" tool="counter__run" status="completed">`,
				),
			);
			console.log(`\nModel view of automatic notifications:\n${notices.join("\n\n")}`);
			return fauxAssistantMessage("done");
		},
	]);
	await session.prompt("pause at two");
	assert.match(getMessageText(getToolResult(harness, "counter__run")), /running1\nrunning2/);
	assert.match(getMessageText(getToolResult(harness, "task__wait")), /needs input.*counter__send/);
	assert.equal(session.getLastAssistantText(), "done");
	assert.equal(delivered.length, 2);
	assert.match(delivered[1], /running3\nrunning4\nrunning5\nCounted 5\.$/);
	assert.doesNotMatch(delivered[1], /running[12]/);
} finally {
	await session.beginShutdown();
	harness.cleanup();
}
