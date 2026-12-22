// Exercise the same update command and archive layout as an installed EPI release, with an isolated home.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../src/config.ts";
import { handlePackageCommand } from "../src/package-manager-cli.ts";
import { runEpiSelfUpdate } from "../src/utils/epi-self-update.ts";
import { allowNetwork } from "./test-network-env.ts";

vi.mock("../src/config.ts", async (importOriginal) => ({
	...(await importOriginal<object>()),
	VERSION: "1.9.0-epr.8",
}));

const next = "1.9.0-epr.9";
const archive = `epi-v${next}.tar.gz`;
const github = `https://github.com/Epresin/pi/releases/download/v${next}`;
const exitCode = process.exitCode;
let home: string;
let root: string;
let previous: string;

function mockRelease(reportedVersion: string, corrupt = false) {
	const bin = join(home, `epi-v${next}`, "dist/bundle");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "cli.js"), `console.log(process.env.PI_PACKAGE_DIR || "${reportedVersion}")`);
	const bytes = execFileSync("tar", ["-czf", "-", "-C", home, `epi-v${next}`]);
	const hash = createHash("sha256").update(bytes).digest("hex");
	const fetchMock = vi.fn(async (url: string) => {
		if (url === "https://api.github.com/repos/Epresin/pi/releases/latest")
			return Response.json({
				tag_name: `v${next}`,
				assets: [
					{ name: archive, browser_download_url: "https://example.invalid/download" },
					{ name: "SHA256SUMS.txt" },
				],
			});
		if (url === `${github}/${archive}`) return new Response(corrupt ? "corrupt" : new Uint8Array(bytes));
		if (url === `${github}/SHA256SUMS.txt`) return new Response(`${hash}  ${archive}\n`);
		throw new Error(`Unexpected request: ${url}`);
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const platforms = process.platform === "win32" ? ["win32"] : [process.platform, "win32"];

describe.each(platforms)("EPI GitHub updates (%s)", (platform) => {
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "epi update-"));
		const agent = join(home, ".pi/agent");
		root = join(agent, "epi");
		previous = join(root, "releases", VERSION);
		mkdirSync(previous, { recursive: true });
		if (platform === "win32") {
			writeFileSync(join(root, "current-version"), `${VERSION}\n`);
			if (process.platform !== "win32") {
				// Exercise the Windows activation path with the host's tar and Node on Linux and macOS.
				vi.stubEnv("SystemRoot", undefined);
				Object.defineProperty(process, "platform", { configurable: true, value: platform });
			}
		} else {
			symlinkSync(previous, join(root, "current"));
		}
		allowNetwork();
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv(ENV_AGENT_DIR, agent);
		vi.stubEnv("PI_EPI_REPO", undefined);
		vi.stubEnv("PI_SELF_UPDATE_COMMAND", undefined);
		vi.stubEnv("GITHUB_TOKEN", "test-token");
		vi.stubEnv("PI_PACKAGE_DIR", previous);
		vi.spyOn(console, "log").mockImplementation(() => {});
		process.exitCode = undefined;
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", platformDescriptor);
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		process.exitCode = exitCode;
		rmSync(home, { recursive: true, force: true });
	});

	it("checks, installs and switches pi, keeping the running version and unrelated directories", async () => {
		const calls = mockRelease(next);
		const versions = join(root, "releases");
		mkdirSync(join(versions, "1.9.0-epr.7"));
		mkdirSync(join(versions, "other"));
		expect(await handlePackageCommand(["update"])).toBe(true);
		expect(process.exitCode).toBeUndefined();
		if (platform === "win32") {
			expect(readFileSync(join(root, "current-version"), "utf8")).toBe(`${next}\n`);
			expect(existsSync(join(root, "current"))).toBe(false);
		} else {
			expect(realpathSync(join(home, ".local/bin/pi"))).toBe(join(versions, next, "dist/bundle/cli.js"));
			expect(realpathSync(join(root, "current"))).toBe(join(versions, next));
		}
		expect(readdirSync(versions).sort()).toEqual([VERSION, next, "other"]);
		await runEpiSelfUpdate(next);
		expect(calls).toHaveBeenCalledTimes(3);
		expect(readdirSync(join(root, "staging"))).toEqual([]);
	});

	it.runIf(platform === "win32")(
		"switches the installed launcher even when using a different agent profile",
		async () => {
			const other = join(home, "other profile");
			vi.stubEnv(ENV_AGENT_DIR, other);
			mockRelease(next);
			const result = await runEpiSelfUpdate(next);
			expect(result.cliPath).toBe(join(root, "releases", next, "dist/bundle/cli.js"));
			expect(readFileSync(join(root, "current-version"), "utf8")).toBe(`${next}\n`);
			expect(existsSync(join(other, "epi"))).toBe(false);
		},
	);

	it.each(["checksum", "version"])("keeps the active installation on %s failure", async (kind) => {
		mockRelease(kind === "version" ? VERSION : next, kind === "checksum");
		await expect(runEpiSelfUpdate(next)).rejects.toThrow(kind === "checksum" ? /SHA-256 mismatch/ : /Smoke test/);
		if (platform === "win32") expect(readFileSync(join(root, "current-version"), "utf8")).toBe(`${VERSION}\n`);
		else expect(realpathSync(join(root, "current"))).toBe(previous);
		expect(existsSync(join(root, "releases", next))).toBe(false);
		expect(readdirSync(join(root, "staging"))).toEqual([]);
	});

	it("rejects invalid paths and concurrent updates before downloading", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await expect(runEpiSelfUpdate("../invalid")).rejects.toThrow("Invalid EPI");
		const unlock = await lockfile.lock(join(root, "update"), { realpath: false });
		try {
			await expect(runEpiSelfUpdate(next)).rejects.toMatchObject({ code: "ELOCKED" });
		} finally {
			await unlock();
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
