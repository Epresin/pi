---
name: release
description: Prepare, publish, verify, and recover EPI GitHub releases or upstream Pi releases. Use for release smoke tests, publishing, and failed release CI or announcements.
---

# Releasing pi

Run repository commands from the repo root (two directories above this skill), unless instructed otherwise. Choose one release target. If the target is unclear, ask. A request to prepare or verify a release does not authorize publishing it.

## EPI: Epresin/pi, branch `epi` only

EPI ships a GitHub archive, not an npm release. Do not run the upstream steps below, `release:patch`, `release:minor`, or `/cl`. Do not add changelog entries on `epi`.

1. **Confirm the target.** Verify the branch is `epi`, both fetch and push URLs for `origin` point to `Epresin/pi`, and `origin/epi` has not advanced beyond the local branch. Stop on unrelated changes. For a release that includes new work, check and commit the approved changes by topic and explicit path before the version bump. Choose the next unused `X.Y.Z-epr.N` for the upstream base. Check local and remote tags and GitHub Releases for `vX.Y.Z-epr.N`; stop on a collision or failed lookup.
2. **Update only the EPI version metadata.** Change `version` in `packages/coding-agent/package.json` and the exact `@earendil-works/pi-coding-agent` dev dependency in `packages/evals/package.json`. Keep other workspace versions and the upstream installer pins unchanged. Run `npm install --package-lock-only --ignore-scripts`. Check that only the two matching workspace fields changed in `package-lock.json`. Hydrate the pinned model catalog with `node scripts/update-model-catalog-pin.mjs --hydrate-only`, then run `npm run build:offline`, `npm run check`, `npm run check:released-changelogs`, and relevant tests. Run `bash scripts/package-epi.sh "$tag" "$(mktemp -d)"` to exercise the same archive and Codemode smoke test as CI. Resolve failures before continuing.
3. **Publish the branch first.** With approval to commit the lockfile and publish, stage only `packages/coding-agent/package.json`, `packages/evals/package.json`, and `package-lock.json` by explicit path. Inspect `git status` and `git diff --cached`, commit the version bump with `PI_ALLOW_LOCKFILE_CHANGE=1`, and push only `epi` to `origin`. Record the commit SHA.
4. **Gate the tag on that SHA.** Wait for branch CI. Manually dispatch `npm-audit.yml` and `publish-model-catalog.yml` on `epi` in `Epresin/pi`, setting `source_ref` to the recorded SHA and `publish=false` for the catalog. Require successful CI, audit, and catalog generation/validation for that commit. A skipped automatic catalog run does not count. If `origin/epi` moved, stop and recheck the target.
5. **Publish one annotated tag.** Recheck that the tag and release are unused. With release approval, run `git tag -a "$tag" "$sha" -m "EPI $tag"` and `git push origin "refs/tags/$tag"`, where `tag` includes the leading `v` and `sha` is the verified commit. Never force, move, delete, or reuse a published tag. Wait for tag CI, `EPI Release`, and `Nix`; verify `origin/stable` fast-forwarded to the release commit. Do not push `stable` manually.
6. **Verify the release.** Review `gh release view "$tag" --repo Epresin/pi`, including the generated notes and both assets. Use `gh release edit` with a reviewed notes file if the release needs corrected notes. In a fresh temporary directory outside the repo, download the release with `gh release download "$tag" --repo Epresin/pi`. Verify `SHA256SUMS.txt` names `epi-$tag.tar.gz` and run `sha256sum -c SHA256SUMS.txt` before extracting. From `epi-$tag/`, check `README.md`, `docs/codemode.md`, and `examples/extensions/README.md`, compile the bundled QuickJS WASM as in `.github/workflows/epi-release.yml`, and smoke-test `node dist/bundle/cli.js --version` (must equal `${tag#v}`) and `--help` with a temporary home and `PI_OFFLINE=1`. Report the release URL, checks, and any failures. Do not update the local installation unless requested.

For recovery, inspect failed jobs before retrying. If Actions is paused on the fork, re-enable it before proceeding. A missing push CI run can be dispatched manually on `epi`; verify the SHA. Never replace public release assets. Correct published content with a new EPI version and tag.

## Upstream Pi only: earendil-works/pi, branch `main`

**Lockstep versioning**: all packages share one version; every release updates all together. `patch` = fixes + additions, `minor` = breaking changes. No major releases.

1. **Update CHANGELOGs**: ask the user whether they ran the `/cl` prompt on the latest commit on `main`. If not, they must run `/cl` first to audit and update each package's `[Unreleased]` section before releasing.

