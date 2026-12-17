#!/bin/sh
# Build a disposable copy so a benchmark does not modify workspace builds or lockfiles.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/kuralle-bench.XXXXXXXX")
echo "Benchmark copy in $tmp" >&2
cp "$here/deps.json" "$tmp/package.json"
cd "$tmp"
bun install --ignore-scripts >&2
mkdir -p node_modules/@kuralle-agents
packages="core fs rag tools plugins pi-driver deployment mcp"
for name in $packages cf-agent; do
  dir=packages/$name
  mkdir -p "$dir"
  cp -R "$root/$dir/src" "$root/$dir/package.json" "$dir/"
  if [ "$name" = cf-agent ]; then continue; fi
  cp "$root/$dir/tsconfig.json" "$dir/"
  ln -s "../../$dir" "node_modules/@kuralle-agents/$name"
done
for name in $packages; do
  node_modules/.bin/tsc -p "packages/$name" >&2
done
cp -R "$root/packages/deployment/test" packages/deployment/
cp -R "$root/packages/mcp/test" packages/mcp/
cp -R "$root/packages/core/examples" packages/core/
dest=research/kuralle-agent-framework-audit/paths
mkdir -p "$dest"
cp "$here"/*.mjs "$here/report.py" "$here/viewer.html" "$dest/"
printf '%s\n' "$tmp/$dest"
