<p align="center">
  <a href="https://pi.dev">
    <img alt="pi logo" src="https://pi.dev/logo-auto.svg" width="128">
  </a>
</p>
<p align="center">
  <a href="https://github.com/Epresin/pi/releases/latest">EPI releases</a> ·
  <a href="https://github.com/earendil-works/pi">Upstream Pi</a>
</p>

# EPI

EPI is a personal fork of Pi focused on the coding CLI, [session tasks](packages/coding-agent/design/validate-tasks.md) and [subagents](packages/coding-agent/docs/cli.md#subagents). Development and pull requests target `epi`. GitHub Actions builds and distributes tagged releases.

Adapt Pi to your workflows, not the other way around. Customize Pi with [extensions](packages/coding-agent/docs/extensions.md), [skills](packages/coding-agent/docs/skills.md), [prompt templates](packages/coding-agent/docs/prompt-templates.md), and [themes](packages/coding-agent/docs/themes.md). Bundle them as [Pi packages](packages/coding-agent/docs/packages.md) and share via npm or git.

Use Pi [interactively](packages/coding-agent/docs/usage.md), automate it in [print or JSON mode](packages/coding-agent/docs/cli.md), control it over [RPC](packages/coding-agent/docs/rpc.md), or build apps with the [Pi TypeScript SDK](packages/coding-agent/docs/sdk.md). See [OpenClaw](https://github.com/OpenClaw/OpenClaw) for a real-world integration.

## Getting started

EPI requires Node.js 22.19 or newer. The pi.dev installers and npm packages install upstream Pi, not EPI. To update an existing GitHub installation, run `pi update`, then `pi --version`.

### Windows (PowerShell, no WSL required)

```powershell
irm https://raw.githubusercontent.com/Epresin/pi/epi/install.ps1 | iex
```

The [installer](install.ps1) uses WinGet if you need Node.js or Git for Windows. It verifies the latest GitHub release and adds `pi` to your user PATH. See [Windows setup](packages/coding-agent/docs/windows.md#install-epi-on-native-windows) for details.

### Linux or WSL

Run as your normal user, without `sudo`:

```bash
wget -nv -O- https://raw.githubusercontent.com/Epresin/pi/epi/install.sh | bash
```

Or with curl:

```bash
curl -fsSL https://raw.githubusercontent.com/Epresin/pi/epi/install.sh | bash
```

The [installer](install.sh) uses APT on Debian and Ubuntu if you need Node.js or Git. On other distributions, install both first. If APT only offers an older Node.js, install Node.js 22.19 or newer and rerun the command. You don't need the GitHub CLI or npm.

The installer verifies the latest EPI release and creates `~/.local/bin/pi`. It won't replace an unrelated launcher. If `~/.local/bin` isn't on your PATH, it adds it to your Bash or Zsh startup file. Open a new terminal or run `~/.local/bin/pi --version` right away.

<details>
<summary>Manual installation with the GitHub CLI</summary>

The last step uses the downloaded updater to install the latest release and set `~/.local/bin/pi`. If you already have a launcher there, back it up first. Put `~/.local/bin` on your `PATH`.

```bash
(
  set -eu
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  cd "$work"
  tag=$(gh release view -R Epresin/pi --json tagName --jq .tagName)
  gh release download "$tag" -R Epresin/pi -p "epi-$tag.tar.gz" -p SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt
  tar -xzf "epi-$tag.tar.gz" --no-same-owner
  node "epi-$tag/dist/bundle/cli.js" update --force
)
```

</details>

### Start EPI

Run `pi` in your project and use `/login` to connect a provider. New CLI sessions start with `read`, `write`, `edit`, `bash`, `codemode`, `subagent`, `wait` and `cancel`. Signing in with `/login openai-codex` also enables `web_run`. No tool configuration is required.

For a session with just the file reader, run `pi --tools read`. To change the defaults for new sessions, set [`defaultTools`](packages/coding-agent/docs/settings.md#tools) in `~/.pi/agent/settings.json`. Plain names replace the defaults. This example keeps the other tools, removes web search and adds tool search:

```json
{
  "defaultTools": ["-web_run", "+tool_search"]
}
```

Updates preserve your settings. Resumed sessions use their recorded tools. Extensions can enable their own tools. The [SDK](packages/coding-agent/docs/sdk.md#configuring-a-session) still defaults to `wait` and `cancel`. Personal [themes](packages/coding-agent/docs/themes.md) belong in `~/.pi/agent/themes/`, not in a versioned release directory.

## Run with Nix

```bash
nix run github:Epresin/pi/epi
```

Use `epi` for the development branch or replace it with a [release tag](https://github.com/Epresin/pi/releases), for example `nix profile add github:Epresin/pi/v1.11.0-epr.4`. Update through Nix, not `pi update`.

The [Nix workflow](.github/workflows/nix.yml) runs only on manual request. Releases no longer update the `stable` branch.

Supports ARM64 and x86-64 on Linux and macOS. Use `nix build .` or `nix run .` to build or run your checkout.

CI, Nix and release builds use the same SHA-256 pin in `nix/model-catalog.json`. At runtime Pi can still overlay newer catalog data. After an upstream merge, check that the pinned catalog matches the release. A pi.dev revision can predate new models; a newer one can drop models used by the release's tests. In that case, use the built-in data from the matching `@earendil-works/pi-ai` release: set `piAiVersion` to the exact `packages/ai` version and `revision` to `sha256-` followed by the hex SHA-256 of its verified npm tarball. Only the model JSON is extracted. To switch back to a pi.dev pin, run `npm run update:model-catalog-pin` and review the change.

To reproduce the pinned build:

```bash
node scripts/update-model-catalog-pin.mjs --hydrate-only
npm run build:offline
```

## Packages

This monorepo contains the Pi CLI and its supporting libraries.

| Package | Description |
|---------|-------------|
| **[@earendil-works/pi-schema](packages/schema)** | JSON Schema validation and typed schema builders |
| **[@earendil-works/pi-telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[@earendil-works/pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[@earendil-works/pi-codemode](packages/codemode)** | JavaScript sandbox and tool discovery |
| **[@earendil-works/pi-mcp](packages/mcp)** | Model Context Protocol client |
| **[@earendil-works/pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@earendil-works/pi-coding-agent](packages/coding-agent)** | Interactive coding agent CLI |
| **[@earendil-works/pi-tui](packages/tui)** | Terminal UI library with differential rendering |
| **[Pi evals](packages/evals)** | Behavioral evaluations and Codemode lab (private workspace) |

For Slack/chat automation and workflows see [earendil-works/pi-chat](https://github.com/earendil-works/pi-chat).

## Permissions & Containerization

Pi does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Pi. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `pi` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `pi` process in a local container for simple isolation.
- **OpenShell**: run the whole `pi` process in a policy-controlled sandbox.

## Contributing

Open a PR against `epi` without a prior issue or approval. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for checks and [the release guide](.pi/skills/release.md) for publishing.

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
node scripts/update-model-catalog-pin.mjs --hydrate-only # Use the release's pinned model data
npm run build:offline # Build using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run pi from sources (can be run from any directory)
```

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/pi-packages
```

This refreshes model data before building `pi-ai`. To avoid network access when
model data is already hydrated, pass `--offline-model-data`.

Then configure an external project to consume one package and resolve all of
its Pi dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-codemode \
  --package @earendil-works/pi-agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Pi source.

## Building upstream standalone binaries from release source

Upstream Pi releases include a versioned source archive covered by `SHA256SUMS`. This is different from the EPI CLI bundle and `SHA256SUMS.txt`. To build an upstream source archive:

```bash
VERSION="<release-version>"
tar -xzf "pi-${VERSION}-source.tar.gz"
cd "pi-${VERSION}"
./scripts/build-binaries.sh --offline-model-data --platform linux-x64 --out "$PWD/out"
```

The archive includes release model data and native prebuilds. `--offline-model-data` uses that model data without refreshing provider catalogs. The script installs dependencies and builds the executable with its runtime assets; pass `--skip-install` if dependencies are already provided.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct registry dependencies, including internal workspace packages, are pinned to exact versions.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- The pi.dev installer installs from `packages/coding-agent/install-lock/`, generated from the root lockfile, to pin transitive deps. The npm package does not pin transitive deps.
- EPI uses `scripts/package-epi.sh` for local verification and GitHub Releases. The updater checks the archive digest and the extracted version before activating it.
- Local release installs, documented npm installs, and `pi update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## Share your OSS coding agent sessions

If you use Pi or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogicgames/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)

## License

MIT

### Forks and the Google AI Ultra plan sign-in

pi's Google AI Ultra plan sign-in uses a Google OAuth client that Google approved for pi only (`PI_GOOGLE_AI_ULTRA_CLIENT` in [`packages/coding-agent/src/core/client-identity.ts`](packages/coding-agent/src/core/client-identity.ts)). Forks and other apps built on pi's packages must register their own Google OAuth client and replace pi's. `@earendil-works/pi-ai` ships no client; see "OAuth Providers" in [`packages/ai/README.md`](packages/ai/README.md#oauth-providers).

<p align="center">
  <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>