2. **Local smoke test**: build an unpublished release and smoke test from outside the repo (so it can't resolve workspace files):
   ```bash
   npm run release:local -- --out /tmp/pi-local-release --force
   cd /tmp

   # Node package install smoke tests
   /tmp/pi-local-release/node/pi --help
   /tmp/pi-local-release/node/pi --version
   /tmp/pi-local-release/node/pi --list-models
   /tmp/pi-local-release/node/pi -p "Say exactly: ok"
   /tmp/pi-local-release/node/pi

   # Bun binary smoke tests
   /tmp/pi-local-release/bun/pi --help
   /tmp/pi-local-release/bun/pi --version
   /tmp/pi-local-release/bun/pi --list-models
   /tmp/pi-local-release/bun/pi -p "Say exactly: ok"
   /tmp/pi-local-release/bun/pi
   ```
   Verify both Node and Bun startup, model/account listing, interactive startup, and at least one real prompt with the intended default provider. The bare commands `/tmp/pi-local-release/node/pi` and `/tmp/pi-local-release/bun/pi` start interactive mode; run each in tmux, submit a prompt, and wait for the model reply before considering the interactive smoke test passed. Failures are release blockers unless the user explicitly accepts the risk.

   Load and follow [interactive-testing.md](interactive-testing.md) for the tmux workflow. Start each release binary from `/tmp`, not the repo root.

3. **Run the release script**:
   ```bash
   PI_ALLOW_LOCKFILE_CHANGE=1 npm_config_min_release_age=0 npm run release:patch    # fixes + additions
   PI_ALLOW_LOCKFILE_CHANGE=1 npm_config_min_release_age=0 npm run release:minor    # breaking changes
   ```
   If the test suite already passed in `npm run release:local` and only fails from machine load, `PI_RELEASE_SKIP_TESTS=1` skips `./test.sh` in the release script; checks and the packed install check still run. Use it only with the user's approval.

   Use `npm_config_min_release_age=0` only for the release command. The repo's normal npm age gate can otherwise block the release lockfile refresh when the current workspace package version was published recently. Review any lockfile or install lock diffs the release creates before push.

   The release script pins the newest published model catalog for Nix (`nix/model-catalog.json`) and builds the checkout with it as the Nix build does (it fails if that catalog predates main's model changes; publish one first), bumps all package versions, updates changelogs, regenerates release artifacts, runs `npm run check`, commits `Release vX.Y.Z`, tags `vX.Y.Z`, adds fresh `## [Unreleased]` changelog sections, commits `Add [Unreleased] section for next cycle`, then pushes `main` and the tag. Do not rerun the release script after a tag was pushed.

4. **CI verifies and announces the npm release**: pushing the `vX.Y.Z` tag triggers `.github/workflows/build-binaries.yml`. The `publish-npm` job uses npm trusted publishing through GitHub Actions OIDC with environment `npm-publish`; no local `npm publish`, `npm whoami`, OTP, or WebAuthn flow is required. After publishing, `announce-pi-dev-release` verifies every public workspace package resolves at the exact release version and that its npm tarball is available, then writes the verified release marker to R2. `pi.dev/api/latest-version` reads that marker; it must never announce a release from npm before this job succeeds.

   Once `@earendil-works/pi-env@X.Y.Z` is on npm, move the macOS app's pi-env daemon pins to it, so p4-mac packages the new daemons: on a Mac, follow the header of `apps/p4-mac/scripts/pi-env-daemons.txt` (`npm pack`, then `scripts/pi-env-daemons.sh` on the unpacked package, under a `version X.Y.Z` line), commit `fix(p4-mac): pi-env's daemons pinned to X.Y.Z` and push. Until then p4-mac keeps packaging the previous release's daemons; nothing fails.

5. **CI builds the Nix release**: the tag push also triggers `.github/workflows/nix.yml`, which builds the tagged flake on Linux and macOS and then fast-forwards the `stable` branch to the release commit. `nix run github:earendil-works/pi/stable` runs the latest release. If the Nix build fails, `stable` stays on the previous release; the tag cannot be fixed, so fix `main` and ship the fix in the next release.

6. **If CI publish or announcement fails**: inspect the failed job. The publish helper is idempotent and skips package versions already present on npm; the announcement job rechecks availability before updating the R2 marker. Rerun the failed job or workflow after fixing CI or transient npm issues. Do not rerun `npm run release:patch` or `npm run release:minor` for the same version.
