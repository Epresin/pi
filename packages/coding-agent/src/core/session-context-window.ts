// A discovered window belongs to a session, never to the shared provider model or the transcript.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionRunner, ModelContextWindowEvent } from "./extensions/index.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { isVirtualModel } from "./virtual-models.ts";

type ChatModel = Model<Api>;

/** Resolve limits before sizing a request, retaining the original selection for logout and reload. */
export class SessionContextWindow {
	private readonly runtime: ModelRuntime;
	private readonly runner: ExtensionRunner;
	private readonly unsubscribe: () => void;
	private pending?: AbortController;
	private override?: { original: ChatModel; effective: ChatModel };

	constructor(runtime: ModelRuntime, runner: ExtensionRunner, selection: { model: ChatModel }) {
		this.runtime = runtime;
		this.runner = runner;
		this.selection = selection;
		this.unsubscribe = runtime.onCredentialChange((provider) => {
			if (selection.model.provider !== provider && this.override?.original.provider !== provider) return;
			this.reset();
			if (runtime.hasConfiguredAuth(provider)) void this.refresh();
		});
	}

	private readonly selection: { model: ChatModel };

	/** Use the same physical limit for a virtual model's request, footer and compaction checks. */
	physical(model: ChatModel): ChatModel {
		const override = this.override;
		if (
			override &&
			override.original.provider === model.provider &&
			override.original.id === model.id &&
			override.original.api === model.api &&
			override.original.baseUrl === model.baseUrl
		)
			return override.effective;
		return model;
	}

	async refresh(model = this.selection.model, signal?: AbortSignal): Promise<ChatModel> {
		this.pending?.abort();
		if (!model || isVirtualModel(model)) return model;
		const selected = this.selection.model;
		const original = this.override?.effective === model ? this.override.original : model;
		const controller = new AbortController();
		this.pending = controller;
		const configured = this.runtime.getConfiguredContextWindow(original.provider, original.id);
		const event: ModelContextWindowEvent = {
			type: "model_context_window",
			model: original,
			contextWindow: configured ?? original.contextWindow,
			signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
		};
		if (configured === undefined) await this.runner.emit(event);
		if (this.pending === controller) this.pending = undefined;
		if (event.signal.aborted || this.selection.model !== selected) return model;
		const { contextWindow } = event;
		const effective =
			contextWindow === original.contextWindow || !Number.isSafeInteger(contextWindow) || contextWindow <= 0
				? original
				: model.contextWindow === contextWindow
					? model
					: { ...original, contextWindow };
		this.override = effective === original ? undefined : { original, effective };
		if (selected === model) this.selection.model = effective;
		return effective;
	}

	abort(): void {
		this.pending?.abort();
	}

	private reset(): void {
		this.abort();
		if (this.override && this.selection.model === this.override.effective)
			this.selection.model = this.override.original;
		this.override = undefined;
	}

	dispose(): void {
		this.unsubscribe();
		this.reset();
	}
}
