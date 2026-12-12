// Keep the model list mounted while choosing an effort. Only the final choice changes a session or tier.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type Api,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	modelsAreEqual,
} from "@earendil-works/pi-ai";
import { Container, type Focusable, type TUI } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { DEFAULT_THINKING_LEVEL } from "../../../core/defaults.ts";
import { ModelSelectorComponent } from "./model-selector.ts";
import { ThinkingSelectorComponent } from "./thinking-selector.ts";

type Selection =
	| {
			kind: "session";
			initialSearchInput?: string;
			onSelect: (model: Model<Api>, thinkingLevel: ThinkingLevel, persist: boolean) => void;
	  }
	| {
			kind: "tier";
			name: string;
			model?: Model<Api>;
			effort?: ThinkingLevel;
			onSelect: (model?: Model<Api>, effort?: ThinkingLevel) => void;
	  };

export class ModelEffortSelector extends Container implements Focusable {
	readonly capturesViewportInput = true;
	private readonly models: ModelSelectorComponent;
	private page: ModelSelectorComponent | ThinkingSelectorComponent;
	private closed = false;

	constructor(ui: TUI, session: AgentSession, selection: Selection, onCancel: () => void) {
		super();
		const settings = session.settingsManager;
		const provider = settings.getDefaultProvider();
		const id = settings.getDefaultModel();
		const cancel = () => {
			this.dispose();
			onCancel();
		};
		this.models = new ModelSelectorComponent(
			ui,
			selection.kind === "session" ? session.model : selection.model,
			session.modelRuntime,
			selection.kind === "session" ? session.scopedModels : [],
			(model) => this.chooseEffort(session, selection, model, "select"),
			cancel,
			selection.kind === "session" ? selection.initialSearchInput : undefined,
			selection.kind === "session" ? (model) => this.chooseEffort(session, selection, model, "default") : undefined,
			selection.kind === "session" && provider && id ? { provider, id } : undefined,
			selection.kind === "session"
				? { kind: "session" }
				: {
						kind: "tier",
						title: `Select model for tier: ${selection.name}`,
						onUnset: () => {
							this.dispose();
							selection.onSelect();
						},
					},
		);
		this.page = this.models;
		this.addChild(this.page);
	}

	private chooseEffort(
		session: AgentSession,
		selection: Selection,
		model: Model<Api>,
		action: "select" | "default",
	): void {
		const levels = getSupportedThinkingLevels(model);
		const back = () => this.showPage(this.models);
		const select = (level: ThinkingLevel | "inherit", persist = action === "default") => {
			if (this.closed) return;
			const effort = level === "inherit" ? undefined : level;
			const current = this.models.resolveSelection(model, effort);
			if (!current) return back();
			this.dispose();
			if (selection.kind === "tier") selection.onSelect(current, effort);
			else if (level !== "inherit") selection.onSelect(current, level, persist);
		};
		if (levels.length <= 1) {
			select(levels[0] ?? "off");
			return;
		}

		const title = `Thinking Level for ${model.id} [${model.provider}]`;
		if (selection.kind === "tier") {
			const current = modelsAreEqual(selection.model, model) ? (selection.effort ?? "inherit") : undefined;
			this.showPage(
				new ThinkingSelectorComponent(current, levels, select, back, undefined, undefined, {
					title: `${title} · ${selection.name}`,
					preselect: current ?? "inherit",
					confirmLabel: "save tier",
					onInherit: () => select("inherit"),
				}),
			);
			return;
		}

		const settings = session.settingsManager;
		const startingLevel =
			settings.getModelThinkingLevel(model.provider, model.id) ??
			settings.getDefaultThinkingLevel() ??
			DEFAULT_THINKING_LEVEL;
		this.showPage(
			new ThinkingSelectorComponent(
				modelsAreEqual(session.model, model) ? session.thinkingLevel : undefined,
				levels,
				select,
				back,
				(level) => select(level, true),
				clampThinkingLevel(model, startingLevel),
				{
					title,
					preselect: session.getThinkingLevelForModel(model),
					confirmLabel: action === "default" ? "set as default" : "select",
				},
			),
		);
	}

	private showPage(page: ModelSelectorComponent | ThinkingSelectorComponent): void {
		const focused = this.focused;
		this.page.focused = false;
		this.page = page;
		this.children[0] = page;
		this.focused = focused;
	}

	get focused(): boolean {
		return this.page.focused;
	}

	set focused(value: boolean) {
		this.page.focused = value;
	}

	handleInput(data: string): void {
		if (!this.closed) this.page.handleInput(data);
	}

	dispose(): void {
		this.closed = true;
		this.models.dispose();
	}
}
