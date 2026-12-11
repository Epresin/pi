/**
 * Self-updater for `epi` builds (`*-epr.*`) backed by GitHub Releases.
 *
 * Downloads `epi-v<version>.tar.gz` + `SHA256SUMS.txt`, verifies the SHA-256 digest,
 * extracts into `~/.pi/agent/epi/releases/<version>`, runs a `--version` smoke test,
 * atomically switches `~/.pi/agent/epi/current`, and updates `~/.local/bin/pi` on POSIX.
 */

import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_NAME, getAgentDir, VERSION } from "../config.ts";
import { spawnProcess, spawnProcessSync, waitForChildProcess } from "./child-process.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";
import { getEpiGithubRepo } from "./version-check.ts";

export interface EpiSelfUpdatePlan {
	version: string;
	archiveUrl?: string;
	sha256Url?: string;
}

function getGithubHeaders(): Record<string, string> {
	const headers: Record<string, string> = {
		"User-Agent": getPiUserAgent(VERSION),
	};
	const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}
	return headers;
}

async function downloadBuffer(url: string, label: string): Promise<Buffer> {
	const response = await fetch(url, { headers: getGithubHeaders(), redirect: "follow" });
	if (!response.ok) {
		throw new Error(`Could not download ${label} from ${url}: HTTP ${response.status}`);
	}
	return Buffer.from(await response.arrayBuffer());
}

function parseExpectedSha256(sumsText: string, archiveName: string): string | undefined {
	for (const rawLine of sumsText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
		if (!match) continue;
		const [, hash, file] = match;
		if (file === archiveName || file?.endsWith(`/${archiveName}`)) {
			return hash!.toLowerCase();
		}
	}
	return undefined;
}

function verifyExtractedRelease(releaseDir: string, expectedVersion: string): void {
	const cliPath = join(releaseDir, "dist", "bundle", "cli.js");
	if (!existsSync(cliPath)) {
		throw new Error(`Extracted release is missing ${cliPath}`);
	}
	const result = spawnProcessSync(process.execPath, [cliPath, "--version"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error || result.status !== 0) {
		const reason = result.error?.message || result.stderr.trim() || `exit code ${result.status ?? "unknown"}`;
		throw new Error(`Could not verify ${APP_NAME} ${expectedVersion}: ${reason}`);
	}
	const reported = result.stdout.trim();
	if (reported !== expectedVersion) {
		throw new Error(`Smoke test returned version ${reported}; expected ${expectedVersion}`);
	}
}

function atomicSymlink(target: string, linkPath: string): void {
	const tmpLink = `${linkPath}.tmp.${process.pid}-${Date.now()}`;
	try {
		symlinkSync(target, tmpLink);
		renameSync(tmpLink, linkPath);
	} finally {
		rmSync(tmpLink, { force: true });
	}
}

function pruneOldReleases(releasesRoot: string, activeVersion: string): void {
	let entries: string[];
	try {
		entries = readdirSync(releasesRoot);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry === activeVersion || entry === VERSION) continue;
		try {
			rmSync(join(releasesRoot, entry), { force: true, recursive: true });
		} catch {
			// Ignore files still in use by another running session.
		}
	}
}

export async function runEpiSelfUpdate(plan: EpiSelfUpdatePlan): Promise<{ cliPath: string; symlinkUpdated: boolean }> {
	const repo = getEpiGithubRepo();
	const archiveName = `epi-v${plan.version}.tar.gz`;
	const baseDownload = `https://github.com/${repo}/releases/download/v${encodeURIComponent(plan.version)}`;
	const archiveUrl = plan.archiveUrl ?? `${baseDownload}/${archiveName}`;
	const sha256Url = plan.sha256Url ?? `${baseDownload}/SHA256SUMS.txt`;

	const epiRoot = join(getAgentDir(), "epi");
	const releasesRoot = join(epiRoot, "releases");
	const stagingRoot = join(epiRoot, "staging");
	mkdirSync(releasesRoot, { recursive: true });
	mkdirSync(stagingRoot, { recursive: true });

	const releaseDir = join(releasesRoot, plan.version);
	let stageDir: string | undefined;

	try {
		if (!existsSync(releaseDir)) {
			stageDir = mkdtempSync(join(stagingRoot, "update-"));
			const [archiveBuf, sumsBuf] = await Promise.all([
				downloadBuffer(archiveUrl, archiveName),
				downloadBuffer(sha256Url, "SHA256SUMS.txt"),
			]);

			const expectedHash = parseExpectedSha256(sumsBuf.toString("utf8"), archiveName);
			if (!expectedHash) {
				throw new Error(`SHA256SUMS.txt does not contain an entry for ${archiveName}`);
			}
			const actualHash = createHash("sha256").update(archiveBuf).digest("hex");
			if (actualHash !== expectedHash) {
				throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}`);
			}

			const archivePath = join(stageDir, archiveName);
			writeFileSync(archivePath, archiveBuf);

			const extractDir = join(stageDir, "extracted");
			mkdirSync(extractDir, { recursive: true });
			const tarCode = await waitForChildProcess(
				spawnProcess("tar", ["-xzf", archivePath, "-C", extractDir], { stdio: "inherit" }),
			);
			if (tarCode !== 0) {
				throw new Error(`tar extraction failed with exit code ${tarCode ?? "unknown"}`);
			}

			const unpackedDir = join(extractDir, `epi-v${plan.version}`);
			if (!existsSync(unpackedDir)) {
				throw new Error(`Archive ${archiveName} did not contain expected directory epi-v${plan.version}`);
			}

			const cliPath = join(unpackedDir, "dist", "bundle", "cli.js");
			if (process.platform !== "win32") {
				chmodSync(cliPath, 0o755);
			}
			verifyExtractedRelease(unpackedDir, plan.version);
			renameSync(unpackedDir, releaseDir);
		} else {
			verifyExtractedRelease(releaseDir, plan.version);
		}

		const currentLink = join(epiRoot, "current");
		const cliPath = join(currentLink, "dist", "bundle", "cli.js");
		let symlinkUpdated = false;

		if (process.platform !== "win32") {
			atomicSymlink(releaseDir, currentLink);
			const localBinDir = join(homedir(), ".local", "bin");
			const localBinPi = join(localBinDir, APP_NAME);
			try {
				mkdirSync(localBinDir, { recursive: true });
				atomicSymlink(cliPath, localBinPi);
				symlinkUpdated = true;
			} catch {
				// Leave symlinkUpdated = false so caller can report the installed cliPath.
			}
		}

		pruneOldReleases(releasesRoot, plan.version);
		return { cliPath: process.platform === "win32" ? join(releaseDir, "dist", "bundle", "cli.js") : cliPath, symlinkUpdated };
	} finally {
		if (stageDir) {
			rmSync(stageDir, { force: true, recursive: true });
		}
	}
}
