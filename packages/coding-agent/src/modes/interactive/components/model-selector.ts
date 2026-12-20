import { type Api, type Model, modelsAreEqual } from "@earendil-works/pi-ai";
import {
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	getSelectPageIndex,
	Input,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import type { ModelRuntime } from "../../../core/model-runtime.ts";
import { refreshModelCatalogs } from "../model-catalog-refresh.ts";
import { getDistinctModelName, getModelSearchPenalty, getModelSelectorSearchText } from "../model-search.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyDisplayText, keyHint } from "./keybinding-hints.ts";

interface ModelItem {
	kind: "model";
	provider: string;
	id: string;
	model: Model<Api>;
}

/** An alternative to selecting a model, shown above the unfiltered catalog. */
export interface ModelSelectorAction {
	label: string;
	description: string;
	current: boolean;
	onSelect(): void;
}

type Row = ModelItem | { kind: "action"; action: ModelSelectorAction };

interface ScopedModelItem {
	model: Model<any>;
	thinkingLevel?: string;
}

interface DefaultModelReference {
	provider: string;
	id: string;
}

type ModelScope = "all" | "scoped";
type SelectionMode = "standalone" | "step";

const MAX_VISIBLE = 10;

/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends Container implements Focusable {
	readonly capturesViewportInput: boolean = true;
	private searchInput: Input;

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}
	private listContainer: Container;
	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private activeModels: ModelItem[] = [];
	private readonly actions: Row[];
	private rows: Row[] = [];
	private selectedIndex: number = 0;
	private currentModel?: Model<any>;
	private modelRuntime: ModelRuntime;
	private onSelectCallback: (model: Model<any>) => void;
	private onSelectAsDefaultCallback?: (model: Model<any>) => void;
	private onCancelCallback: () => void;
	private errorMessage?: string;
	private refreshStatusMessage = "Refreshing model catalogs…";
	private refreshStatusSuccess = false;
	private tui: TUI;
	private readonly scopedModels: ReadonlyArray<ScopedModelItem>;
	private readonly mode: SelectionMode;
	private defaultModel?: DefaultModelReference;
	private scope: ModelScope = "all";
	private scopeText?: Text;
	private scopeHintText?: Text;
	private readonly refreshAbortController = new AbortController();
	private refreshTimeout?: ReturnType<typeof setTimeout>;
	private closed = false;

	constructor(
		tui: TUI,
		currentModel: Model<any> | undefined,
		modelRuntime: ModelRuntime,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: (model: Model<any>) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		onSelectAsDefault?: (model: Model<any>) => void,
		defaultModel?: DefaultModelReference,
		mode: SelectionMode = "standalone",
		actions: readonly ModelSelectorAction[] = [],
	) {
		super();
		this.mode = mode;
		this.actions = actions.map((action) => ({ kind: "action", action }));

		this.tui = tui;
		this.currentModel = currentModel;
		this.modelRuntime = modelRuntime;
		this.scopedModels = scopedModels;
		this.defaultModel = defaultModel;
		this.scope = scopedModels.length > 0 ? "scoped" : "all";
		this.onSelectCallback = onSelect;
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		this.onCancelCallback = onCancel;

		// Add top border
		this.addChild(new DynamicBorder());
		this.addChild(new Spacer(1));

		// Add hint about model filtering
		if (scopedModels.length > 0) {
			this.scopeText = new Text(this.getScopeText(), 0, 0);
			this.addChild(this.scopeText);
			this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
			this.addChild(this.scopeHintText);
		} else {
			const hintText = "Only showing models from configured providers. Use /login to add providers.";
			this.addChild(new Text(theme.fg("warning", hintText), 0, 0));
		}
		this.addChild(new Spacer(1));

		// Create search input
		this.searchInput = new Input();
		if (initialSearchInput) {
			this.searchInput.setValue(initialSearchInput);
		}
		this.searchInput.onSubmit = () => this.handleSelect();
		this.addChild(this.searchInput);

		this.addChild(new Spacer(1));

		// Create list container
		this.listContainer = new Container();
		this.addChild(this.listContainer);

		this.addChild(new Spacer(1));

		if (this.onSelectAsDefaultCallback || mode === "step") {
			const hints = [`${keyDisplayText("tui.select.confirm")} to ${mode === "step" ? "continue" : "select"}`];
			if (this.onSelectAsDefaultCallback) hints.push(`${keyDisplayText("app.models.save")} to set as default`);
			hints.push(`${keyDisplayText("tui.select.cancel")} to cancel`);
			this.addChild(new Text(theme.fg("dim", `  ${hints.join(" · ")}`), 0, 0));
		}

		// Add bottom border
		this.addChild(new DynamicBorder());

		// Render the current snapshot immediately, then refresh in the background.
		this.loadModelsFromSnapshot();
		if (initialSearchInput) this.filterModels(initialSearchInput);
		else this.updateList();
		this.tui.requestRender();
		void this.refreshModels();
	}

	private loadModelsFromSnapshot(): void {
		const models = this.modelRuntime.getAvailableSnapshot().map(
			(model): ModelItem => ({
				kind: "model",
				provider: model.provider,
				id: model.id,
				model,
			}),
		);
		this.allModels = this.sortModels(models);
		// The scope defines order, not availability. A refresh can remove a scoped model.
		if (this.scopedModels.length) {
			const available = new Map(models.map((item) => [`${item.provider}\0${item.id}`, item]));
			this.scopedModelItems = this.scopedModels.flatMap(
				({ model }) => available.get(`${model.provider}\0${model.id}`) ?? [],
			);
		}
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		this.rows = this.unfilteredRows();
		const currentIndex = this.rows.findIndex((item) => this.isCurrent(item));
		this.selectedIndex =
			currentIndex >= 0 ? currentIndex : Math.min(this.selectedIndex, Math.max(0, this.rows.length - 1));
	}

	private async refreshModels(): Promise<void> {
		const timeoutMs = 15_000;
		let timedOut = false;
		this.refreshTimeout = setTimeout(() => {
			timedOut = true;
			this.refreshAbortController.abort();
		}, timeoutMs);
		try {
			const result = await refreshModelCatalogs(this.modelRuntime, this.refreshAbortController.signal);
			if (this.closed) return;
			this.refreshStatusMessage = "";
			if (result.aborted && timedOut) {
				this.errorMessage = "Model refresh timed out; showing cached models.";
			} else if (result.errors.size === 1) {
				this.errorMessage = `Could not refresh ${result.errors.keys().next().value}; showing cached models.`;
			} else if (result.errors.size > 1) {
				this.errorMessage = `Could not refresh ${result.errors.size} model catalogs (${[...result.errors.keys()].join(", ")}); showing cached models.`;
			} else {
				this.errorMessage = this.modelRuntime.getError();
				if (!this.errorMessage) {
					this.refreshStatusMessage = "Model catalogs refreshed.";
					this.refreshStatusSuccess = true;
				}
			}
			const selected = this.rows[this.selectedIndex];
			this.loadModelsFromSnapshot();
			// The user may have moved while the refresh was in flight, and the refresh can shift rows.
			this.filterModels(this.searchInput.getValue(), selected);
			this.tui.requestRender();
		} catch (error) {
			if (this.closed) return;
			this.refreshStatusMessage = "";
			this.errorMessage = timedOut
				? "Model refresh timed out; showing cached models."
				: `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`;
			this.updateList();
			this.tui.requestRender();
		} finally {
			if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		}
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		this.refreshAbortController.abort();
	}

	private sortModels(models: ModelItem[]): ModelItem[] {
		const sorted = [...models];
		// Sort: current model first, default model second, then by provider.
		sorted.sort((a, b) => {
			const aIsCurrent = modelsAreEqual(this.currentModel, a.model);
			const bIsCurrent = modelsAreEqual(this.currentModel, b.model);
			if (aIsCurrent && !bIsCurrent) return -1;
			if (!aIsCurrent && bIsCurrent) return 1;
			const aIsDefault = this.isDefaultModel(a.model);
			const bIsDefault = this.isDefaultModel(b.model);
			if (aIsDefault && !bIsDefault) return -1;
			if (!aIsDefault && bIsDefault) return 1;
			return a.provider.localeCompare(b.provider);
		});
		return sorted;
	}

	private getScopeText(): string {
		const allText = this.scope === "all" ? theme.fg("accent", "all") : theme.fg("muted", "all");
		const scopedText = this.scope === "scoped" ? theme.fg("accent", "scoped") : theme.fg("muted", "scoped");
		return `${theme.fg("muted", "Scope: ")}${allText}${theme.fg("muted", " | ")}${scopedText}`;
	}

	private getScopeHintText(): string {
		return keyHint("tui.input.tab", "scope") + theme.fg("muted", " (all/scoped)");
	}

	private isDefaultModel(model: Model<any>): boolean {
		return this.defaultModel?.provider === model.provider && this.defaultModel.id === model.id;
	}

	private isDefaultSearch(query: string): boolean {
		const normalized = query.trim().toLowerCase();
		return normalized.length > 0 && "default".startsWith(normalized);
	}

	private unfilteredRows(): Row[] {
		return this.actions.length ? [...this.actions, ...this.activeModels] : this.activeModels;
	}

	private isCurrent(item: Row): boolean {
		return item.kind === "action" ? item.action.current : modelsAreEqual(this.currentModel, item.model);
	}

	private setScope(scope: ModelScope): void {
		if (this.scope === scope) return;
		this.scope = scope;
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		const currentIndex = this.unfilteredRows().findIndex((item) => this.isCurrent(item));
		this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
		this.filterModels(this.searchInput.getValue());
		if (this.scopeText) {
			this.scopeText.setText(this.getScopeText());
		}
	}

	private filterModels(query: string, preferred?: Row): void {
		if (query) {
			const filtered = fuzzyFilter(
				this.activeModels,
				query,
				(item) => {
					const defaultText = this.isDefaultModel(item.model) ? " default" : "";
					return `${getModelSelectorSearchText(item.model)}${defaultText}`;
				},
				(item) => getModelSearchPenalty(item.model),
			);
			if (this.isDefaultSearch(query)) {
				const defaultItems = this.activeModels.filter((item) => this.isDefaultModel(item.model));
				const defaultKeys = new Set(defaultItems.map((item) => `${item.provider}\0${item.id}`));
				this.rows = [
					...defaultItems,
					...filtered.filter((item) => !defaultKeys.has(`${item.provider}\0${item.id}`)),
				];
			} else {
				this.rows = filtered;
			}
		} else {
			this.rows = this.unfilteredRows();
		}
		// Keep the preferred model selected if it is still listed. Otherwise, when filtering
		// by a query, move the selector to the top row so the best match is highlighted.
		// When the query is cleared, keep the current position clamped to the (restored) list length.
		const preferredIndex = preferred
			? this.rows.findIndex(
					(item) =>
						item === preferred ||
						(item.kind === "model" && preferred.kind === "model" && modelsAreEqual(preferred.model, item.model)),
				)
			: -1;
		if (preferredIndex >= 0) this.selectedIndex = preferredIndex;
		else this.selectedIndex = query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.rows.length - 1));
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();

		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.rows.length - MAX_VISIBLE),
		);
		const endIndex = Math.min(startIndex + MAX_VISIBLE, this.rows.length);

		// Show visible slice of filtered models
		for (let i = startIndex; i < endIndex; i++) {
			const item = this.rows[i];
			if (!item) continue;

			const isSelected = i === this.selectedIndex;
			const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
			const currentMarker = this.isCurrent(item) ? theme.fg("accent", "✓ ") : "  ";
			if (item.kind === "action") {
				const label = isSelected ? theme.fg("accent", item.action.label) : item.action.label;
				this.listContainer.addChild(new Text(`${cursor}${currentMarker}${label}`, 0, 0));
				continue;
			}
			const defaultBadge = this.isDefaultModel(item.model) ? theme.fg("muted", " · default") : "";
			const modelText = isSelected ? theme.fg("accent", item.id) : item.id;
			const name = getDistinctModelName({ id: item.id, name: item.model.name });
			const nameText = name ? theme.fg("muted", ` (${name})`) : "";
			const labelText = item.model.label ? theme.fg("muted", ` · ${item.model.label}`) : "";
			const providerBadge = theme.fg("muted", `[${item.provider}]`);
			const line = `${cursor}${currentMarker}${modelText}${nameText}${labelText} ${providerBadge}${defaultBadge}`;

			this.listContainer.addChild(new Text(line, 0, 0));
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.rows.length) {
			const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.rows.length})`);
			this.listContainer.addChild(new Text(scrollInfo, 0, 0));
		}

		// Show error message or "no results" if empty
		if (this.errorMessage) {
			// Show error in red
			const errorLines = this.errorMessage.split("\n");
			for (const line of errorLines) {
				this.listContainer.addChild(new Text(theme.fg("error", line), 0, 0));
			}
		} else if (this.rows.length === 0) {
			this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
		} else {
			const selected = this.rows[this.selectedIndex];
			const description =
				selected.kind === "action" ? selected.action.description : `Model Name: ${selected.model.name}`;
			this.listContainer.addChild(new Spacer(1));
			this.listContainer.addChild(new Text(theme.fg("muted", `  ${description}`), 0, 0));
		}
		if (this.refreshStatusMessage) {
			this.listContainer.addChild(new Spacer(1));
			this.listContainer.addChild(
				new Text(theme.fg(this.refreshStatusSuccess ? "success" : "muted", `  ${this.refreshStatusMessage}`), 0, 0),
			);
		}
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		const pageIndex = getSelectPageIndex(kb, keyData, this.selectedIndex, this.rows.length, MAX_VISIBLE);
		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.scopedModels.length > 0) {
				const nextScope: ModelScope = this.scope === "all" ? "scoped" : "all";
				this.setScope(nextScope);
				if (this.scopeHintText) {
					this.scopeHintText.setText(this.getScopeHintText());
				}
			}
			return;
		}
		// Up arrow - wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			if (this.rows.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.rows.length - 1 : this.selectedIndex - 1;
			this.updateList();
		}
		// Down arrow - wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			if (this.rows.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.rows.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList();
		}
		// Page up/down
		else if (pageIndex !== undefined) {
			if (this.rows.length === 0) return;
			this.selectedIndex = pageIndex;
			this.updateList();
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			this.handleSelect();
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			this.dispose();
			this.onCancelCallback();
		}
		// Select and save as default
		else if (kb.matches(keyData, "app.models.save") && this.onSelectAsDefaultCallback) {
			this.handleSelect(this.onSelectAsDefaultCallback);
		}
		// Pass everything else to search input. Cursor keys leave the query as it is and must not move the selection.
		else {
			const previousQuery = this.searchInput.getValue();
			this.searchInput.handleInput(keyData);
			const query = this.searchInput.getValue();
			if (query !== previousQuery) this.filterModels(query);
		}
	}

	private handleSelect(save?: (model: Model<Api>) => void): void {
		const item = this.rows[this.selectedIndex];
		if (!item) return;
		if (item.kind === "action") {
			if (!save) {
				this.dispose();
				item.action.onSelect();
			}
			return;
		}
		// A later step can return to this list while its catalog refresh is still running.
		if (this.mode === "standalone") this.dispose();
		(save ?? this.onSelectCallback)(item.model);
	}

	/** Reopen the same search if a later step cannot use the original selection. */
	showCatalogChange(): void {
		const selected = this.rows[this.selectedIndex];
		this.loadModelsFromSnapshot();
		this.refreshStatusMessage = "";
		this.errorMessage = "Model catalog changed. Please select again.";
		this.filterModels(this.searchInput.getValue(), selected);
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
