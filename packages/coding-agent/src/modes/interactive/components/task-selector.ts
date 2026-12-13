// The /tasks list keeps selection on the same task when a completion reorders the rows.
import { type Component, getKeybindings, SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { formatTaskRow, orderedTasks } from "../../../core/background-controls.ts";
import { getSelectListTheme, theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";

export class TaskSelector implements Component {
	readonly capturesViewportInput = true;
	private readonly session: Pick<
		AgentSession,
		"getBackgroundTasks" | "cancelBackgroundTask" | "subscribeBackgroundTasks"
	>;
	private readonly unsubscribe: () => void;
	private timer?: ReturnType<typeof setInterval>;
	private list!: SelectList;

	constructor(session: TaskSelector["session"], done: () => void, requestRender: () => void) {
		this.session = session;
		const refresh = () => {
			const selected = this.list?.getSelectedItem()?.value;
			const tasks = orderedTasks(session.getBackgroundTasks());
			const now = Date.now();
			this.list = new SelectList(
				tasks.map((task) => ({ value: task.id, label: formatTaskRow(task, now) })),
				10,
				getSelectListTheme(),
			);
			this.list.setSelectedIndex(tasks.findIndex((task) => task.id === selected));
			this.list.onCancel = done;
			if (tasks[0]?.status === "running") {
				this.timer ??= setInterval(refresh, 1000);
			} else {
				clearInterval(this.timer);
				this.timer = undefined;
			}
			requestRender();
		};
		this.unsubscribe = session.subscribeBackgroundTasks(refresh);
		refresh();
	}

	dispose(): void {
		this.unsubscribe();
		clearInterval(this.timer);
	}

	invalidate(): void {
		this.list.invalidate();
	}

	handleInput(data: string): void {
		if (getKeybindings().matches(data, "app.tasks.cancel")) {
			const id = this.list.getSelectedItem()?.value;
			if (id) this.session.cancelBackgroundTask(id);
			return;
		}
		this.list.handleInput(data);
	}

	render(width: number): string[] {
		const hints = [
			keyHint("tui.select.up", ""),
			keyHint("tui.select.down", "select"),
			keyHint("app.tasks.cancel", "cancel"),
			keyHint("tui.select.cancel", "close"),
		];
		return [
			theme.bold(truncateToWidth("Background tasks", width)),
			...this.list.render(width),
			truncateToWidth(hints.join(" "), width),
		];
	}
}
