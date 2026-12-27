// Warm path: prewarm, spare process, idle reap with resume, background account check, no fixed sleeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, collect, core, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const until = async (check, ms = 10000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("prewarm creates and configures a session before the first turn; the turn adopts it", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "150" });
  const vibe = makeCore(t, box, { spare: false });
  const m = model("fake-two", ["low", "high", "max"]);
  await vibe.prewarm({ model: m, reasoning: "max", tools: [tool("read")] });
  assert.equal(box.events("sessionNew").length, 1);
  assert.deepEqual(box.events("config").map((e) => [e.id, e.value]), [["model", "fake-two"], ["thinking", "max"]]);
  assert.deepEqual(box.events("listed")[0].tools.slice(0, 1), ["read"], "the prewarmed session already lists host tools");
  const started = Date.now();
  const first = await call(vibe, m, [system("sys", [tool("read")]), user("hi")], { reasoning: "max" });
  const elapsed = Date.now() - started;
  assert.match(textOf(first.message), /reply 1: hi/);
  assert.equal(box.events("initialize").length, 1, "no second process for the first turn");
  assert.equal(box.events("sessionNew").length, 1, "no session/new on the critical path");
  assert.equal(box.events("config").length, 2, "no config writes on the critical path");
  assert.ok(elapsed < 150, `first turn took ${elapsed} ms, less than one start-up`);
});

test("a turn adopts a spare only after its in-flight model change finishes", async (t) => {
  const box = sandbox(t, { FAKE_CONFIG_DELAY_MS: "250" });
  const vibe = makeCore(t, box, { spare: false });
  await vibe.prewarm({ model: model() });
  const switching = vibe.prewarm({ model: model("fake-two") });
  await until(() => box.events("config").some((e) => e.value === "fake-two"));

  await call(vibe, model(), [user("hi")]);
  await switching;

  assert.equal(box.events("prompt")[0].model, "fake-one");
  assert.equal(box.events("sessionNew").length, 1, "the turn still reused the spare");
});

test("a spare process is ready after the first turn, so a second conversation skips start-up", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  await call(vibe, m, [user("one")], { sessionId: "a" });
  await until(() => vibe.pool.processCount === 2);
  await until(() => box.events("sessionNew").length === 2);
  await call(vibe, m, [user("two")], { sessionId: "b" });
  assert.equal(box.events("initialize").length, 2, "conversation b used the spare");
  await until(() => vibe.pool.processCount === 3);
});

test("the account is checked once per process in the background, never per turn", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const a = user("one");
  const r1 = await call(vibe, m, [a]);
  const b = user("two");
  const r2 = await call(vibe, m, [a, r1.message, b]);
  await call(vibe, m, [a, r1.message, b, r2.message, user("three")]);
  assert.equal(box.events("initialize").length, 1);
  assert.equal(box.events("auth").length, 1, "one process, three turns, one account check");
});

test("a signed-out account fails the turn with a sign-in hint", async (t) => {
  const box = sandbox(t, { FAKE_SIGNED_OUT: "1" });
  const vibe = makeCore(t, box, { spare: false });
  await vibe.prewarm({});
  await new Promise((r) => setTimeout(r, 50));
  const events = [];
  for await (const e of vibe.streamSimple(model(), { messages: [user("hi")] }, { sessionId: "s1" })) events.push(e);
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).error.errorMessage, /not signed in/);
});

test("an idle conversation is reaped and resumed with session/resume, without a replay", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { idleMs: 80, spare: false });
  const m = model();
  const a = user("first");
  const r1 = await call(vibe, m, [system("sys"), a]);
  await until(() => vibe.pool.stats.reaped === 1, 2000);
  assert.equal(vibe.pool.processCount, 0, "the process is gone");
  const r2 = await call(vibe, m, [system("sys"), a, r1.message, user("second")]);
  assert.match(textOf(r2.message), /second/);
  assert.equal(box.events("sessionResume").length, 1);
  assert.equal(vibe.pool.stats.replays, 0);
  const last = box.events("prompt").at(-1).text;
  assert.doesNotMatch(last, /conversation_so_far/, "only the new message is sent");
});

test("parked tool calls return without a fixed collection sleep", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read")]);
  const input = user("USE_TOOL:read");
  await call(vibe, m, [sys, user("warm up")]);
  const timings = [];
  let messages = [sys, user("warm up")];
  for (let i = 0; i < 5; i++) {
    const prompt = user(`USE_TOOL:read ${i}`);
    const started = performance.now();
    const parked = await call(vibe, m, [...messages, prompt]);
    timings.push(performance.now() - started);
    const [c] = toolCalls(parked.message);
    const done = await call(vibe, m, [...messages, prompt, parked.message, result(c, "x")]);
    messages = [...messages, prompt, parked.message, result(c, "x"), done.message];
  }
  timings.sort((x, y) => x - y);
  assert.ok(timings[2] < 100, `median park latency ${timings[2].toFixed(1)} ms`);
  void input;
});

