// Measure window selection, a cold transcript and repeated updates to its live tail (no terminal I/O).
// From packages/coding-agent: node --import ./src/experimental/source-resolver.ts test/interactive-transcript-bench.ts
import { performance } from "node:perf_hooks";
import { Container, Text, TuiAltScreen } from "@earendil-works/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { ExploringGroupComponent } from "../src/modes/interactive/components/exploring-group.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { getMessageWindow } from "../src/modes/interactive/transcript-window.ts";

initTheme("codex");
const ui = new TuiAltScreen(new VirtualTerminal(80, 50));
const messages = Array.from({ length: 100_000 }, (_, i) => ({
	role: "user" as const,
	content: `row ${i}`,
	timestamp: i,
}));
const start = performance.now();
const window = getMessageWindow(messages, SETTINGS_DEFAULTS.transcript.maxMessages);
console.log(
	`Selected ${window.messages.length} of ${messages.length} messages in ${(performance.now() - start).toFixed(2)} ms`,
);

function read(index: number): ToolExecutionComponent {
	const path = `src/file-${index}.ts`;
	const tool = new ToolExecutionComponent("read", path, { path }, {}, undefined, ui, process.cwd());
	tool.updateResult({ content: [{ type: "text", text: "done" }], isError: false });
	return tool;
}

for (const count of [100, 500, 1000]) {
	const chat = new Container();
	const groups = Array.from({ length: count }, (_, i) => {
		const group = new ExploringGroupComponent(read(i * 3), ui);
		group.addItem(read(i * 3 + 1));
		group.addItem(read(i * 3 + 2));
		chat.addChild(group);
		return group;
	});
	const tail = new Text("stream", 1, 0);
	chat.addChild(tail);
	const cold = performance.now();
	const lines = chat.render(80).length;
	const warm = performance.now();
	const frames = 100;
	for (let i = 0; i < frames; i++) {
		tail.setText(`stream ${i}`);
		chat.render(80);
	}
	const ms = (performance.now() - warm) / frames;
	console.log(
		`${count} groups, ${lines} lines: first layout ${(warm - cold).toFixed(2)} ms, updates ${ms.toFixed(3)} ms/frame`,
	);
	for (const group of groups) group.dispose();
}
