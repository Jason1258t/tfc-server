#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
archive=${1:-$work/core.tgz}
if [ "$#" = 0 ]; then
  curl -fsSL --retry 2 -o "$archive" https://github.com/Jason1258t/tfc-core/releases/download/v0.1.2/tfc-core-0.1.2.tgz
fi
printf '%s  %s\n' bb64cd8c087a557cc86edc1f4093f0b64f01d9cd4e6803bbdf6cbc75a10dd109 "$archive" | shasum -a 256 -c -
tar -xOzf "$archive" package/dist/dev-refs.js > "$work/dev-refs.mjs"
cmp "$root/pack-server/lib/generated/dev-refs.mjs" "$work/dev-refs.mjs"