test("parallel tool calls in one Vibe step come back as one host turn", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  const m = model();
  const sys = system("sys", [tool("read"), tool("grep")]);
  const input = user("USE_TOOLS:read,grep");
  const parked = await call(vibe, m, [sys, input]);
  const calls = toolCalls(parked.message);
  assert.deepEqual(calls.map((c) => c.name).sort(), ["grep", "read"]);
  const done = await call(vibe, m, [sys, input, parked.message, ...calls.map((c) => result(c, `${c.name}-ok`))]);
  assert.match(textOf(done.message), /tool-results:(read-ok\|grep-ok|grep-ok\|read-ok)/);
});

test("closing the core stops every process", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  await call(vibe, model(), [user("hi")]);
  await vibe.close();
  assert.equal(vibe.pool.processCount, 0);
});

test("closing during start-up spawns nothing later and leaves no temp folders", async (t) => {
  const box = sandbox(t);
  const temp = join(box.root, "tmp");
  mkdirSync(temp);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = temp; // the pool's staged home and cwd folders land here
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  const vibe = makeCore(t, box);
  const warming = vibe.prewarm({ model: model() });
  await vibe.close();
  assert.deepEqual(readdirSync(temp), [], "close joins cleanup even when the bridge is still binding");
  await warming;
  assert.equal(box.events("initialize").length, 0, "no vibe-acp started after close");
  assert.equal(vibe.pool.processCount, 0);
  assert.deepEqual(readdirSync(temp), []);
  // A turn after close fails cleanly instead of staging a new home.
  const events = await collect(vibe.streamSimple(model(), { messages: [user("hi")] }, { sessionId: "late" }));
  assert.equal(events.at(-1).type, "error");
  assert.deepEqual(readdirSync(temp), []);
});

// MC-002: an older warm-up that completes after a newer spare was installed must not touch the newer one.
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const fakeProc = (name) => ({ name, dead: false, direct: false, cwd: join("/nonexistent-mistral-vibe", name), conn: { close: async () => {} }, bridge: { close: async () => {} } });

for (const outcome of ["fails", "succeeds"]) {
  test(`an older warm-up that ${outcome} after a newer spare started leaves the newer spare tracked`, async (t) => {
    const pool = new core.VibePool({ spare: true, spareDelayMs: 0, env: { ...process.env, MISTRAL_VIBE_SPARE: "1" } });
    t.after(() => pool.close());
    const starts = [];
    pool.makeWarm = () => { const d = deferred(); starts.push(d); return d.promise; };
    pool.startProc = async () => fakeProc("fresh");
    void pool.prewarm();
    const taking = pool.takeWarm(); // a turn takes warm-up P while it is still starting
    void pool.prewarm(); // replacement R enters the slot
    assert.equal(starts.length, 2);
    const p = fakeProc("P");
    if (outcome === "fails") starts[0].reject(new Error("P failed"));
    else starts[0].resolve(p);
    const taken = await taking;
    assert.equal(taken.name, outcome === "fails" ? "fresh" : "P");
    assert.ok(pool.warm, "R is still the warm slot");
    assert.equal(pool.warmValue, undefined, "P is not recorded as the spare");
    const r = fakeProc("R");
    starts[1].resolve(r);
    await pool.warm;
    assert.equal(pool.warmValue, r);
    await pool.prewarm();
    assert.equal(starts.length, 2, "another prewarm reuses R instead of spawning");
  });
}

// DM-04: the core owns the warm-hint fallback; an explicit empty tool set stays "no tools".
for (const [label, hints, tools, expected] of [
  ["persisted tool hints are used when prewarm gets no tools", { tools: [tool("hinted_read")] }, undefined, ["hinted_read"]],
  ["no hints and no tools prewarm with no host tools", undefined, undefined, []],
  ["an explicit empty tool set is not replaced by hints", { tools: [tool("hinted_read")] }, [], []],
]) {
  test(`prewarm: ${label}`, async (t) => {
    const box = sandbox(t);
    if (hints) {
      mkdirSync(box.env.MISTRAL_VIBE_CACHE_DIR, { recursive: true });
      writeFileSync(join(box.env.MISTRAL_VIBE_CACHE_DIR, "warm.json"), JSON.stringify(hints));
    }
    const vibe = makeCore(t, box, { spare: false });
    await vibe.prewarm({ model: model(), reasoning: "low", ...(tools ? { tools } : {}) });
    const listed = box.events("listed")[0].tools.filter((name) => !["call_tool", "bridge_poll_result"].includes(name));
    assert.deepEqual(listed, expected);
  });
}

// A burst: several conversations start at once (a batch of subagents). Each gets its own process.
const burst = async (vibe, m, keys) => {
  const timed = keys.map(async (key) => {
    const started = Date.now();
    await call(vibe, m, [user(key)], { sessionId: key });
    return Date.now() - started;
  });
  return Promise.all(timed);
};

test("after a burst of cold starts, the pool keeps that many extra spares, so the next burst starts warm", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "300" });
  const vibe = makeCore(t, box);
  const m = model();
  await vibe.prewarm({ model: m });
  const first = await burst(vibe, m, ["a", "b", "c"]);
  assert.equal(first.filter((ms) => ms >= 300).length, 2, `one turn took the spare and two waited for a start-up: ${first}`);
  await until(() => vibe.pool.extraSpares === 2 && box.events("sessionNew").length >= 6);
  const second = await burst(vibe, m, ["d", "e", "f"]);
  assert.ok(second.every((ms) => ms < 300), `every turn of the second burst started warm: ${second}`);
});

