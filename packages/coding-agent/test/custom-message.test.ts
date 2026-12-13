import { resetCapabilitiesCache, setCapabilities, Text } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { MarkdownTransformContext, MessageRenderer, MessageRenderOptions } from "../src/core/extensions/types.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("CustomMessageComponent", () => {
	test("provides output padding to custom renderers and updates it", () => {
		initTheme("dark");
		const optionsSeen: MessageRenderOptions[] = [];
		const renderer: MessageRenderer = (_message, options) => {
			optionsSeen.push(options);
			return new Text("custom", options.outputPad, 0);
		};
		const message: CustomMessage = {
			role: "custom",
			customType: "test",
			content: "custom",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(message, renderer, undefined, 1);

		expect(optionsSeen).toMatchObject([{ expanded: false, outputPad: 1 }]);
		expect(
			component
				.render(40)
				.map(stripAnsi)
				.some((line) => line.startsWith(" custom")),
		).toBe(true);

		component.setOutputPad(0);

		expect(optionsSeen.at(-1)).toMatchObject({ expanded: false, outputPad: 0 });
		expect(
			component
				.render(40)
				.map(stripAnsi)
				.some((line) => line.startsWith("custom")),
		).toBe(true);
	});

	test("previews background output as plain tool text without invoking Markdown transformers", () => {
		initTheme("dark");
		const transform = vi.fn((text: string) => text);
		const component = new CustomMessageComponent(
			{
				role: "custom",
				customType: "background-result",
				content: [
					{ type: "text", text: "[Background task task-1 completed]" },
					{ type: "text", text: `**data**\x1b[2J\x07\n${"more\n".repeat(12)}end of output` },
				],
				display: true,
				timestamp: Date.now(),
			},
			undefined,
			undefined,
			1,
			[transform],
		);
		const collapsed = component.render(80).join("\n");
		expect(collapsed).toContain("task-1 completed");
		expect(collapsed).toContain("**data**");
		expect(collapsed).not.toContain("\x1b[2J");
		expect(collapsed).not.toContain("\x07");
		expect(collapsed).not.toContain("end of output");
		component.setExpanded(true);
		expect(component.render(80).join("\n")).toContain("end of output");
		expect(transform).not.toHaveBeenCalled();
	});

	test("honors image settings for background results and rejects terminal escapes in image data", () => {
		initTheme("dark");
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		try {
			let show = true;
			const component = new CustomMessageComponent(
				{
					role: "custom",
					customType: "background-result",
					content: [
						{ type: "image", mimeType: "image/png", data: "YWJj" },
						{ type: "image", mimeType: "image/png", data: "\x1b[2J" },
					],
					display: true,
					timestamp: Date.now(),
				},
				undefined,
				undefined,
				1,
				[],
				undefined,
				undefined,
				{ getShowImages: () => show, getImageWidthCells: () => 24 },
			);
			const rendered = component.render(80).join("\n");
			expect(rendered).toContain(";YWJj");
			expect(rendered).not.toContain("\x1b[2J");
			expect(rendered).toContain("[Invalid image]");
			show = false;
			component.refreshImages();
			const hidden = component.render(80).join("\n");
			expect(hidden).not.toContain(";YWJj");
			expect(hidden).toContain("image/png");
		} finally {
			resetCapabilitiesCache();
		}
	});

	test("runs Markdown transformers on default-rendered content", () => {
		initTheme("dark");
		const contexts: MarkdownTransformContext[] = [];
		const message: CustomMessage = {
			role: "custom",
			customType: "test",
			content: "original",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(
			message,
			undefined,
			undefined,
			1,
			[
				(markdown, context) => {
					contexts.push(context);
					return markdown.replace("original", "transformed");
				},
			],
			"entry-1",
			"2025-01-15T10:30:00.000Z",
		);

		const rendered = component.render(40).map(stripAnsi).join("\n");
		expect(rendered).toContain("transformed");
		expect(rendered).not.toContain("original");
		expect(contexts[0]).toMatchObject({
			messageType: "custom",
			isStreaming: false,
			messageId: "entry-1",
			timestamp: "2025-01-15T10:30:00.000Z",
		});
	});
});
