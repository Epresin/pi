// Run the one-line installer with a disposable profile, local release archives and no registry or network access.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../install.ps1", import.meta.url));
const windows = process.platform === "win32";
const shell = windows ? "powershell.exe" : "pwsh";

// Mock only the system boundaries. The installer itself runs unmodified, as with irm | iex.
const host = String.raw`
$ErrorActionPreference = 'Stop'
$env:OS = 'Windows_NT'
$script:tools = @{ 'node.exe' = $false; 'git.exe' = $false }
function Get-Command($Name, $CommandType, $ErrorAction) {
    if ($Name -eq 'winget.exe') {
        return @{ Source = {
            $args -join ' ' | Add-Content -LiteralPath 'winget.log' -Encoding Ascii
            if ($args[2] -eq 'OpenJS.NodeJS.LTS') { $script:tools['node.exe'] = $true }
            if ($args[2] -eq 'Git.Git') { $script:tools['git.exe'] = $true }
            $global:LASTEXITCODE = 0
        } }
    }
    if ($Name -eq 'pi') { return @{Source = (Join-Path $env:USERPROFILE '.pi/agent/epi/bin/pi.cmd')} }
    if ($script:tools[$Name]) { return @{Source = $env:TEST_NODE} }
}
function Invoke-RestMethod($Uri, [switch]$UseBasicParsing, $TimeoutSec) {
    if ($Uri -ne 'https://api.github.com/repos/Epresin/pi/releases/latest') { throw $Uri }
    return Get-Content -LiteralPath 'release.json' -Raw | ConvertFrom-Json
}
function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing, $TimeoutSec) {
    $file = Split-Path $OutFile -Leaf
    if ($Uri -ne "https://github.com/Epresin/pi/releases/download/$env:TEST_TAG/$file") { throw $Uri }
    Copy-Item -LiteralPath $file -Destination $OutFile
}
function Get-Item($LiteralPath) {
    if ($LiteralPath -ne 'HKCU:\Environment') { throw $LiteralPath }
    $key = New-Object PSObject
    $key | Add-Member ScriptMethod GetValue { Get-Content -LiteralPath 'user-path' -Raw }
    $key | Add-Member ScriptMethod GetValueKind { 'ExpandString' }
    return $key
}
function New-ItemProperty($LiteralPath, $Name, $PropertyType, $Value, [switch]$Force) {
    if ($LiteralPath -ne 'HKCU:\Environment' -or $Name -ne 'Path' -or $PropertyType -ne 'ExpandString') { throw 'unexpected registry write' }
    [IO.File]::WriteAllText((Join-Path $PWD 'user-path'), $Value)
}
function Add-Type { throw 'No Explorer in this test' }
Get-Content -LiteralPath $env:TEST_INSTALLER -Raw | Invoke-Expression
if (($env:Path -split ';')[0] -ne (Join-Path $env:USERPROFILE '.pi/agent/epi/bin')) { throw 'PATH not active' }
`;

function release(home, version, reported = version) {
	const tag = `v${version}`;
	const name = `epi-${tag}.tar.gz`;
	const bundle = join(home, `epi-${tag}`, "dist", "bundle");
	mkdirSync(bundle, { recursive: true });
	writeFileSync(join(home, `epi-${tag}`, "package.json"), '{"type":"module"}');
	writeFileSync(
		join(bundle, "cli.js"),
		`console.log(process.argv.includes("--version") ? "${reported}" : process.argv.slice(2).join("|"));`,
	);
	execFileSync("tar", ["-czf", name, `epi-${tag}`], { cwd: home });
	const hash = createHash("sha256")
		.update(readFileSync(join(home, name)))
		.digest("hex");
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

test("install.ps1 verifies before activation, preserves user settings and uses a stable launcher", (t) => {
	const home = mkdtempSync(join(tmpdir(), "epi installer "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const root = join(home, ".pi", "agent", "epi");
	const bin = join(root, "bin");
	const marker = join(root, "current-version");
	const settings = join(home, ".pi", "agent", "settings.json");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(settings, '{"defaultTools":["read"]}');
	writeFileSync(join(home, "user-path"), "%USERPROFILE%\\tools");
	if (!windows) {
		mkdirSync(join(home, "System32"));
		symlinkSync(execFileSync("which", ["tar"], { encoding: "utf8" }).trim(), join(home, "System32", "tar.exe"));
	}
	const install = (tag) =>
		spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", host], {
			cwd: home,
			encoding: "utf8",
			timeout: 30000,
			env: {
				...process.env,
				HOME: home,
				USERPROFILE: home,
				SystemRoot: windows ? process.env.SystemRoot : home,
				TEST_NODE: process.execPath,
				TEST_INSTALLER: installer,
				TEST_TAG: tag,
				POWERSHELL_TELEMETRY_OPTOUT: "1",
			},
		});
	const first = release(home, "1.2.0-epr.1");
	const result = install(first);
	if (result.error?.code === "ENOENT" && !windows) return t.skip("PowerShell is not installed");
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(readFileSync(join(home, "winget.log"), "utf8").trim().split(/\r?\n/), [
		"install --id OpenJS.NodeJS.LTS --exact --source winget",
		"install --id Git.Git --exact --source winget",
	]);
	assert.equal(readFileSync(marker, "utf8").trim(), first.slice(1));
	const launch = (...args) =>
		execFileSync(process.execPath, [join(bin, "pi.cjs"), ...args], { encoding: "utf8", cwd: home }).trim();
	assert.equal(launch("--version"), first.slice(1));
	assert.equal(launch("one two", "three"), "one two|three");
	assert.ok(existsSync(join(bin, "pi.cmd")));
	if (windows)
		assert.equal(
			execFileSync("cmd.exe", ["/d", "/c", ".pi\\agent\\epi\\bin\\pi.cmd", "--version"], {
				cwd: home,
				encoding: "utf8",
			}).trim(),
			first.slice(1),
		);

	const bad = release(home, "1.2.0-epr.2", "wrong");
	assert.match(install(bad).stderr, /version check/);
	assert.equal(launch("--version"), first.slice(1));
	writeFileSync(join(home, "SHA256SUMS.txt"), "bad checksum");
	assert.match(install(bad).stderr, /SHA-256/);
	assert.equal(launch("--version"), first.slice(1));
	assert.equal(existsSync(join(root, "releases", bad.slice(1))), false);

	const next = release(home, "1.2.0-epr.3");
	const updated = install(next);
	assert.equal(updated.status, 0, updated.stderr);
	assert.equal(launch("--version"), next.slice(1));
	const repeated = install(next);
	assert.equal(repeated.status, 0, repeated.stderr);
	assert.equal(readFileSync(join(home, "user-path"), "utf8"), `${bin};%USERPROFILE%\\tools`);
	assert.equal(readFileSync(settings, "utf8"), '{"defaultTools":["read"]}');
	assert.deepEqual(readdirSync(join(root, "staging")), []);
	assert.equal(existsSync(join(root, "update.lock")), false);
});