test("extra spares stay within MISTRAL_VIBE_SPARES, and 1 keeps only the usual spare", async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_SPARES: "2" });
  const vibe = makeCore(t, box);
  const m = model();
  await burst(vibe, m, ["a", "b", "c", "d"]);
  await until(() => vibe.pool.extraSpares === 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(vibe.pool.extraSpares, 1, "capped at one extra beyond the usual spare");

  const single = sandbox(t, { MISTRAL_VIBE_SPARES: "1" });
  const plain = makeCore(t, single);
  await burst(plain, m, ["a", "b", "c"]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(plain.pool.extraSpares, 0);
});

test("extra spares unused for a while are stopped, and the spare switch turns them off too", async (t) => {
  const box = sandbox(t);
  // Long enough for both extras to start on a slow CI machine, short enough to watch them go.
  const vibe = makeCore(t, box, { extraIdleMs: 1500 });
  const m = model();
  await burst(vibe, m, ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2);
  await until(() => vibe.pool.extraSpares === 0, 10000);

  const off = sandbox(t);
  const noSpare = makeCore(t, off, { spare: false });
  await burst(noSpare, m, ["a", "b", "c"]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(noSpare.pool.extraSpares, 0);
});

test("a ready extra is taken before a usual spare that is still starting", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "800" });
  const vibe = makeCore(t, box);
  const m = model();
  await burst(vibe, m, ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2 && vibe.pool["extras"].every((extra) => extra.value) && vibe.pool["warmValue"], 15000);
  // This conversation takes the usual spare; its replacement now takes 800 ms to start.
  await call(vibe, m, [user("d")], { sessionId: "d" });
  const started = Date.now();
  await call(vibe, m, [user("e")], { sessionId: "e" });
  assert.ok(Date.now() - started < 600, `took ${Date.now() - started} ms; a ready extra was idle`);
});

test("conversations that take the usual spare don't keep unused extras alive", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { extraIdleMs: 400 });
  const m = model();
  await burst(vibe, m, ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2);
  const since = Date.now();
  for (const key of ["d", "e", "f", "g"]) {
    await until(() => vibe.pool.processCount >= 1);
    await call(vibe, m, [user(key)], { sessionId: key });
    await new Promise((r) => setTimeout(r, 120));
  }
  await until(() => vibe.pool.extraSpares === 0, 3000);
  assert.ok(Date.now() - since < 1500, "extras expired on their own schedule");
});

test("an extra spare that dies is replaced, not handed out", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box);
  const m = model();
  await burst(vibe, m, ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2 && vibe.pool["extras"].every((extra) => extra.value));
  const victim = vibe.pool["extras"][0].value;
  (victim.proc ?? victim).conn.child.kill("SIGKILL");
  await until(() => vibe.pool["extras"].length === 2 && vibe.pool["extras"].every((extra) => extra.value && (extra.value.proc ?? extra.value) !== (victim.proc ?? victim)));
});

test("extra spares follow a model switch, so the next burst needs no config change", async (t) => {
  const box = sandbox(t, { FAKE_CONFIG_DELAY_MS: "300" });
  const vibe = makeCore(t, box);
  await burst(vibe, model(), ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2 && vibe.pool["extras"].every((extra) => extra.value));
  await vibe.prewarm({ model: model("fake-two") });
  await until(() => vibe.pool["extras"].every((extra) => extra.value?.applied?.model === "fake-two"));
  const second = await burst(vibe, model("fake-two"), ["d", "e", "f"]);
  assert.ok(second.every((ms) => ms < 300), `no start paid a model change: ${second}`);
});

test("extras still starting during a model switch come up on the new model", async (t) => {
  const box = sandbox(t, { FAKE_INIT_DELAY_MS: "400", FAKE_CONFIG_DELAY_MS: "200" });
  const vibe = makeCore(t, box);
  await burst(vibe, model(), ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2);
  // Switch while the extras are still starting on the old model.
  await vibe.prewarm({ model: model("fake-two") });
  await until(() => vibe.pool["extras"].length === 2 && vibe.pool["extras"].every((extra) => extra.value?.applied?.model === "fake-two"), 10000);
});

test("two quick model switches leave the extras on the latest model", async (t) => {
  const box = sandbox(t, { FAKE_CONFIG_DELAY_MS: "200" });
  const vibe = makeCore(t, box);
  await burst(vibe, model(), ["a", "b", "c"]);
  await until(() => vibe.pool.extraSpares === 2 && vibe.pool["extras"].every((extra) => extra.value));
  void vibe.prewarm({ model: model("fake-two") });
  await new Promise((r) => setTimeout(r, 50));
  // Back to the first model while the extras are still switching to fake-two.
  await vibe.prewarm({ model: model() });
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(vibe.pool["extras"].every((extra) => extra.value?.applied?.model === "fake-one"), "every extra is back on fake-one");
});
