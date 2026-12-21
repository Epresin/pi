#!/usr/bin/env bash
# Package a built checkout for both local verification and the EPI Release workflow.
set -euo pipefail

if [[ $# != 2 || ! $1 =~ ^v[0-9]+\.[0-9]+\.[0-9]+-epr\.[0-9]+$ ]]; then
    echo "Usage: $0 vX.Y.Z-epr.N OUTPUT_DIRECTORY" >&2
    exit 1
fi
tag=$1
out=$2
[[ $out == /* ]] || out="$PWD/$out"
cd "$(dirname "$0")/.."
root=$PWD
version=$(node -p 'require("./packages/coding-agent/package.json").version')
if [[ $tag != "v$version" ]]; then
    echo "Tag $tag does not match coding-agent version $version" >&2
    exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
pkg="$stage/epi-$tag"
mkdir -p "$pkg/dist/modes/interactive" "$pkg/dist/core" "$pkg/node_modules/@silvia-odwyer" "$stage/home"
cp LICENSE packages/coding-agent/package.json "$pkg/"
cp -R packages/coding-agent/THIRD_PARTY_NOTICES "$pkg/"
# Archive only tracked references, not dependencies installed in example workspaces.
git archive HEAD:packages/coding-agent README.md CHANGELOG.md docs examples | tar -xf - -C "$pkg"
cp -R packages/coding-agent/dist/bundle "$pkg/dist/"
cp -R packages/coding-agent/dist/modes/interactive/{theme,assets} "$pkg/dist/modes/interactive/"
cp -R packages/coding-agent/dist/core/export-html "$pkg/dist/core/"
cp -RL node_modules/{jiti,quickjs-wasi} "$pkg/node_modules/"
cp -RL node_modules/@silvia-odwyer/photon-node "$pkg/node_modules/@silvia-odwyer/"
chmod +x "$pkg/dist/bundle/cli.js"

(
    cd "$pkg"
    export HOME="$stage/home" PI_CODING_AGENT_DIR="$stage/home/agent" PI_OFFLINE=1 PI_NO_LOCAL_LLM=1
    unset PI_PACKAGE_DIR NODE_PATH
    for asset in LICENSE THIRD_PARTY_NOTICES/pi-usage-extension.txt README.md docs/codemode.md docs/skills.md docs/extensions.md examples/extensions/README.md examples/sdk/14-codemode-mcp.ts; do
        test -s "$asset" || { echo "Missing or empty asset: $asset" >&2; exit 1; }
    done
    node -e 'new WebAssembly.Module(require("node:fs").readFileSync(require.resolve("quickjs-wasi/quickjs.wasm")))'
    test "$(node dist/bundle/cli.js --version)" = "$version"
    node dist/bundle/cli.js --help > /dev/null
    node "$root/scripts/smoke-test-codemode-binary.mjs" dist/bundle/cli.js
)

mkdir -p "$out"
tar -czf "$out/epi-$tag.tar.gz" -C "$stage" "epi-$tag"
(cd "$out" && sha256sum "epi-$tag.tar.gz" > SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt)
