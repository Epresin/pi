import { formatUserAgent } from "@earendil-works/pi-ai";
import { compare, valid } from "semver";
import { fetchWithRetry } from "./management-http.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";

const LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

export function isEpiVersion(version: string): boolean {
	return /^\d+\.\d+\.\d+-epr\.\d+$/.test(version) && valid(version) === version;
}

export function getEpiGithubRepo(): string {
	const repo = process.env.PI_EPI_REPO?.trim() || "Epresin/pi";
	if (!/^[\w-]+\/[\w-][\w.-]*$/.test(repo)) throw new Error("Expected PI_EPI_REPO to be owner/repo");
	return repo;
}

export function epiGithubHeaders(version: string): Record<string, string> {
	const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
	return {
		"User-Agent": formatUserAgent({ userAgent: "detailed", version, client: "" }),
		...(token && { Authorization: `Bearer ${token}` }),
	};
}

export interface LatestPiRelease {
	version: string;
	packageName?: string;
	note?: string;
	releaseUrl?: string;
}

/** Include useful errno details hidden behind Node's generic "fetch failed" error. */
export function formatVersionCheckError(error: unknown): string {
	const rootMessage = error instanceof Error && error.message ? error.message : String(error);
	const cause = error instanceof Error ? error.cause : undefined;
	const causes = cause instanceof AggregateError ? cause.errors : cause === undefined ? [] : [cause];
	const codes = causes
		.map((value) =>
			typeof value === "object" && value !== null && "code" in value && typeof value.code === "string"
				? value.code
				: undefined,
		)
		.filter((code): code is string => code !== undefined);

	if (codes.length > 0) return `${rootMessage} (${[...new Set(codes)].join(", ")})`;
	const causeMessage = causes.find(
		(value): value is Error => value instanceof Error && Boolean(value.message),
	)?.message;
	return causeMessage ? `${rootMessage} (cause: ${causeMessage})` : rootMessage;
}

export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const left = valid(leftVersion.trim());
	const right = valid(rightVersion.trim());
	if (!left || !right) {
		return undefined;
	}
	return compare(left, right);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	if (comparison !== undefined) {
		return comparison > 0;
	}
	return candidateVersion.trim() !== currentVersion.trim();
}

export async function getLatestPiRelease(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestPiRelease | undefined> {
	if (process.env.PI_OFFLINE) return undefined;

	const retry = {
		maxRetries: options.retry ? 2 : 0,
		timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
	};
	if (isEpiVersion(currentVersion)) {
		const repo = getEpiGithubRepo();
		const response = await fetchWithRetry(
			`https://api.github.com/repos/${repo}/releases/latest`,
			{ headers: { ...epiGithubHeaders(currentVersion), accept: "application/vnd.github+json" } },
			retry,
		);
		if (!response.ok) throw new Error(`GitHub release lookup failed: HTTP ${response.status}`);
		// Only advertise complete EPI releases. Never use server-supplied URLs with GitHub credentials.
		const data = (await response.json()) as { tag_name?: unknown; assets?: { name?: unknown }[] } | null;
		if (typeof data?.tag_name !== "string" || !data.tag_name.startsWith("v")) return undefined;
		const version = data.tag_name.slice(1);
		if (!isEpiVersion(version) || !Array.isArray(data.assets)) return undefined;
		const names = new Set(data.assets.map((asset) => asset?.name));
		if (!names.has(`epi-v${version}.tar.gz`) || !names.has("SHA256SUMS.txt")) return undefined;
		return { version, releaseUrl: `https://github.com/${repo}/releases/tag/v${version}` };
	}

	const response = await fetchWithRetry(
		LATEST_VERSION_URL,
		{
			headers: {
				"User-Agent": getPiUserAgent(currentVersion),
				accept: "application/json",
			},
		},
		retry,
	);
	if (!response.ok) return undefined;

	const data = (await response.json()) as {
		packageName?: unknown;
		version?: unknown;
		note?: unknown;
	};
	if (typeof data.version !== "string" || !data.version.trim()) {
		return undefined;
	}
	const packageName =
		typeof data.packageName === "string" && data.packageName.trim() ? data.packageName.trim() : undefined;
	const note = typeof data.note === "string" && data.note.trim() ? data.note.trim() : undefined;
	return {
		version: data.version.trim(),
		packageName,
		...(note ? { note } : {}),
	};
}

export async function getLatestPiVersion(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<string | undefined> {
	return (await getLatestPiRelease(currentVersion, options))?.version;
}

export async function checkForNewPiVersion(currentVersion: string): Promise<LatestPiRelease | undefined> {
	if (process.env.PI_SKIP_VERSION_CHECK) return undefined;

	try {
		const latestRelease = await getLatestPiRelease(currentVersion);
		if (latestRelease && isNewerPackageVersion(latestRelease.version, currentVersion)) {
			return latestRelease;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
