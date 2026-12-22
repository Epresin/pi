// Use the signed-in account's context limits, not a guessed limit based on the model name.
import { hash } from "node:crypto";
import { getIdentityHeaders, type Model, type OAuthAuth } from "@earendil-works/pi-ai";
import { setCodexAuthHeaders } from "@earendil-works/pi-ai/utils/openai-codex";
import type { ExtensionFactory, InlineExtension } from "../../core/extensions/types.ts";

const codex = {
	baseUrl: "https://chatgpt.com/backend-api",
	// Request the Codex catalog schema we support. The client still identifies itself as Pi.
	url: "https://chatgpt.com/backend-api/codex/models?client_version=0.177.4",
};
const openai = { baseUrl: "https://api.openai.com/v1", url: "https://api.openai.com/v1/models" };
const refreshMs = 5 * 60_000;
const retryMs = 30_000;

interface Catalog {
	credential: string;
	refreshAt: number;
	windows: ReadonlyMap<string, number>;
}

function endpoint(model: Readonly<Model<string>>) {
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses") return codex;
	if (model.provider === "openai" && model.api === "openai-responses") return openai;
	return undefined;
}

/** Opt in to the largest advertised context window for OpenAI subscription models. */
export function createOpenAIContextExtension(): ExtensionFactory {
	// Delegated sessions share the provider. Keep only limits and a token fingerprint in memory.
	const catalogs = new WeakMap<OAuthAuth, Catalog>();
	return (pi) => {
		pi.on("model_context_window", async (event, { modelRegistry }) => {
			const { model } = event;
			const target = endpoint(model);
			if (!target || process.env.PI_OFFLINE !== undefined || !modelRegistry.isUsingOAuth(model)) return;
			const provider = modelRegistry.getProvider(model.provider);
			const oauth = provider?.auth.oauth;
			if (
				!oauth?.isSubscription ||
				provider?.baseUrl !== target.baseUrl ||
				model.baseUrl !== target.baseUrl ||
				modelRegistry.getRegisteredNativeProvider(model.provider) ||
				modelRegistry.getRegisteredProviderConfig(model.provider)
			)
				return;

			const signal = AbortSignal.any([event.signal, AbortSignal.timeout(5_000)]);
			try {
				const auth = await modelRegistry.getProviderAuth(model.provider, { signal });
				if (auth?.source !== "OAuth" || !auth.auth.apiKey) return;
				const token = auth.auth.apiKey;
				const credential = hash("sha256", token);
				let catalog = catalogs.get(oauth);
				if (catalog?.credential !== credential) catalog = undefined;
				if (!catalog || Date.now() >= catalog.refreshAt) {
					const headers = new Headers({ accept: "application/json", ...getIdentityHeaders(model) });
					if (target === codex) {
						headers.set("originator", "pi");
						setCodexAuthHeaders(headers, token);
					} else {
						headers.set("authorization", `Bearer ${token}`);
					}
					const windows = await fetchWindows(target.url, headers, signal).catch(() => undefined);
					if (event.signal.aborted) return;
					catalog = {
						credential,
						windows: windows ?? catalog?.windows ?? new Map(),
						refreshAt: Date.now() + (windows ? refreshMs : retryMs),
					};
					catalogs.set(oauth, catalog);
				}
				event.contextWindow = catalog.windows.get(model.id) ?? event.contextWindow;
			} catch {
				// Discovery is optional. Auth and header errors may contain credentials.
			}
		});
	};
}

async function fetchWindows(
	url: string,
	headers: Headers,
	signal: AbortSignal,
): Promise<Map<string, number> | undefined> {
	const response = await fetch(url, { method: "GET", headers, signal, redirect: "error" });
	if (!response.ok) {
		await response.body?.cancel();
		// Never keep using an account's previous limits after an access rejection.
		return response.status === 401 || response.status === 403 ? new Map() : undefined;
	}
	const data: unknown = await response.json();
	if (!data || typeof data !== "object" || !("models" in data) || !Array.isArray(data.models)) return undefined;
	const windows = new Map<string, number>();
	for (const entry of data.models as unknown[]) {
		if (!entry || typeof entry !== "object" || !("slug" in entry) || typeof entry.slug !== "string") continue;
		const limit =
			("max_context_window" in entry && windowSize(entry.max_context_window)) ||
			("context_window" in entry && windowSize(entry.context_window));
		if (limit) windows.set(entry.slug, limit);
	}
	return windows;
}

function windowSize(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export const openAIContextExtension: InlineExtension = {
	name: "openai-context",
	factory: createOpenAIContextExtension(),
	builtin: true,
};
