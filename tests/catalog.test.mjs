// Thinking clamp (rounds down), model discovery with the disk cache, the agent profile and staging.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ai, call, core, makeCore, model, sandbox, user } from "./helpers.mjs";

test("missing thinking levels round down to the next supported one, never up", () => {
  const map = core.thinkingLevelMap(["low", "high", "max"]);
  assert.deepEqual(map, { off: null, minimal: null, low: "low", medium: "low", high: "high", xhigh: "high", max: "max" });
  const m = { reasoning: true, thinkingLevelMap: map };
  assert.equal(core.resolveThinking(m, "medium"), "low");
  assert.equal(core.resolveThinking(m, "xhigh"), "high");
  assert.equal(core.resolveThinking(m, "off"), "low", "no off: the lowest level");
  assert.equal(core.resolveThinking(m, undefined), "low");
  const withOff = core.thinkingLevelMap(["none", "high"]);
  assert.equal(withOff.off, "none");
  assert.equal(withOff.medium, "none", "between off and high rounds down to off");
  assert.equal(withOff.max, null, "nothing invented above the highest level");
  assert.equal(core.thinkingLevelMap(["none"]), undefined, "no reasoning levels: not a reasoning model");
});

test("Pi's own clamp keeps a rounded-down level (it treats it as supported)", () => {
  const m = core.toHostModel({ id: "x", name: "x", levels: ["low", "high", "max"] }, "mistral-vibe");
  assert.equal(ai.clampThinkingLevel(m, "medium"), "medium");
  assert.equal(core.resolveThinking(m, ai.clampThinkingLevel(m, "medium")), "low");
});

test("the requested level reaches Vibe rounded down", async (t) => {
  const box = sandbox(t);
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model("fake-two", ["low", "high", "max"]), [user("hi")], { reasoning: "medium" });
  assert.deepEqual(box.events("config").map((e) => [e.id, e.value]), [["model", "fake-two"], ["thinking", "low"]]);
});

const catalog = {
  old: { stored_at_timestamp: 1, payload: { models: [{ id: "stale", label: "Stale", parameters: { reasoning: [] } }] } },
  new: {
    stored_at_timestamp: 2,
    payload: {
      models: [
        { id: "mistral-x", label: "Mistral X", max_context_length: 262144, parameters: { reasoning: ["none", "high"] }, capabilities: { vision: true } },
        { id: "glm-y", label: "GLM Y", max_context_length: 1048576, parameters: { reasoning: ["low", "high", "max"] }, capabilities: { vision: false } },
      ],
    },
  },
};

test("discovery reads Vibe's catalog cache without spawning and caches it on disk", async (t) => {
  const box = sandbox(t);
  writeFileSync(join(box.source, "model_catalog_cache.json"), JSON.stringify(catalog));
  let probes = 0;
  const models = await core.discoverModels({ env: box.env, probe: async () => { probes++; return []; } });
  assert.deepEqual(models.map((m) => m.id), ["mistral-x", "glm-y"]);
  assert.equal(probes, 0);
  const file = core.cacheFile(box.env);
  assert.ok(existsSync(file));
  const host = models.map((m) => core.toHostModel(m, "mistral-vibe"));
  assert.equal(host[0].contextWindow, core.hostContextWindow(262144), "reported below Vibe's window");
  assert.deepEqual(host[1].input, ["text"]);
  assert.equal(host[0].thinkingLevelMap.off, "none");
  // A fresh disk cache wins over the catalog until its TTL.
  writeFileSync(join(box.source, "model_catalog_cache.json"), JSON.stringify({ x: { stored_at_timestamp: 3, payload: { models: [] } } }));
  assert.deepEqual((await core.discoverModels({ env: box.env })).map((m) => m.id), ["mistral-x", "glm-y"]);
  assert.deepEqual(core.knownModels(box.env).map((m) => m.id), ["mistral-x", "glm-y"], "synchronous start-up read");
});

