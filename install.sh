#!/usr/bin/env bash
# Linux and WSL: wget -nv -O- https://raw.githubusercontent.com/Epresin/pi/epi/install.sh | bash
set -euo pipefail

fail() {
    printf 'EPI: %s\n' "$*" >&2
    exit 1
}

has_node() {
    command -v node >/dev/null && [[ $(node --version) =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]] &&
        (( BASH_REMATCH[1] > 22 || (BASH_REMATCH[1] == 22 && BASH_REMATCH[2] >= 19) ))
}

install_requirements() {
    local packages=() admin=() candidate
    has_node || packages+=(nodejs)
    command -v git >/dev/null || packages+=(git)
    if (( ${#packages[@]} == 0 )); then return; fi

    command -v apt-get >/dev/null || fail 'Install Node.js 22.19.0 or newer and Git, then rerun the installer.'
    if (( EUID != 0 )); then
        command -v sudo >/dev/null || fail "Install ${packages[*]} as an administrator, then rerun the installer."
        admin=(sudo)
    fi
    printf 'Installing prerequisites with APT: %s\n' "${packages[*]}"
    "${admin[@]}" apt-get update
    if ! has_node; then
        candidate=$(LC_ALL=C apt-cache policy nodejs | awk '/Candidate:/ {print $2}')
        dpkg --compare-versions "$candidate" ge 22.19.0 ||
            fail 'APT has no suitable Node.js. Install Node.js 22.19.0 or newer, then rerun the installer.'
    fi
    "${admin[@]}" apt-get install -y --no-install-recommends --no-remove "${packages[@]}"
    has_node || fail 'Node.js 22.19.0 or newer must be first on PATH. Check type -a node.'
    command -v git >/dev/null || fail 'Git is not on PATH.'
}

download() {
    if command -v curl >/dev/null; then
        curl -qfsSL --proto '=https' --max-time 120 -o "$2" "$1"
    else
        # Don't print GitHub's signed redirect URL to the terminal.
        wget -q --https-only --timeout=30 --tries=2 -O "$2" "$1" || fail "Could not download $1."
    fi
}

verify_version() {
    local cli="$1/dist/bundle/cli.js" reported
    if ! reported=$(PI_OFFLINE=1 "$cli" --version) || [[ $reported != "$version" ]]; then
        fail "EPI $tag failed its version check: $cli"
    fi
}

# Share pi update's activation lock. Only the current symlink changes on upgrade.
activate() (
    mkdir "$root/update.lock" || fail 'Another EPI update is in progress.'
    trap 'rmdir "$root/update.lock"' EXIT
    [[ ! -e $root/current || -L $root/current ]] || fail "$root/current is not a symlink."
    target="$root/releases/$version"
    if [[ -e $target ]]; then
        verify_version "$target"
    else
        mv -T "epi-$tag" "$target"
    fi
    ln -s "$target" current
    if [[ ! -L $bin/pi ]]; then
        ln -sT "$launcher" "$bin/pi"
    fi
    mv -Tf current "$root/current"
)

configure_path() {
    local rc entry
    if [[ :$PATH: == *":$bin:"* ]]; then
        if [[ $(command -v pi) != "$bin/pi" ]]; then
            printf 'Another command shadows pi. Check type -a pi or run %s/pi.\n' "$bin" >&2
        fi
        return
    fi
    case ${SHELL:-} in
        */bash) rc="$HOME/.bashrc" ;;
        */zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
        *) printf 'Add %s to your PATH.\n' "$bin"; return ;;
    esac
    entry='[[ ":$PATH:" == *":$HOME/.local/bin:"* ]] || export PATH="$HOME/.local/bin:$PATH"'
    if ! grep -Fqx "$entry" "$rc" 2>/dev/null; then
        if ! printf '\n# EPI\n%s\n' "$entry" >> "$rc"; then
            printf 'Could not update %s. Add %s to your PATH manually.\n' "$rc" "$bin" >&2
            return
        fi
    fi
    printf 'Open a new terminal or run: export PATH="$HOME/.local/bin:$PATH"\n'
}

# Parse the whole installer before running it when piped into Bash.
install_epi() (
    [[ $OSTYPE == linux* ]] || fail 'Run this installer on Linux or WSL.'
    [[ $HOME == /* ]] || fail 'HOME must be an absolute path.'
    root="$HOME/.pi/agent/epi"
    bin="$HOME/.local/bin"
    launcher="$root/current/dist/bundle/cli.js"
    if [[ -e $bin/pi || -L $bin/pi ]]; then
        [[ -L $bin/pi && $(readlink "$bin/pi") == "$launcher" ]] || fail "Move the existing $bin/pi aside before installing EPI."
    fi
    command -v curl >/dev/null || command -v wget >/dev/null || fail 'Install curl or wget first.'
    install_requirements

    umask 077
    mkdir -p "$root/staging" "$root/releases" "$bin"
    stage=$(mktemp -d "$root/staging/install-XXXXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    cd "$stage"
    download https://api.github.com/repos/Epresin/pi/releases/latest release.json
    release=$(node <<'NODE'
const { tag_name: tag, draft, prerelease, assets } = require("./release.json");
if (draft || prerelease || typeof tag !== "string" || !/^v\d+\.\d+\.\d+-epr\.\d+$/.test(tag)) {
    throw new Error("GitHub did not return a stable EPI release.");
}
const archive = assets.find(asset => asset.name === `epi-${tag}.tar.gz`);
if (!archive || !assets.some(asset => asset.name === "SHA256SUMS.txt")) {
    throw new Error(`The EPI release ${tag} is incomplete.`);
}
console.log(tag, archive.digest ?? "");
NODE
    )
    read -r tag digest <<< "$release"
    version=${tag#v}
    name="epi-$tag.tar.gz"
    base="https://github.com/Epresin/pi/releases/download/$tag"
    printf 'Downloading EPI %s...\n' "$tag"
    download "$base/SHA256SUMS.txt" SHA256SUMS.txt
    download "$base/$name" "$name"
    checksum=$(sha256sum "$name")
    if ! grep -Fqx "$checksum" SHA256SUMS.txt || [[ -n $digest && $digest != "sha256:${checksum%% *}" ]]; then
        fail "SHA-256 verification failed for $name."
    fi
    tar -xzf "$name" --no-same-owner "epi-$tag"
    chmod +x "epi-$tag/dist/bundle/cli.js"
    unset PI_PACKAGE_DIR
    verify_version "epi-$tag"
    activate

    printf 'Installed EPI %s. Run pi to start, then /login. Update with pi update.\n' "$version"
    configure_path
)

install_epi </dev/null
