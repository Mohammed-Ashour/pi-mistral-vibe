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

test("live smoke: only a successful read of the exact fixture path succeeds", async (t) => {
  const { runFixtureTool } = await smoke();
  const { temp } = scratch(t);
  const fixture = join(temp, "note.txt");
  const other = join(temp, "other.txt");
  writeFileSync(fixture, "Test fixture\n");
  writeFileSync(other, "Other synthetic data\n");
  const read = (path) => runFixtureTool({ name: "read", arguments: { path } }, fixture);

  assert.deepEqual(read(fixture), { text: "Test fixture\n", isError: false });
  const refused = { text: "The read tool only accepts the smoke fixture path", isError: true };
  assert.deepEqual(read(other), refused);
  assert.deepEqual(read([fixture]), refused);
  assert.deepEqual(read(undefined), refused);
  assert.equal(runFixtureTool({ name: "other", arguments: { path: fixture } }, fixture).isError, true);

  rmSync(fixture);
  assert.deepEqual(read(fixture), { text: "Could not read the smoke fixture", isError: true });
});

test("live smoke: the model must answer after the successful read result is submitted", async (t) => {
  const { runHostTools } = await smoke();
  const fixture = join(scratch(t).temp, "note.txt");
  const word = "synthetic-word";
  writeFileSync(fixture, word);
  const read = { type: "toolCall", name: "read", id: "read-fixture", arguments: { path: fixture } };
  const answer = { type: "text", text: word };
  const response = (stopReason, content) => ({ message: { role: "assistant", stopReason, content } });
  const calls = [];
  const outcome = await runHostTools(async (messages) => {
    calls.push(messages.length);
    if (calls.length === 1) return response("toolUse", [read]);
    assert.equal(messages.at(-1)?.content[0]?.text, word);
    return response("stop", [answer]);
  }, [], fixture, word);
  assert.deepEqual(outcome, { bridgedCalls: ["read"], answered: true });

  const budgetExhausted = await runHostTools(async (messages) => response("toolUse",
    messages.length < 4 ? [{ ...read, arguments: {} }] : [read, answer]), [], fixture, word);
  assert.deepEqual(budgetExhausted, { bridgedCalls: [], answered: false });
});

const segment = (sequence) => `${String(sequence).padStart(16, "0")}.jsonl`;
const record = (sequence, type, payload) => JSON.stringify({ sequence, type, payload }) + "\n";
const modelCall = (sequence) => record(sequence, "action_intent", { kind: "completion", request: { type: "llm_call" } });

function sessionJournal(t) {
  const sessions = join(scratch(t).root, "host-tools-sessions");
  const session = join(sessions, "unified", "session-1");
  return { sessions, session, journal: join(session, "journal") };
}

test("live smoke: only actual journal segments with a model call supply evidence", async (t) => {
  const { countBuiltins } = await smoke();
  const { session, journal } = sessionJournal(t);
  assert.deepEqual(countBuiltins(journal), { count: 0, journals: 0 });

  mkdirSync(journal, { recursive: true });
  const other = join(session, "not-a-journal");
  mkdirSync(other);
  writeFileSync(join(other, segment(1)), modelCall(1));
  writeFileSync(join(journal, "export.jsonl"), modelCall(1));
  writeFileSync(join(journal, segment(1)), record(1, "command_reserved"));
  assert.deepEqual(countBuiltins(journal), { count: 0, journals: 0 });

  writeFileSync(join(journal, segment(2)), modelCall(2));
  assert.deepEqual(countBuiltins(journal), { count: 0, journals: 1 });
});

test("live smoke: a pruned segment or an uncommitted record cannot supply evidence", async (t) => {
  const { countBuiltins } = await smoke();
  const { journal } = sessionJournal(t);
  mkdirSync(journal, { recursive: true });
  writeFileSync(join(journal, segment(2)), modelCall(2));
  assert.throws(() => countBuiltins(journal), /missing records/);

  writeFileSync(join(journal, segment(1)), modelCall(1).trimEnd());
  assert.throws(() => countBuiltins(journal), /unterminated record/);
});

test("live smoke: builtin tool intents are counted by the parsed request type", async (t) => {
  const { countBuiltins } = await smoke();
  const { journal } = sessionJournal(t);
  mkdirSync(journal, { recursive: true });
  writeFileSync(join(journal, segment(1)), modelCall(1) + record(2, "projection_delta", { type: "runtime_builtin_tool_call" }));
  writeFileSync(join(journal, segment(3)),
    '{ "sequence": 3, "type": "action_intent", "payload": { "kind": "tool", "request": { "type": "runtime_builtin_tool_call" } } }\n' +
    record(4, "action_intent", { kind: "tool", request: { type: "provided_tool_call", call: { name: "runtime_builtin_tool_call" } } }));
  assert.deepEqual(countBuiltins(journal), { count: 1, journals: 1 });
});

test("live smoke: malformed journal records fail even when there is model-call evidence", async (t) => {
  const { countBuiltins } = await smoke();
  const { journal } = sessionJournal(t);
  mkdirSync(journal, { recursive: true });
  const file = join(journal, segment(1));
  for (const bad of ['{"type":', "null", "{}", '{"sequence":2,"type":"action_intent","payload":{"request":{}}}']) {
    writeFileSync(file, modelCall(1) + bad + "\n");
    assert.throws(() => countBuiltins(journal), /invalid Vibe journal record.*\.jsonl:2/);
  }
  writeFileSync(file, Buffer.from(modelCall(1) + '{"sequence":2,"type":"projection_delta","payload":"\xff"}\n', "latin1"));
  assert.throws(() => countBuiltins(journal), /invalid UTF-8 in Vibe journal/);
});

test("live smoke: an unreadable journal segment fails the check", { skip: asRoot && "root can read anything" }, async (t) => {
  const { countBuiltins } = await smoke();
  const { journal } = sessionJournal(t);
  mkdirSync(journal, { recursive: true });
  const file = join(journal, segment(1));
  writeFileSync(file, modelCall(1));
  chmodSync(file, 0o000);
  assert.throws(() => countBuiltins(journal), /EACCES/);
});

test("live smoke: the host-tools check needs the bridged read, a journal, no builtins and the right answer", async () => {
  const { checkHostTools } = await smoke();
  const good = { bridgedCalls: ["read"], journals: 1, runtimeBuiltinCalls: 0, answered: true };
  assert.doesNotThrow(() => checkHostTools(good));
  assert.throws(() => checkHostTools({ ...good, bridgedCalls: [] }), /no successful fixture read/);
  assert.throws(() => checkHostTools({ ...good, journals: 0 }), /no Vibe session journal/);
  assert.throws(() => checkHostTools({ ...good, runtimeBuiltinCalls: 1 }), /own tools/);
  assert.throws(() => checkHostTools({ ...good, answered: false }), /secret word/);
});