test("discovery probes vibe-acp only when no catalog exists, and keeps the old cache on failure", async (t) => {
  const box = sandbox(t);
  const models = await core.discoverModels({ env: box.env, command: process.execPath, probe: async () => [{ id: "probed", name: "P", levels: ["low"] }] });
  assert.deepEqual(models.map((m) => m.id), ["probed"]);
  const kept = await core.discoverModels({ env: box.env, force: true, command: process.execPath, probe: async () => { throw new Error("offline"); } });
  assert.deepEqual(kept.map((m) => m.id), ["probed"]);
});

test("the real ACP probe reads model choices and thinking values from the agent", async (t) => {
  const box = sandbox(t);
  const { fakeAgent } = await import("./helpers.mjs");
  const models = await core.discoverModels({ env: box.env, force: true, command: process.execPath, args: [fakeAgent] });
  assert.deepEqual(models.map((m) => [m.id, m.levels.join(",")]), [["fake-one", "off,low,high"], ["fake-two", "low,high,max"]]);
});

test("vibe-acp is found through VIBE_ACP_BIN, then PATH, then ~/.local/bin", (t) => {
  const box = sandbox(t);
  // A set VIBE_ACP_BIN that does not exist is "not found", not a fallback to another binary.
  assert.equal(core.findVibeAcp({ VIBE_ACP_BIN: join(box.root, "missing", "vibe-acp"), HOME: box.root, PATH: "" }), undefined);
  const custom = join(box.root, "custom-vibe-acp");
  writeFileSync(custom, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(core.findVibeAcp({ VIBE_ACP_BIN: custom, PATH: "" }), custom);
  const bin = join(box.root, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "vibe-acp"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(core.findVibeAcp({ HOME: box.root, PATH: "" }), join(bin, "vibe-acp"));
  const onPath = join(box.root, "path");
  mkdirSync(onPath);
  writeFileSync(join(onPath, "vibe-acp"), "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(core.findVibeAcp({ HOME: box.root, PATH: onPath }), join(onPath, "vibe-acp"));
  assert.equal(core.findVibeAcp({ HOME: join(box.root, "none"), PATH: "" }), undefined);
  void utimesSync;
});

test("vibe-acp runs on a staged home with the minimal-prompt host-tools profile", async (t) => {
  const box = sandbox(t);
  writeFileSync(join(box.source, "oidc_tokens.json"), "{}");
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [user("hi")]);
  const env = box.events("initialize")[0].env;
  assert.equal(env.VIBE_DEFAULT_AGENT, "pi-bridge");
  assert.notEqual(env.VIBE_HOME, box.source, "never the user's own home");
  const [agentDir] = JSON.parse(env.VIBE_AGENT_PATHS);
  const profile = readFileSync(join(agentDir, "pi-bridge.toml"), "utf8");
  assert.match(profile, /system_prompt_id = "minimal"/);
  assert.match(profile, /enabled_tools = \[\s*"pi_\*"/);
  assert.ok(existsSync(join(env.VIBE_HOME, "oidc_tokens.json")));
  assert.equal(readFileSync(join(box.source, "config.toml"), "utf8"), 'active_model = "fake-one"\n', "the source config is untouched");
  await vibe.close();
  // close() does not wait for Vibe to exit; a detached reaper removes the home (with its copied
  // credentials) as soon as the child is gone.
  const until = Date.now() + 5000;
  while (existsSync(env.VIBE_HOME) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.ok(!existsSync(env.VIBE_HOME), "the staged home is removed once Vibe exits");
});

test("the staged config raises Vibe's compaction threshold for known models", async (t) => {
  const box = sandbox(t);
  writeFileSync(join(box.source, "model_catalog_cache.json"), JSON.stringify(catalog));
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [user("hi")]);
  const staged = box.events("initialize")[0].env.VIBE_HOME;
  const config = readFileSync(join(staged, "config.toml"), "utf8");
  assert.match(config, /\[\[models\]\]\nalias = "mistral-x"\nauto_compact_threshold = 238144/);
  assert.equal(core.maxCompactThreshold(262144), 238144);
});

test("scripts/refresh-models.mjs fills an empty model cache through vibe-acp", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { fakeAgent } = await import("./helpers.mjs");
  const box = sandbox(t, { VIBE_ACP_BIN: fakeAgent });
  const script = join(import.meta.dirname, "..", "scripts", "refresh-models.mjs");
  assert.deepEqual(core.knownModels(box.env), [], "starts with no models anywhere");
  const out = execFileSync(process.execPath, [script], { env: box.env, encoding: "utf8" });
  assert.match(out, /Cached \d+ Vibe models? in /);
  assert.ok(core.knownModels(box.env).length > 0, "the cache now lists models");
});

test("scripts/refresh-models.mjs fails instead of reporting an old cache when Vibe cannot be reached", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const box = sandbox(t, { VIBE_ACP_BIN: "/nonexistent/vibe-acp", PATH: "/nonexistent" });
  mkdirSync(box.env.MISTRAL_VIBE_CACHE_DIR, { recursive: true });
  writeFileSync(join(box.env.MISTRAL_VIBE_CACHE_DIR, "models.json"), JSON.stringify({ at: 1, source: "test", models: [{ id: "old", name: "Old", levels: [] }] }));
  const script = join(import.meta.dirname, "..", "scripts", "refresh-models.mjs");
  const run = spawnSync(process.execPath, [script], { env: box.env, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Could not (refresh|list)/);
});

test("the reported context window makes Pi compact before Vibe does", () => {
  for (const window of [32_000, 96_000, 128_000, 200_000, 262_144, 1_000_000]) {
    const vibe = core.maxCompactThreshold(window);
    const host = core.hostContextWindow(window);
    assert.ok(host <= window, `${window}: never larger than the real window`);
    const piTrigger = host - 16_384; // Pi's default compaction.reserveTokens
    assert.ok(piTrigger + 8_192 <= vibe, `${window}: Pi (${piTrigger}) compacts at least 8k before Vibe (${vibe})`);
  }
  assert.equal(core.hostContextWindow(32_000), 32_000, "small windows: Vibe keeps a quarter free, no change");
  assert.equal(core.hostContextWindow(128_000), 112_192);
  assert.equal(core.toHostModel({ id: "m", name: "m", levels: [], contextWindow: 128_000 }, "p").contextWindow, 112_192);
});

test("close() does not wait for a slow Vibe shutdown, and the reaper still removes the staged home", async (t) => {
  const box = sandbox(t, { FAKE_EXIT_DELAY_MS: "1500" });
  const vibe = makeCore(t, box, { spare: false });
  await call(vibe, model(), [user("hi")]);
  const home = box.events("initialize")[0].env.VIBE_HOME;
  const started = Date.now();
  await vibe.close();
  assert.ok(Date.now() - started < 700, `close() returned in ${Date.now() - started} ms`);
  assert.ok(existsSync(home), "the home stays while Vibe is still shutting down");
  const until = Date.now() + 8000;
  while (existsSync(home) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.ok(!existsSync(home), "removed after Vibe exits");
});

test("malformed cached model entries are skipped; an all-invalid cache falls back cleanly", (t) => {
  const box = sandbox(t);
  mkdirSync(box.env.MISTRAL_VIBE_CACHE_DIR, { recursive: true });
  const file = join(box.env.MISTRAL_VIBE_CACHE_DIR, "models.json");
  const bad = [
    { id: "null-level", name: "Null level", levels: [null] },
    { id: "object-level", name: "Object level", levels: [{}] },
    { id: "no-name", levels: ["low"] },
    { id: "string-window", name: "String window", levels: ["low"], contextWindow: "128000" },
    { id: "nan-window", name: "NaN window", levels: ["low"], contextWindow: null },
    { id: "string-vision", name: "String vision", levels: ["low"], vision: "yes" },
  ];
  writeFileSync(file, JSON.stringify({ at: Date.now(), source: "test", models: [{ id: "good", name: "Good", levels: ["low", "high"], contextWindow: 128000, vision: true }, ...bad] }));
  const models = core.knownModels(box.env);
  assert.deepEqual(models.map((m) => m.id), ["good"]);
  assert.deepEqual(models.map((m) => core.toHostModel(m, "mistral-vibe").id), ["good"]);
  writeFileSync(file, JSON.stringify({ at: Date.now(), source: "test", models: bad }));
  assert.equal(core.readCache(file), undefined);
  assert.deepEqual(core.knownModels(box.env), [], "no valid entry: the (empty) Vibe catalog fallback, no throw");
});
