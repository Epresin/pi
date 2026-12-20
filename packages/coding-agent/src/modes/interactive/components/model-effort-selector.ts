// Keep one searchable model list alive until the user confirms both model and effort.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type Api,
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	modelsAreEqual,
} from "@earendil-works/pi-ai";
import { Container, type Focusable, type TUI } from "@earendil-works/pi-tui";
import type { ModelRuntime } from "../../../core/model-runtime.ts";
import { type ModelSelectorAction, ModelSelectorComponent } from "./model-selector.ts";
import { ThinkingSelectorComponent } from "./thinking-selector.ts";

export interface ModelEffortSelection {
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
}

export interface ModelEffortSelectorOptions {
	modelRuntime: ModelRuntime;
	currentModel?: Model<Api>;
	currentLevel?: ThinkingLevel;
	scopedModels?: readonly { model: Model<Api> }[];
	defaultModel?: Pick<Model<Api>, "provider" | "id">;
	initialSearchInput?: string;
	/** Optional first-page actions. These finish the picker without selecting a model or effort. */
	actions?: readonly ModelSelectorAction[];
	getInitialLevel(model: Model<Api>): ThinkingLevel;
	getDefaultLevel?(model: Model<Api>): ThinkingLevel;
	onSelect(selection: ModelEffortSelection): void;
	onSelectAsDefault?(selection: ModelEffortSelection): void;
	onCancel(): void;
}

export class ModelEffortSelector extends Container implements Focusable {
	readonly capturesViewportInput = true;
	private readonly models: ModelSelectorComponent;
	private page: ModelSelectorComponent | ThinkingSelectorComponent;
	private closed = false;

	constructor(ui: TUI, options: ModelEffortSelectorOptions) {
		super();
		const { onSelect, onSelectAsDefault } = options;
		this.models = new ModelSelectorComponent(
			ui,
			options.currentModel,
			options.modelRuntime,
			options.scopedModels ?? [],
			(model) => this.chooseEffort(model, options, onSelect, "select"),
			() => {
				this.dispose();
				options.onCancel();
			},
			options.initialSearchInput,
			onSelectAsDefault && ((model) => this.chooseEffort(model, options, onSelectAsDefault, "set as default")),
			options.defaultModel,
			"step",
			options.actions?.map((action) => ({
				...action,
				onSelect: () => {
					this.dispose();
					action.onSelect();
				},
			})),
		);
		this.page = this.models;
		this.addChild(this.page);
	}

	private chooseEffort(
		model: Model<Api>,
		options: ModelEffortSelectorOptions,
		confirm: ModelEffortSelectorOptions["onSelect"],
		confirmLabel: string,
	): void {
		const back = () => this.showPage(this.models);
		const select = (thinkingLevel: ThinkingLevel, submit = confirm) => {
			// The catalog can refresh while the second page is open, including in scoped mode.
			const current = options.modelRuntime.getAvailableSnapshot().find((item) => modelsAreEqual(item, model));
			if (!current || clampThinkingLevel(current, thinkingLevel) !== thinkingLevel) {
				this.models.showCatalogChange();
				return back();
			}
			this.dispose();
			submit({ model: current, thinkingLevel });
		};
		const levels = getSupportedThinkingLevels(model);
		if (levels.length <= 1) {
			select(levels[0] ?? "off");
			return;
		}

		const defaultLevel = options.getDefaultLevel?.(model);
		this.showPage(
			new ThinkingSelectorComponent(
				modelsAreEqual(model, options.currentModel) ? options.currentLevel : undefined,
				levels,
				select,
				back,
				options.onSelectAsDefault && ((level) => select(level, options.onSelectAsDefault)),
				defaultLevel === undefined ? undefined : clampThinkingLevel(model, defaultLevel),
				{
					title: `Thinking Level for ${model.id} [${model.provider}]`,
					preselect: options.getInitialLevel(model),
					confirmLabel,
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
