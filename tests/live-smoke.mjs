#!/usr/bin/env node
// Opt-in live smoke test and latency probe against the real vibe-acp.
//
//   MISTRAL_VIBE_LIVE=1 node tests/live-smoke.mjs [--model mistral-5-0-nano] [--thinking low]
//
// Four one-word prompts: a cold first turn, a prewarmed first turn, a warm second turn, and a turn in
// a new core that resumes the session from its persisted resume point (a host restart). Then a
// host-tools check: Vibe is asked to read a file, the read must reach the host as a bridged tool call,
// and Vibe's session journals must hold no `runtime_builtin` call (its own tools never ran).
// It never writes to ~/.vibe: top-level files are copied into a private temp source home (the core
// then stages its own home from that copy). The copy and temp cwd are removed when the script
// completes or reports an error. The model is checked before anything is copied. Not part of
// test.sh; tests/live-smoke.test.mjs covers its cleanup and evidence checks without a model.
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { core, host } from "./helpers.mjs";

const tokens = ({ input, output, cacheRead }) => ({ input, output, cacheRead });
const user = (content) => ({ role: "user", content, timestamp: Date.now() });

async function timedTurn(vibe, model, thinking, messages, key) {
  const started = performance.now();
  let first;
  let last;
  for await (const event of vibe.streamSimple(model, { messages }, { sessionId: key, reasoning: thinking })) {
    if (first === undefined && (event.type === "text_delta" || event.type === "thinking_delta")) first = performance.now() - started;
    last = event;
  }
  if (last?.type !== "done") throw new Error(`Vibe did not complete the ${key} smoke turn`);
  return { first: Math.round(first ?? NaN), total: Math.round(performance.now() - started), message: last.message };
}

/** Count builtin intents only when the smoke session's full journal is still present. */
export function countBuiltins(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if (error?.code === "ENOENT") return { count: 0, journals: 0 };
    throw error;
  }
  const files = entries.filter((entry) => entry.isFile() && /^\d{16}\.jsonl$/.test(entry.name)).map((entry) => entry.name).sort();
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let count = 0;
  let journals = 0;
  let sequence = 1;
  for (const name of files) {
    if (Number(name.slice(0, -6)) !== sequence) throw new Error("incomplete Vibe journal: missing records");
    const bytes = readFileSync(join(dir, name));
    if (bytes.length === 0) continue;
    if (bytes.at(-1) !== 10) throw new Error("incomplete Vibe journal: unterminated record");
    let text;
    try { text = utf8.decode(bytes); }
    catch { throw new Error(`invalid UTF-8 in Vibe journal ${name}`); }
    let sawModelCall = false;
    for (const [index, line] of text.slice(0, -1).split("\n").entries()) {
      const invalid = () => new Error(`invalid Vibe journal record in ${name}:${index + 1}`);
      let record;
      try { record = JSON.parse(line); } catch { throw invalid(); }
      if (record?.sequence !== sequence++ || typeof record.type !== "string" || !record.type.trim()) throw invalid();
      if (record.type === "action_intent") {
        const type = record.payload?.request?.type;
        if (typeof type !== "string" || !type.trim()) throw invalid();
        if (type === "runtime_builtin_tool_call") count++;
        if (type === "llm_call") sawModelCall = true;
      }
    }
    if (sawModelCall) journals++;
  }
  return { count, journals };
}

/** Never use a model-supplied path for filesystem access. */
export function runFixtureTool(call, fixture) {
  if (call.name !== "read") return { text: "Unknown tool", isError: true };
  if (call.arguments?.path !== fixture) return { text: "The read tool only accepts the smoke fixture path", isError: true };
  try {
    return { text: readFileSync(fixture, "utf8"), isError: false };
  } catch {
    return { text: "Could not read the smoke fixture", isError: true };
  }
}

export async function runHostTools(timed, messages, fixture, word) {
  const bridgedCalls = [];
  let pendingReads = 0;
  for (let step = 0; step < 3; step++) {
    const { message } = await timed(messages);
    for (let i = 0; i < pendingReads; i++) bridgedCalls.push("read");
    pendingReads = 0;
    messages.push(message);
    const asked = message.content.filter((block) => block.type === "toolCall");
    if (asked.length === 0) {
      const reply = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      return { bridgedCalls, answered: bridgedCalls.length > 0 && message.stopReason === "stop" && reply.trim() === word };
    }
    if (step === 2) break; // There is no next turn to receive these results.
    for (const call of asked) {
      const { text, isError } = runFixtureTool(call, fixture);
      if (!isError) pendingReads++;
      messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError, timestamp: Date.now() });
    }
  }
  return { bridgedCalls, answered: false };
}

export function checkHostTools({ bridgedCalls, journals, runtimeBuiltinCalls, answered }) {
  if (!bridgedCalls.includes("read")) throw new Error("no successful fixture read reached the host as a tool call");
  if (journals === 0) throw new Error("no Vibe session journal with a model call was found, so nothing shows that Vibe's own tools never ran");
  if (runtimeBuiltinCalls !== 0) throw new Error(`Vibe ran or tried ${runtimeBuiltinCalls} of its own tools (runtime_builtin)`);
  if (!answered) throw new Error("Vibe's final reply did not give the secret word from the file");
}

