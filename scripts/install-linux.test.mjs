// Pipe the real installer into Bash with a disposable home, local archives and no access to APT or the network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, test } from "node:test";

const installer = readFileSync(new URL("../install.sh", import.meta.url));
const download = `
while [ "$1" != -O ] && [ "$1" != -o ]; do shift; done
case "$3" in
    https://api.github.com/repos/Epresin/pi/releases/latest) cp "$HOME/release.json" "$2" ;;
    "https://github.com/Epresin/pi/releases/download/$TEST_TAG/$2") cp "$HOME/$2" "$2" ;;
    *) echo "Unexpected URL: $3" >&2; exit 1 ;;
esac`;

function setup(t) {
	const home = mkdtempSync(join(tmpdir(), "epi linux installer "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const root = join(home, ".pi/agent/epi");
	const launcher = join(home, ".local/bin/pi");
	const tools = join(home, "tools");
	mkdirSync(tools);
	const commands = "awk bash chmod cp grep gzip ln mkdir mktemp mv readlink rm rmdir sha256sum tar".split(" ");
	for (const path of execFileSync("which", commands, { encoding: "utf8" }).trim().split("\n")) {
		symlinkSync(path, join(tools, basename(path)));
	}
	const mock = (name, body) => writeFileSync(join(tools, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
	mock("wget", download);
	mock("sudo", 'exec "$@"');
	mock("apt-cache", 'echo "  Candidate: $CANDIDATE"');
	mock("dpkg", '[ "$*" = "--compare-versions 22.22.1 ge 22.19.0" ]');
	mock(
		"apt-get",
		`
echo "$*" >> "$HOME/apt.log"
if [ "$1" = install ]; then
    ln -s "$TEST_NODE" "$PATH/node"
    ln -s /bin/true "$PATH/git"
fi`,
	);
	const env = { HOME: home, PATH: tools, SHELL: "/bin/bash", TEST_NODE: process.execPath, CANDIDATE: "22.22.1" };
	const install = (tag) =>
		spawnSync("bash", [], {
			cwd: home,
			env: { ...env, TEST_TAG: tag, PI_PACKAGE_DIR: home },
			input: installer,
			encoding: "utf8",
			timeout: 30000,
		});
	return { home, root, launcher, mock, env, install };
}

function release(home, version, reported = version) {
	const tag = `v${version}`;
	const name = `epi-${tag}.tar.gz`;
	const bundle = join(home, `epi-${tag}/dist/bundle`);
	mkdirSync(bundle, { recursive: true });
	writeFileSync(
		join(bundle, "cli.js"),
		`#!/usr/bin/env node\nconsole.log(process.env.PI_PACKAGE_DIR || "${reported}");\n`,
	);
	execFileSync("tar", ["-czf", name, `epi-${tag}`], { cwd: home });
	const hash = createHash("sha256").update(readFileSync(join(home, name))).digest("hex");
	writeFileSync(join(home, "SHA256SUMS.txt"), `${hash}  ${name}\n`);
	writeFileSync(
		join(home, "release.json"),
		JSON.stringify({
			tag_name: tag,
			draft: false,
			prerelease: false,
			assets: [{ name, digest: `sha256:${hash}` }, { name: "SHA256SUMS.txt" }],
		}),
	);
	return tag;
}

describe("install.sh", { skip: process.platform !== "linux" }, () => {
	test("installs missing tools once, supports wget and curl, and keeps the pi update layout on reinstall", (t) => {
		const { home, root, launcher, mock, env, install } = setup(t);
		const settings = join(home, ".pi/agent/settings.json");
		mkdirSync(join(home, ".pi/agent"), { recursive: true });
		writeFileSync(settings, '{"defaultTools":["read"]}');
		writeFileSync(join(home, ".bashrc"), "# Existing settings\n");
		const first = release(home, "1.2.0-epr.1");
		const result = install(first);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(readlinkSync(launcher), join(root, "current/dist/bundle/cli.js"));
		assert.equal(realpathSync(launcher), join(root, "releases/1.2.0-epr.1/dist/bundle/cli.js"));
		const launch = () =>
			execFileSync("bash", ["-c", 'source "$HOME/.bashrc"; pi --version'], { env, encoding: "utf8" }).trim();
		assert.equal(launch(), first.slice(1));

		mock("curl", download);
		rmSync(join(env.PATH, "wget"));
		const next = release(home, "1.2.0-epr.2");
		for (let i = 0; i < 2; i++) {
			const updated = install(next);
			assert.equal(updated.status, 0, updated.stderr);
			assert.equal(launch(), next.slice(1));
		}
		assert.equal(
			readFileSync(join(home, "apt.log"), "utf8"),
			"update\ninstall -y --no-install-recommends --no-remove nodejs git\n",
		);
		const rc = readFileSync(join(home, ".bashrc"), "utf8");
		assert.match(rc, /^# Existing settings/);
		assert.equal(rc.match(/export PATH/g).length, 1);
		assert.equal(readFileSync(settings, "utf8"), '{"defaultTools":["read"]}');
		assert.deepEqual(readdirSync(join(root, "staging")), []);
		assert.equal(existsSync(join(root, "update.lock")), false);
	});

	test("keeps the active release on version, checksum, digest or lock failures", (t) => {
		const { home, root, launcher, env, install } = setup(t);
		const first = release(home, "1.2.0-epr.1");
		const result = install(first);
		assert.equal(result.status, 0, result.stderr);
		const bad = release(home, "1.2.0-epr.2", "wrong");
		assert.match(install(bad).stderr, /version check/);
		writeFileSync(join(home, "SHA256SUMS.txt"), "bad checksum\n");
		assert.match(install(bad).stderr, /SHA-256/);
		const next = release(home, "1.2.0-epr.3");
		const metadata = join(home, "release.json");
		const json = readFileSync(metadata, "utf8");
		writeFileSync(metadata, json.replace(/sha256:\w+/, `sha256:${"0".repeat(64)}`));
		assert.match(install(next).stderr, /SHA-256/);
		writeFileSync(metadata, json);
		mkdirSync(join(root, "update.lock"));
		assert.match(install(next).stderr, /update is in progress/);
		assert.ok(existsSync(join(root, "update.lock")));
		assert.equal(execFileSync(launcher, ["--version"], { env, encoding: "utf8" }).trim(), first.slice(1));
		assert.deepEqual(readdirSync(join(root, "releases")), [first.slice(1)]);
		assert.deepEqual(readdirSync(join(root, "staging")), []);
	});

	test("rejects a non-EPI tag or incomplete release before downloading assets", (t) => {
		const { home, root, launcher, install } = setup(t);
		for (const [tag, error] of [["v1.2.0", /stable EPI release/], ["v1.2.0-epr.1", /incomplete/]]) {
			writeFileSync(join(home, "release.json"), JSON.stringify({ tag_name: tag, assets: [] }));
			const result = install(tag);
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, error);
		}
		assert.equal(existsSync(launcher), false);
		assert.deepEqual(readdirSync(join(root, "staging")), []);
	});

	test("refuses an unrelated launcher before running APT", (t) => {
		const { home, launcher, install } = setup(t);
		mkdirSync(join(home, ".local/bin"), { recursive: true });
		writeFileSync(launcher, "other pi");
		assert.match(install().stderr, /Move the existing/);
		assert.equal(readFileSync(launcher, "utf8"), "other pi");
		assert.equal(existsSync(join(home, "apt.log")), false);
	});

	test("rejects an outdated APT candidate before installing packages", (t) => {
		const { home, env, install } = setup(t);
		env.CANDIDATE = "18.19.1";
		assert.match(install().stderr, /Node.js 22.19.0 or newer/);
		assert.equal(readFileSync(join(home, "apt.log"), "utf8"), "update\n");
	});
});
