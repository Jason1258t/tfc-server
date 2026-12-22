#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for name in pack-server ocw-server; do
  archive=$(cd "$root/$name" && npm pack --silent --pack-destination "$work")
  mkdir "$work/$name"
  tar -xzf "$work/$archive" -C "$work/$name"
  mkdir "$work/$name-consumer"
  cd "$work/$name-consumer"
  npm init -y >/dev/null
  npm install --ignore-scripts --no-audit --no-fund --offline "$work/$archive"
  cd "node_modules/@tfc/$name"
  test -f server.mjs && test -f cli.mjs && test -f .env.example
  node --check server.mjs
  node --check cli.mjs
  if [ "$name" = pack-server ]; then
    test -f worker.mjs
    node --input-type=module -e "await import('./lib/dev-refs.mjs'); await import('./lib/datapacks.mjs'); await import('./lib/schematic-nbt.mjs')"
  else
    test -f migrations/001_init.sql
  fi
  node "$root/test/release-runtime-smoke.mjs" "$PWD/server.mjs"
done
