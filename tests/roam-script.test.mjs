// tests/roam.sh in CI: a missing Pi Roam runtime or tsc fails under ROAM_STRICT=1 instead of skipping,
// and the workflow runs it that way.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extDir } from "./helpers.mjs";

const script = join(extDir, "tests", "roam.sh");

function run(t, env) {
  const empty = mkdtempSync(join(tmpdir(), "mistral-vibe-roam-sh-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  return spawnSync("bash", [script], { env: { ...process.env, PI_ROAM_MODULES: empty, ...env }, encoding: "utf8", timeout: 60_000 });
}

test("roam.sh: a missing Pi Roam runtime skips locally but fails under ROAM_STRICT=1", (t) => {
  const local = run(t, { ROAM_STRICT: "0" });
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /skipping Roam checks/);
  const strict = run(t, { ROAM_STRICT: "1" });
  assert.equal(strict.status, 1, strict.stdout);
  assert.match(strict.stderr, /Pi Roam runtime not found/);
});

test("CI runs roam.sh strictly against the npm-installed development dependency", () => {
  const ci = readFileSync(join(extDir, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /run: tests\/roam\.sh/);
  assert.match(ci, /ROAM_STRICT: "1"/);
  assert.match(ci, /PI_ROAM_MODULES: node_modules/);
  assert.match(ci, /npm install/);
});
