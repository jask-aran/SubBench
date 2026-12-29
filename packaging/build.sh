#!/usr/bin/env sh
# Build the single-file `subbench` collector for every platform, from any of them.
#
#   sh packaging/build.sh        -> dist/bin/subbench-<os>-<arch> and dist/bin/SHA256SUMS
#
# Needs Go. Without cgo the result needs no libraries, so one file runs on any Linux.
set -eu
cd "$(dirname "$0")/../client"
out=../dist/bin
rm -rf "$out"
mkdir -p "$out"
for target in linux/amd64/x64 linux/arm64/arm64 darwin/amd64/x64 darwin/arm64/arm64; do
  os=${target%%/*}; rest=${target#*/}
  CGO_ENABLED=0 GOOS=$os GOARCH=${rest%/*} go build -trimpath -ldflags="-s -w" -o "$out/subbench-$os-${rest#*/}" .
done
cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sha256sum subbench-* > SHA256SUMS; else shasum -a 256 subbench-* > SHA256SUMS; fi
cat SHA256SUMS
