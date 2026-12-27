// tests/live-smoke.mjs without a model: its temp copy of the Vibe home is removed on every exit path,
// and its host-tools check fails without journal evidence or a correct answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { packageDir } from "./helpers.mjs";

const script = fileURLToPath(new URL("./live-smoke.mjs", import.meta.url));
// Importing must have no side effects (an old version ran, or exited, on import).
const smoke = async () => {
  const exit = process.exit;
  process.exit = (code) => { throw new Error(`live-smoke.mjs called process.exit(${code}) on import`); };
  try { return await import(script); } finally { process.exit = exit; }
};
const asRoot = process.getuid?.() === 0;

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-smoke-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true })); // unreadable files still unlink
  const home = join(root, "home");
  const temp = join(root, "tmp");
  mkdirSync(home);
  mkdirSync(temp);
  writeFileSync(join(home, "config.toml"), 'active_model = "known"\n');
  writeFileSync(join(home, "oidc_tokens.json"), '{"sentinel":"NOT-A-REAL-TOKEN"}');
  const catalog = { a: { stored_at_timestamp: 1, payload: { models: [{ id: "known", label: "Known", parameters: { reasoning: ["low"] } }] } } };
  writeFileSync(join(home, "model_catalog_cache.json"), JSON.stringify(catalog));
  return { root, home, temp };
}

/** Run the script with a fake Vibe home and private TMPDIR; no Vibe binary can be found, so nothing live starts. */
function runScript(box, model) {
  const env = {
    ...process.env, MISTRAL_VIBE_LIVE: "1", VIBE_HOME: box.home, TMPDIR: box.temp, TMP: box.temp, TEMP: box.temp,
    VIBE_ACP_BIN: "/nonexistent/vibe-acp", PATH: "/nonexistent", HOME: box.root, PI_PACKAGE_DIR: packageDir,
  };
  return spawnSync(process.execPath, [script, "--model", model], { env, encoding: "utf8", timeout: 60_000 });
}

test("live smoke: an unknown model exits 1 and leaves no copied Vibe home behind", (t) => {
  const box = scratch(t);
  const run = runScript(box, "no-such-model");
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /not in Vibe's model catalog/);
  assert.deepEqual(readdirSync(box.temp).filter((n) => n.startsWith("mistral-vibe-live-")), []);
});

test("live smoke: a setup failure while copying exits nonzero and removes the temp root", { skip: asRoot && "root can read anything" }, (t) => {
  const box = scratch(t);
  writeFileSync(join(box.home, "unreadable"), "x");
  chmodSync(join(box.home, "unreadable"), 0o000);
  const run = runScript(box, "known");
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /EACCES/);
  assert.deepEqual(readdirSync(box.temp).filter((n) => n.startsWith("mistral-vibe-live-")), [], "the copied credentials are gone");
});

test("live smoke: journal evidence is counted, a missing sessions folder is zero journals, a read failure throws", { skip: asRoot && "root can read anything" }, async (t) => {
  const { countBuiltins } = await smoke();
  const box = scratch(t);
  const sessions = join(box.root, "sessions");
  assert.deepEqual(countBuiltins(sessions), { count: 0, journals: 0 });
  mkdirSync(join(sessions, "s1", "journal"), { recursive: true });
  writeFileSync(join(sessions, "s1", "journal", "a.jsonl"), '{"type":"model_call"}\n');
  assert.deepEqual(countBuiltins(sessions), { count: 0, journals: 1 });
  writeFileSync(join(sessions, "s1", "journal", "b.jsonl"), '{"type":"runtime_builtin_tool_call"}\n{"type":"runtime_builtin_tool_call"}\n');
  assert.deepEqual(countBuiltins(sessions), { count: 2, journals: 2 });
  chmodSync(join(sessions, "s1", "journal", "b.jsonl"), 0o000);
  assert.throws(() => countBuiltins(sessions), /EACCES/);
});

test("live smoke: the host-tools check needs the bridged read, a journal, no builtins and the right answer", async () => {
  const { checkHostTools } = await smoke();
  const good = { bridgedCalls: ["read"], journals: 1, runtimeBuiltinCalls: 0, answered: true };
  assert.doesNotThrow(() => checkHostTools(good));
  assert.throws(() => checkHostTools({ ...good, bridgedCalls: [] }), /did not reach the host/);
  assert.throws(() => checkHostTools({ ...good, journals: 0 }), /no Vibe session journal/);
  assert.throws(() => checkHostTools({ ...good, runtimeBuiltinCalls: 1 }), /own tools/);
  assert.throws(() => checkHostTools({ ...good, answered: false }), /secret word/);
});
