// Codex account routing shared by login, Responses and standalone search.

/** Read the account claim for routing only. The Codex service authenticates the bearer token. */
export function getCodexAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length === 3) {
			const payload: { "https://api.openai.com/auth"?: { chatgpt_account_id?: unknown } } | null = JSON.parse(
				atob(parts[1].replaceAll("-", "+").replaceAll("_", "/")),
			);
			const accountId = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
			if (typeof accountId === "string" && accountId.length > 0) return accountId;
		}
	} catch {
		// A JSON parse error can include part of the credential.
	}
	throw new Error("Failed to extract accountId from token");
}

/** Set both routing headers after applying any provider-specific defaults. */
export function setCodexAuthHeaders(headers: Headers, token: string, accountId = getCodexAccountId(token)): void {
	try {
		headers.set("Authorization", `Bearer ${token}`);
		headers.set("chatgpt-account-id", accountId);
	} catch {
		// Headers.set includes the rejected value in its error, even for Authorization.
		throw new Error("Invalid OpenAI Codex authorization headers");
	}
}
