/**
 * Built-in /usage, adapted from @tmustier/pi-usage-extension 0.10.2.
 * Copyright (c) 2026 Thomas Mustier. MIT; see THIRD_PARTY_NOTICES/pi-usage-extension.txt.
 */
import { Loader } from "@earendil-works/pi-tui";
import { parseArgs } from "../../cli/args.ts";
import { ENV_SESSION_DIR } from "../../config.ts";
import type { ExtensionFactory, InlineExtension } from "../../core/extensions/types.ts";
import { oneLine } from "../../core/tools/render-utils.ts";
import { resolvePath } from "../../utils/paths.ts";
import { type CollectProgress, collectUsageData } from "./data.ts";
import { UsageComponent } from "./ui.ts";

/** Scan saved sessions only when the user opens the dashboard. */
export function createUsageExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerCommand("usage", {
			description: "Show usage, costs and trends across saved sessions",
			async handler(_args, ctx) {
				if (ctx.mode !== "tui") return ctx.ui.notify("/usage requires interactive mode.", "warning");
				let sessionsDir = ctx.sessionManager.getCustomSessionDir();
				// --no-session has no storage of its own, but the dashboard still shows saved history.
				if (!ctx.sessionManager.getSessionDir()) {
					const configured =
						parseArgs(process.argv.slice(2)).sessionDir ||
						process.env[ENV_SESSION_DIR] ||
						pi.getSettings().sessionDir;
					if (configured) sessionsDir = resolvePath(configured, ctx.cwd);
				}
				await ctx.ui.custom<void>((tui, theme, kb, done) => {
					const abort = new AbortController();
					const loader = new Loader(
						tui,
						(s) => theme.fg("accent", s),
						(s) => theme.fg("muted", s),
						"Loading usage…",
					);
					let dashboard: UsageComponent | undefined;
					// Use one dialog so a reload or session switch during the scan cannot reopen a stale view.
					void collectUsageData({
						sessionsDir,
						signal: abort.signal,
						onProgress(progress) {
							if (!abort.signal.aborted && progress.filesToParse) loader.setMessage(progressMessage(progress));
						},
					})
						.then((data) => {
							if (!data || abort.signal.aborted) return;
							loader.stop();
							dashboard = new UsageComponent(tui, theme, kb, data, done);
							tui.requestRender();
						})
						.catch((error: unknown) => {
							if (abort.signal.aborted) return;
							done();
							ctx.ui.notify(
								`Could not load usage: ${oneLine(error instanceof Error ? error.message : String(error))}`,
								"error",
							);
						});
					return {
						capturesViewportInput: true,
						render: (width) => (dashboard ?? loader).render(width),
						invalidate: () => (dashboard ?? loader).invalidate(),
						handleInput(input) {
							if (dashboard) dashboard.handleInput(input);
							else if (kb.matches(input, "tui.select.cancel") || kb.matches(input, "app.usage.close")) done();
						},
						dispose() {
							abort.abort();
							loader.stop();
						},
					};
				});
			},
		});
	};
}

function progressMessage({ mode, sinceMs, filesParsed, filesToParse }: CollectProgress): string {
	const files = `${filesParsed.toLocaleString()}/${filesToParse.toLocaleString()} files`;
	if (mode === "first-run") return `Building usage history for the first time… (${files})`;
	if (mode === "rebuild") return `Rebuilding usage history… (${files})`;
	const since = sinceMs === null ? "" : ` since ${new Date(sinceMs).toLocaleString()}`;
	return `Updating usage history${since}… (${files})`;
}

export const usageExtension: InlineExtension = {
	name: "usage",
	factory: createUsageExtension(),
	builtin: true,
	replaceable: true,
};
