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
// then stages its own home from that copy), the cwd is a temp folder, and both are removed on every
// exit path (the model is checked before anything is copied). Nothing secret is printed. Not part of
// test.sh; tests/live-smoke.test.mjs covers its cleanup and evidence checks without a model.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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
  if (last?.type !== "done") throw new Error(`turn failed: ${last?.error?.errorMessage ?? last?.type}`);
  return { first: Math.round(first ?? NaN), total: Math.round(performance.now() - started), message: last.message };
}

/**
 * `runtime_builtin_tool_call` records in Vibe's session journals under `dir`, and how many journals
 * were read. Only a missing `dir` counts as "no sessions"; any other read failure throws.
 */
export function countBuiltins(dir) {
  let count = 0;
  let journals = 0;
  const walk = (path) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      const info = statSync(child);
      if (info.isDirectory()) walk(child);
      else if (name.endsWith(".jsonl") && relative(dir, child).includes("journal")) {
        count += readFileSync(child, "utf8").split('"type":"runtime_builtin_tool_call"').length - 1;
        journals++;
      }
    }
  };
  try {
    walk(dir);
  } catch (error) {
    if (!(error?.code === "ENOENT" && error.path === dir)) throw error;
  }
  return { count, journals };
}

/** The host-tools check: the read reached the host, a journal shows no Vibe tool ran, and the answer is right. */
export function checkHostTools({ bridgedCalls, journals, runtimeBuiltinCalls, answered }) {
  if (!bridgedCalls.includes("read")) throw new Error(`the read did not reach the host as a tool call: ${JSON.stringify(bridgedCalls)}`);
  if (journals === 0) throw new Error("no Vibe session journal was found, so nothing shows that Vibe's own tools never ran");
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
    process.chdir(started);
    core.removeTree(root);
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
  // 1. Cold: no prewarm, no spare.
  {
    const vibe = core.createVibeCore(host, { env, spare: false, persistHints: false, debug });
    try {
      const t = await timed(vibe, [user("Reply with exactly one word: ready")], "cold");
      results.cold = { firstTokenMs: t.first, totalMs: t.total, usage: tokens(t.message.usage) };
    } finally { await vibe.close(); }
  }
  // 2. Prewarmed first turn, then 3. a warm second turn on the same session.
  {
    const vibe = core.createVibeCore(host, { env, persistHints: false, debug });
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
    const vibe = core.createVibeCore(host, { env, spare: false, persistHints: false, debug });
    try {
      if (point) vibe.pool.seed("warm", point);
      const t3 = await timed(vibe, [...transcript, user("Reply with exactly one word: resumed")], "warm");
      results.resumedTurn = { firstTokenMs: t3.first, totalMs: t3.total, usage: tokens(t3.message.usage), replays: vibe.pool.stats.replays };
    } finally { await vibe.close(); }
  }
  // 5. Host tools only: a file read arrives as a bridged tool call, and Vibe's own tools never ran.
  {
    writeFileSync(join(cwd, "note.txt"), "The secret word is PELICAN.\n");
    const vibe = core.createVibeCore(host, { env, spare: false, persistHints: false, debug });
    const readTool = { name: "read", description: "Read a text file. Args: path.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
    const messages = [
      { role: "system", content: "Use the host tools.", timestamp: Date.now(), toolsAdded: [readTool] },
      user(`Read the file ${join(cwd, "note.txt")} with the read tool and reply with the secret word only.`),
    ];
    try {
      let calls = [];
      let reply = "";
      for (let step = 0; step < 3; step++) {
        const t = await timed(vibe, messages, "tools");
        messages.push(t.message);
        const asked = t.message.content.filter((b) => b.type === "toolCall");
        calls = calls.concat(asked.map((c) => c.name));
        reply = t.message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
        if (asked.length === 0) break;
        for (const c of asked) {
          let text = `Unknown tool ${c.name}`;
          if (c.name === "read") { try { text = readFileSync(String(c.arguments.path), "utf8"); } catch (error) { text = String(error); } }
          messages.push({ role: "toolResult", toolCallId: c.id, toolName: c.name, content: [{ type: "text", text }], isError: false, timestamp: Date.now() });
        }
      }
      // Closed first, so no Vibe process is still writing its journal.
      await vibe.close();
      const journal = countBuiltins(join(root, "cache", "sessions"));
      results.hostTools = { bridgedCalls: calls, journals: journal.journals, runtimeBuiltinCalls: journal.count, answered: /PELICAN/.test(reply) };
      checkHostTools(results.hostTools);
    } finally { await vibe.close(); }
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
    console.error(String(error?.stack ?? error));
    process.exitCode = 1;
  });
}
