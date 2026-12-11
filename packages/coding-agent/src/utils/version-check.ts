import { compare, valid } from "semver";
import { fetchWithRetry } from "./management-http.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";

const LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
const DEFAULT_EPI_GITHUB_REPO = "Epresin/pi";
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

export function isEpiVersion(version: string): boolean {
	return version.includes("-epr.");
}

export function getEpiGithubRepo(): string {
	return process.env.PI_EPI_REPO?.trim() || DEFAULT_EPI_GITHUB_REPO;
}

export interface LatestPiRelease {
	version: string;
	packageName?: string;
	note?: string;
	releaseUrl?: string;
	archiveUrl?: string;
	sha256Url?: string;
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

async function getLatestEpiRelease(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestPiRelease | undefined> {
	const repo = getEpiGithubRepo();
	const url = `https://api.github.com/repos/${repo}/releases/latest`;
	const headers: Record<string, string> = {
		"User-Agent": getPiUserAgent(currentVersion),
		accept: "application/vnd.github+json",
	};
	const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}

	const response = await fetchWithRetry(
		url,
		{ headers },
		{
			maxRetries: options.retry ? 2 : 0,
			timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		},
	);
	if (!response.ok) return undefined;

	const data = (await response.json()) as {
		tag_name?: unknown;
		html_url?: unknown;
		assets?: Array<{ name?: unknown; browser_download_url?: unknown }>;
	};
	if (typeof data.tag_name !== "string" || !data.tag_name.trim()) {
		return undefined;
	}
	const version = data.tag_name.trim().replace(/^v/, "");
	const releaseUrl = typeof data.html_url === "string" && data.html_url.trim() ? data.html_url.trim() : undefined;
	const archiveName = `epi-v${version}.tar.gz`;
	let archiveUrl: string | undefined;
	let sha256Url: string | undefined;
	if (Array.isArray(data.assets)) {
		for (const asset of data.assets) {
			if (typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") continue;
			if (asset.name === archiveName) archiveUrl = asset.browser_download_url;
			if (asset.name === "SHA256SUMS.txt") sha256Url = asset.browser_download_url;
		}
	}
	return {
		version,
		...(releaseUrl ? { releaseUrl } : {}),
		...(archiveUrl ? { archiveUrl } : {}),
		...(sha256Url ? { sha256Url } : {}),
	};
}

export async function getLatestPiRelease(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestPiRelease | undefined> {
	if (process.env.PI_OFFLINE) return undefined;
	if (isEpiVersion(currentVersion)) {
		return getLatestEpiRelease(currentVersion, options);
	}

	const response = await fetchWithRetry(
		LATEST_VERSION_URL,
		{
			headers: {
				"User-Agent": getPiUserAgent(currentVersion),
				accept: "application/json",
			},
		},
		{
			maxRetries: options.retry ? 2 : 0,
			timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		},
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
