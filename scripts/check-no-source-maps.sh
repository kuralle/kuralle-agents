#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

pnpm -r --filter './packages/*' pack --dry-run --json | node -e '
const fs = require("node:fs");
const packed = new Map(JSON.parse(fs.readFileSync(0, "utf8")).map(p => [p.name, p.files]));
function targets(value) {
  if (typeof value === "string") return [value.replace(/^\.\//, "")];
  return Object.values(value ?? {}).flatMap(targets);
}
for (const dir of fs.readdirSync("packages")) {
  const path = "./packages/" + dir + "/package.json";
  if (!fs.existsSync(path)) continue;
  const pkg = require(path);
  if (pkg.private) continue;
  const files = new Set(packed.get(pkg.name)?.map(file => file.path));
  const entries = targets([pkg.bin, pkg.main, pkg.module, pkg.types, pkg.exports]);
  const missing = new Set(entries.filter(p => !p.includes("*") && !files.has(p)));
  const leaked = [...files].filter(p => p.endsWith(".map") || p.startsWith("src/"));
  if (!files.size || missing.size || leaked.length) {
    console.error(pkg.name, {fileCount: files.size, missing: [...missing], leaked});
    process.exitCode = 1;
  }
}
'
echo "✓ checked package entry points, source maps and raw sources"