export async function main(argv = process.argv) {
  if (process.env.MISTRAL_VIBE_LIVE !== "1") {
    console.log("Set MISTRAL_VIBE_LIVE=1 to run the live smoke test (it sends four tiny prompts).");
    return 0;
  }
  const opt = (name, fallback) => {
    const index = argv.indexOf(name);
    return index > 0 ? argv[index + 1] : fallback;
  };
  const modelId = opt("--model", "mistral-5-0-nano");
  const thinking = opt("--thinking", "low");
  const real = process.env.VIBE_HOME || join(homedir(), ".vibe");
  // Checked against the real home's public catalog (read only) before any file is copied.
  const info = (core.readVibeCatalog(real) ?? []).find((m) => m.id === modelId);
  if (!info) {
    console.error(`Model ${modelId} is not in Vibe's model catalog cache.`);
    return 1;
  }
  const model = core.toHostModel(info, "mistral-vibe");
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-live-"));
  const started = process.cwd();
  try {
    return await run({ root, real, model, modelId, thinking });
  } finally {
    try { process.chdir(started); }
    finally {
      core.removeTree(root);
      if (existsSync(root)) throw new Error("Could not remove the private Vibe smoke directory");
    }
  }
}

async function run({ root, real, model, modelId, thinking }) {
  const source = join(root, "vibe-source");
  const cwd = join(root, "cwd");
  mkdirSync(source, { mode: 0o700 });
  mkdirSync(cwd);
  for (const name of readdirSync(real)) {
    const from = join(real, name);
    if (statSync(from).isFile() && !name.endsWith(".lock")) copyFileSync(from, join(source, name));
  }
  process.chdir(cwd);
  const env = { ...process.env, VIBE_HOME: source, MISTRAL_VIBE_CACHE_DIR: join(root, "cache") };
  const timed = (vibe, messages, key) => timedTurn(vibe, model, thinking, messages, key);
  const results = {};
  let transcript = [];
  let point;
  const turns = [];
  const debug = (event, data) => { if (event === "turn") turns.push(data?.path); };
  const create = (options = {}) => core.createVibeCore(host, {
    env, persistHints: false, debug,
    onWarning: () => console.warn("Vibe reported a configuration warning during smoke"),
    ...options,
  });
  // 1. Cold: no prewarm, no spare.
  {
    const vibe = create({ spare: false });
    try {
      const t = await timed(vibe, [user("Reply with exactly one word: ready")], "cold");
      results.cold = { firstTokenMs: t.first, totalMs: t.total, usage: tokens(t.message.usage) };
    } finally { await vibe.close(); }
  }
  // 2. Prewarmed first turn, then 3. a warm second turn on the same session.
  {
    const vibe = create();
    try {
      const warmStart = performance.now();
      await vibe.prewarm({ model, reasoning: thinking, key: "warm" });
      results.prewarmMs = Math.round(performance.now() - warmStart);
      const first = [user("Reply with exactly one word: ready")];
      const t1 = await timed(vibe, first, "warm");
      results.warm = { firstTokenMs: t1.first, totalMs: t1.total, usage: tokens(t1.message.usage) };
      const t2 = await timed(vibe, [...first, t1.message, user("Reply with exactly one word: again")], "warm");
      results.secondTurn = { firstTokenMs: t2.first, totalMs: t2.total, usage: tokens(t2.message.usage) };
      results.stats = vibe.pool.stats;
      transcript = [...first, t1.message, user("Reply with exactly one word: again"), t2.message];
      point = vibe.pool.resumePoint("warm");
    } finally { await vibe.close(); }
  }
  // 4. A new core (a host restart) resumes that Vibe session from the persisted point: no replay.
  {
    const vibe = create({ spare: false });
    try {
      if (point) vibe.pool.seed("warm", point);
      const t3 = await timed(vibe, [...transcript, user("Reply with exactly one word: resumed")], "warm");
      results.resumedTurn = { firstTokenMs: t3.first, totalMs: t3.total, usage: tokens(t3.message.usage), replays: vibe.pool.stats.replays };
    } finally { await vibe.close(); }
  }
  // 5. Host tools only: a file read arrives as a bridged tool call, and Vibe's own tools never ran.
  {
    const fixture = join(cwd, "note.txt");
    const word = randomBytes(4).toString("hex");
    writeFileSync(fixture, `The secret word is ${word}.\n`);
    const sessionsDir = join(root, "host-tools-sessions");
    const vibe = create({ spare: false, sessionsDir });
    const readTool = { name: "read", description: "Read the smoke fixture. Args: path.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
    const messages = [
      { role: "system", content: "Use the host tools.", timestamp: Date.now(), toolsAdded: [readTool] },
      user(`Read the file ${fixture} with the read tool and reply with the secret word only.`),
    ];
    let outcome;
    let sessionId;
    try {
      outcome = await runHostTools((input) => timed(vibe, input, "tools"), messages, fixture, word);
      sessionId = vibe.pool.resumePoint("tools")?.sessionId;
    } finally { await vibe.close(); }
    if (!sessionId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId) || vibe.pool.stats.sessionsNew !== 1 || vibe.pool.stats.sessionsLoaded !== 0 || vibe.pool.stats.replays !== 0) {
      throw new Error("The host-tools check did not run in one verifiable Vibe session");
    }
    const journal = countBuiltins(join(sessionsDir, "unified", sessionId, "journal"));
    results.hostTools = { ...outcome, journals: journal.journals, runtimeBuiltinCalls: journal.count };
    checkHostTools(results.hostTools);
  }
  results.paths = turns;
  results.model = modelId;
  results.thinking = core.resolveThinking(model, thinking);
  console.log(JSON.stringify(results, null, 2));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // An exit code, not process.exit: the cleanup in main's finally has already run.
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Error ? error.message : "Live smoke failed");
    process.exitCode = 1;
  });
}
