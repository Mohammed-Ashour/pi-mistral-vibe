#!/bin/bash
#
# tests/roam.sh - check and test the Pi Roam plugin against the installed Pi Roam app, or against
# the npm-installed development dependency (CI).
#
# Copies this folder to a temp dir, links the runtime's node_modules there (never into the source
# folder), then runs `pi-roam plugin check`, a type-check, and the Roam tests. Skips with exit 0 when
# Pi Roam or tsc is missing, unless ROAM_STRICT=1 (CI), where a missing prerequisite fails.
#
# Env: PI_ROAM_RUNTIME (default /Applications/Pi Roam.app/Contents/Resources/runtime, with its Node),
#      PI_ROAM_MODULES (a node_modules holding @earendil-works/pi-roam, e.g. after `npm install`;
#      used with NODE, default `node` on PATH, instead of the app), TSC, ROAM_STRICT.

set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
STRICT="${ROAM_STRICT:-0}"
missing() {
    if [[ "$STRICT" == 1 ]]; then echo "$1 (ROAM_STRICT=1)" >&2; exit 1; fi
    echo "$1; skipping Roam checks."
    exit 0
}
if [[ -n "${PI_ROAM_MODULES:-}" ]]; then
    MODULES="$(cd "$PI_ROAM_MODULES" && pwd)"
    NODE="${NODE:-$(command -v node || true)}"
else
    RT="${PI_ROAM_RUNTIME:-/Applications/Pi Roam.app/Contents/Resources/runtime}"
    MODULES="$RT/pi-roam/node_modules"
    NODE="$RT/node/bin/node"
fi
CLI="$MODULES/@earendil-works/pi-roam/dist/pi-roam.js"
[[ -n "$NODE" && -x "$NODE" && -f "$CLI" ]] || missing "Pi Roam runtime not found (node: ${NODE:-none}, CLI: $CLI)"
TSC="${TSC:-$(command -v tsc || true)}"
[[ -n "$TSC" || "$STRICT" != 1 ]] || missing "No tsc for the type-check (set TSC=/path/to/tsc)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/mistral-vibe"
(cd "$SRC" && tar --exclude node_modules -cf - .) | (cd "$WORK/mistral-vibe" && tar -xf -)
ln -s "$MODULES" "$WORK/mistral-vibe/node_modules"
cd "$WORK/mistral-vibe"

echo "== pi-roam plugin check"
"$NODE" "$CLI" plugin check

if [[ -n "$TSC" ]]; then
    echo "== type-check ($("$TSC" --version))"
    "$TSC" -p tsconfig.json
else
    echo "== type-check skipped: no tsc (set TSC=/path/to/tsc)"
fi

echo "== Roam tests ($("$NODE" --version))"
"$NODE" --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register \
    --test --test-timeout=120000 roam/test/*.test.ts
