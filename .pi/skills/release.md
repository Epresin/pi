---
name: release
description: Prepare, publish, verify or recover EPI GitHub releases in Epresin/pi.
---

# Releasing EPI

Run from the repository root. EPI ships a GitHub archive from `epi`, not an npm package. A request to prepare or verify a release does not authorize publishing. Never run upstream's `release:patch`, `release:minor`, `/cl` or npm publish in this fork. Do not add changelog entries on `epi`.

## Prepare

1. Verify the branch is `epi`, both URLs for `origin` point to `Epresin/pi`, and the current `origin/epi` is an ancestor of the local branch. Stop on unrelated changes. Check and commit approved work by topic and explicit path before the version bump.
2. Choose the next unused `X.Y.Z-epr.N` for the upstream base. Check local and remote tags and GitHub Releases for `vX.Y.Z-epr.N`. Stop on a collision or failed lookup. Use the leading `v` in `$tag`, not in package metadata.
3. Update `version` in `packages/coding-agent/package.json` and the exact `@earendil-works/pi-coding-agent` dev dependency in `packages/evals/package.json`. Keep the other workspace versions and upstream installer pins unchanged. Run `npm install --package-lock-only --ignore-scripts`. Check that only the two matching workspace fields changed in `package-lock.json`.
4. Hydrate the pinned catalog with `node scripts/update-model-catalog-pin.mjs --hydrate-only`. Run `npm run build:offline`, `npm run check`, `npm run check:released-changelogs`, and relevant tests. Run `bash scripts/package-epi.sh "$tag" "$(mktemp -d)"` to exercise the same archive and Codemode smoke test as CI. Resolve failures before continuing.

## Publish

1. With approval to commit the lockfile and publish, stage only the three version files by explicit path. Inspect `git status` and `git diff --cached`, commit the bump with `PI_ALLOW_LOCKFILE_CHANGE=1`, and push only `epi` to `origin`. Record `sha=$(git rev-parse HEAD)`.
2. Require green branch CI, dependency audit and model catalog validation on **that SHA**. Dispatch the following two checks and confirm both runs' `head_sha` equals `$sha`. Neither writes to a registry. A skipped check does not count. If `origin/epi` moved, stop and recheck the target.

   ```bash
   gh workflow run npm-audit.yml --repo Epresin/pi --ref epi
   gh workflow run check-model-catalog.yml --repo Epresin/pi --ref epi
   gh run list --repo Epresin/pi --commit "$sha"
   ```

3. Recheck that the tag and release are unused. With release approval, run `git tag -a "$tag" "$sha" -m "EPI $tag"` and `git push origin "refs/tags/$tag"`. Never force, move, delete or reuse a published tag. Never push all tags: upstream tags are not fork releases.
4. Wait for tag CI, `EPI Release` and `Nix`. Verify `origin/stable` fast-forwarded to the release commit. Never push `stable` manually. A manual Nix run only tests the build.

## Verify and recover

- Review `gh release view "$tag" --repo Epresin/pi`, including the generated notes and both assets. Use `gh release edit` with a reviewed notes file if needed. Confirm `gh api repos/Epresin/pi/releases/latest --jq .tag_name` reports `$tag`.
- In a fresh temporary directory outside the repo, run `gh release download "$tag" --repo Epresin/pi`. Verify `SHA256SUMS.txt` names `epi-$tag.tar.gz` and run `sha256sum -c SHA256SUMS.txt` before extracting. From `epi-$tag/`, check `README.md`, `docs/codemode.md` and `examples/extensions/README.md`. Compile QuickJS WASM as in `scripts/package-epi.sh` and smoke-test `node dist/bundle/cli.js --version` (must equal `${tag#v}`) and `--help` with a temporary home and `PI_OFFLINE=1`.
- Report the release URL, checks and any failures. Do not update the local installation unless requested. Use an isolated home to test `pi update` from the previous version.
- Inspect failed jobs before retrying. If Actions is paused, have a maintainer re-enable it before proceeding. A missing push CI run can be dispatched manually on `epi`; verify the SHA. If the stable job ran before publication, rerun the failed job of the original tag run after verifying the release. Never replace published assets. Correct published content with a new EPI version and tag.
