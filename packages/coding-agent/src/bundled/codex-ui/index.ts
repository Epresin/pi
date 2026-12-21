// Optional transcript presentation. No tool registration, model prompts or task ownership.
import { basename } from "node:path";
import { APP_TITLE } from "../../config.ts";
import type { ExtensionContext, ExtensionFactory, InlineExtension } from "../../core/extensions/types.ts";
import { editRenderers } from "../../core/tools/renderers/edit.ts";
import { createCodexLayout, renderSummary } from "./layout.ts";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Give the TUI compact tool and summary rows and a working indicator in the terminal title. */
export function createCodexUiExtension(): ExtensionFactory {
	return (pi) => {
		let timer: ReturnType<typeof setInterval> | undefined;
		let frame = 0;
		let baseTitle = "";
		let redraw: (() => void) | undefined;
		const layout = createCodexLayout((requestRender) => {
			if (timer) redraw = requestRender;
			return frame < 5 ? "•" : "◦";
		});
		pi.registerSummaryRenderer(renderSummary);
		pi.registerToolRenderer((name, next) => {
			const native = next();
			if (native?.layout) return native;
			// Only Pi's own edit renderer can hand its framing to the layout without losing its live diff.
			if (
				native?.renderShell === "self" &&
				(name !== "edit" ||
					native.renderCall !== editRenderers.renderCall ||
					native.renderResult !== editRenderers.renderResult)
			) {
				return native;
			}
			return {
				renderCall: native?.renderCall,
				renderResult: native?.renderResult,
				renderTaskNotice: native?.renderTaskNotice,
				layout,
			};
		});

		function title(ctx: ExtensionContext) {
			const name = ctx.sessionManager.getSessionName();
			const cwd = basename(ctx.sessionManager.getCwd());
			return name ? `${APP_TITLE} - ${name} - ${cwd}` : `${APP_TITLE} - ${cwd}`;
		}

		function stop(ctx: ExtensionContext) {
			if (!timer) return;
			clearInterval(timer);
			timer = undefined;
			redraw = undefined;
			frame = 0;
			ctx.ui.setTitle(title(ctx));
		}

		pi.on("agent_start", (_event, ctx) => {
			if (ctx.mode !== "tui" || timer) return;
			// Session name lookup walks the branch. Don't repeat it on every animation frame.
			baseTitle = title(ctx);
			ctx.ui.setTitle(`${FRAMES[0]} ${baseTitle}`);
			timer = setInterval(() => {
				frame = (frame + 1) % FRAMES.length;
				ctx.ui.setTitle(`${FRAMES[frame]} ${baseTitle}`);
				// Only rows still painting a pending dot request the next half-second tick.
				if (frame % 5 === 0 && redraw) {
					const render = redraw;
					redraw = undefined;
					render();
				}
			}, 100);
			timer.unref();
		});
		pi.on("session_info_changed", (_event, ctx) => {
			if (timer) baseTitle = title(ctx);
		});
		pi.on("agent_end", (_event, ctx) => stop(ctx));
		pi.on("agent_settled", (_event, ctx) => stop(ctx));
		pi.on("session_shutdown", (_event, ctx) => stop(ctx));
	};
}

export const codexUiExtension: InlineExtension = {
	name: "codex-ui",
	factory: createCodexUiExtension(),
	builtin: true,
};
