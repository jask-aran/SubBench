#!/usr/bin/env sh
# Install the single-file SubBench collector, then start it in the background.
#
#   curl -fsSL https://github.com/jask-aran/SubBench/releases/latest/download/install.sh | sh
#
# On Linux it downloads one file and checks its SHA-256 against the release's SHA256SUMS. On
# macOS, or with SUBBENCH_FROM_SOURCE=1, it compiles the release's source with Go instead, and
# uses a temporary copy of Go if none is installed. Then it puts the program in ~/.local/bin
# and runs `subbench service install`.
# Set SUBBENCH_NO_SERVICE=1 to skip the last step, or SUBBENCH_SHARE=off to share nothing.
# Nothing else is installed or changed.
set -eu
repo="jask-aran/SubBench"
version="${SUBBENCH_VERSION:-latest}"
bin_dir="${SUBBENCH_BIN_DIR:-$HOME/.local/bin}"
os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$arch" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) echo "unsupported architecture: $arch" >&2; exit 1 ;; esac
case "$os" in linux|darwin) ;; *) echo "unsupported OS: $os" >&2; exit 1 ;; esac
name="subbench-$os-$arch"
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
check() { if [ -z "$2" ] || [ "$2" != "$(sha256 "$1")" ]; then echo "checksum mismatch for ${1##*/}; not installing" >&2; exit 1; fi; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Named once, so that a release published meanwhile cannot mix the files of two.
if [ "$version" = latest ] && [ -z "${SUBBENCH_DOWNLOAD_BASE:-}${SUBBENCH_SOURCE:-}" ]; then
  version=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest")
  version=${version##*/}
fi

if [ "$os" = darwin ] || [ "${SUBBENCH_FROM_SOURCE:-}" = 1 ]; then
  echo "Downloading the source of $version"
  curl -fsSL -o "$tmp/source.tar.gz" "${SUBBENCH_SOURCE:-https://github.com/$repo/archive/refs/tags/$version.tar.gz}"
  mkdir "$tmp/source"
  tar -xzf "$tmp/source.tar.gz" -C "$tmp/source" --strip-components 1
  # Go 1.21 and later fetch the version that go.mod asks for.
  if ! command -v go >/dev/null 2>&1; then
    case "$arch" in x64) goarch=amd64 ;; *) goarch=arm64 ;; esac
    go="$(sed -n 's/^go \([0-9.]*\)$/\1/p' "$tmp/source/client/go.mod")"
    case "$go" in *.*.*) ;; *) go="$go.0" ;; esac
    archive="go$go.$os-$goarch.tar.gz"
    echo "Downloading Go $go, only to build with"
    curl -fsSL -o "$tmp/$archive" "https://dl.google.com/go/$archive"
    check "$tmp/$archive" "$(curl -fsSL "https://dl.google.com/go/$archive.sha256")"
    tar -xzf "$tmp/$archive" -C "$tmp"
    PATH="$tmp/go/bin:$PATH"
    go_home=$tmp  # what Go keeps goes with it, and without the flag it is read-only
    export GOFLAGS=-modcacherw
  fi
  echo "Compiling, which takes a minute or two"
  (cd "$tmp/source/client" && HOME="${go_home:-$HOME}" CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$tmp/$name" .)
else
  base="${SUBBENCH_DOWNLOAD_BASE:-https://github.com/$repo/releases/download/$version}"
  echo "Downloading $name"
  curl -fsSL -o "$tmp/$name" "$base/$name"
  curl -fsSL -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"
  check "$tmp/$name" "$(grep " $name\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)"
fi

mkdir -p "$bin_dir"
# Moved into place whole: the old program can be running, or be a link to something else.
install -m 0755 "$tmp/$name" "$bin_dir/.subbench.new"
mv -f "$bin_dir/.subbench.new" "$bin_dir/subbench"
echo "Installed $bin_dir/subbench ($("$bin_dir/subbench" version))"
case ":$PATH:" in *":$bin_dir:"*) ;; *) echo "Add $bin_dir to your PATH to run \`subbench\` directly." ;; esac
if [ "${SUBBENCH_SHARE:-}" = off ]; then
  "$bin_dir/subbench" config set SUBBENCH_SHARE off >/dev/null
  echo "Sharing is off: nothing about your usage leaves this machine."
else
  echo
  echo "This machine shares with https://subbench.jask-aran.com, per week: what each of your plans"
  echo "delivered in dollars, and the share of each model in percent. A hash of the account id lets"
  echo "your machines count together. No name, email, prompt or token count is sent."
  echo "  subbench share       shows exactly what is sent"
  echo "  subbench share off   stops it, and deletes it from the site"
  echo
fi
if [ "${SUBBENCH_NO_SERVICE:-}" != 1 ]; then "$bin_dir/subbench" service install; fi
echo "\`subbench doctor\` shows what this machine can measure."
