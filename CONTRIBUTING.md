# Contributing to EPI

This is a personal fork of [upstream Pi](https://github.com/earendil-works/pi). Open pull requests against **`epi`**. You don't need a prior issue or an entry on a contributor list. CI checks pull requests; a maintainer reviews and merges them.

Describe the problem, the change and how you tested it. Include a short reproduction for a bug. Keep unrelated changes separate. Understand the code you submit, including any generated code. Read [AGENTS.md](AGENTS.md) for repository rules.

From the repo root with Node.js 22.19 or newer:

```bash
npm ci --ignore-scripts
node scripts/update-model-catalog-pin.mjs --hydrate-only
npm run build:offline
npm run check
./test.sh
```

Leave release versions, tags and changelogs to the maintainer. Don't include credentials or private session logs.

## Merging upstream changes

Merge selected upstream changes into `epi`, not the other way around. Review the resulting `.github/workflows/`, package versions, lockfiles, model catalog pin and EPI updater before pushing. Don't restore upstream publishing, scheduled app builds, or contributor gates. A normal push runs CI; only a [release](.pi/skills/release.md) should push an EPI tag.
