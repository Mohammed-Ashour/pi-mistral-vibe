#!/usr/bin/env bash
# Unit tests (a fake vibe-acp stands in for Mistral Vibe; nothing touches ~/.vibe or ~/.pi), then a
# type check of the Pi entry point when TypeScript is available (`tsc` on PATH, or TSC=/path/to/tsc).
# Needs `pi` installed globally: npm i -g @earendil-works/pi-coding-agent
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
node --test "$ROOT"/tests/*.test.mjs

TSC="${TSC:-$(command -v tsc || true)}"
if [[ -z "$TSC" ]]; then
    echo "Skipping type check: no tsc on PATH (set TSC=/path/to/tsc)."
    exit 0
fi
host="$(npm root -g)/@earendil-works/pi-coding-agent"
[[ -d "$host" ]] || { echo "Cannot locate Pi's installed package at $host" >&2; exit 1; }
modules="$host/node_modules"
config="$(mktemp -d)/tsconfig.json"
cat > "$config" <<JSON
{
  "compilerOptions": {
    "target": "es2023", "module": "nodenext", "moduleResolution": "nodenext", "strict": true, "noEmit": true,
    "skipLibCheck": true, "allowImportingTsExtensions": true, "types": ["node"], "typeRoots": ["$modules/@types"],
    "paths": {
      "@earendil-works/pi-coding-agent": ["$host/dist/index.d.ts"],
      "@earendil-works/pi-tui": ["$modules/@earendil-works/pi-tui/dist/index.d.ts"],
      "@earendil-works/pi-ai": ["$modules/@earendil-works/pi-ai/dist/index.d.ts"],
      "@earendil-works/pi-ai/providers/all": ["$modules/@earendil-works/pi-ai/dist/providers/all.d.ts"],
      "typebox": ["$modules/typebox"]
    }
  },
  "files": ["$ROOT/index.ts"]
}
JSON
echo "Type-checking index.ts with $("$TSC" --version)"
"$TSC" -p "$config"
