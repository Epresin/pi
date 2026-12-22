// Managed installs and native Windows EPI switch versions without replacing the running launcher.
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../config.ts";

/** Publish a verified release with one rename, while holding the installation's update lock. */
export function activateManagedRelease(managedRoot: string, version: string): void {
	const currentPath = join(managedRoot, "current-version");
	const temporaryPath = join(managedRoot, `current-version.tmp.${process.pid}-${Date.now()}`);
	try {
		writeFileSync(temporaryPath, `${version}\n`);
		renameSync(temporaryPath, currentPath);
	} finally {
		rmSync(temporaryPath, { force: true });
	}
}

// Keep the active release and the one running this update, which other open
// sessions likely still use and may still have open files in.
export function pruneManagedReleases(
	managedRoot: string,
	activeVersion: string,
	isRelease: (name: string) => boolean,
): void {
	const releasesRoot = join(managedRoot, "releases");
	let entries: string[];
	try {
		entries = readdirSync(releasesRoot);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry === activeVersion || entry === VERSION || !isRelease(entry)) continue;
		try {
			rmSync(join(releasesRoot, entry), { force: true, recursive: true });
		} catch {
			// Files may be in use (e.g. loaded native modules on Windows); retry on the next update.
		}
	}
}
