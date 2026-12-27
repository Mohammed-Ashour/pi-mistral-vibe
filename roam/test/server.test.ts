import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { VibeModels } from "../contract.ts";
import { vibePlugin } from "../plugin.ts";
import { createServer, type Discovery } from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const fake = { id: "fake-one", name: "Fake One", levels: ["low", "high", "max"], contextWindow: 128000 };

test("the cached catalog is served at once and discovery runs in the background", async () => {
  let refreshes = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const discovery: Discovery = {
    initial: () => ({ models: [fake], at: 1 }),
    refresh: async () => { refreshes++; await gate; return [fake, { ...fake, id: "fake-two", name: "Fake Two" }]; },
  };
  const k = await kindServer({ name: vibePlugin.name, root: ROOT, server: createServer(discovery) }, VibeModels, context);
  try {
    const owner = await k.person("Owner");
    const thing = await k.thingIn(k.pi);
    await k.holding(owner, k.pi, thing, async (ref, ctx) => {
      await until(ref.models, (value) => value.rows.length === 1, within("cached models", ctx));
      assert.equal(ref.models.value.rows[0]?.model, "fake-one");
      assert.equal(ref.models.value.rows[0]?.reasoning, true);
      // Vibe has low/high/max; a level it lacks maps down to the nearest one it has (thinkingLevelMap), so the
      // levels a host can pass through are these five, the same list pi-ai gives Pi for this model.
      assert.deepEqual(ref.models.value.rows[0]?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"], "the levels Roam offers");
      assert.equal(ref.promptCache.value.warm, false);
      assert.equal(ref.info.value.status, "signedIn");
      assert.equal(refreshes, 1, "discovery started but did not block start-up");
      release();
      await until(ref.models, (value) => value.rows.length === 2, within("refreshed models", ctx));
    });
  } finally { await k.close(); }
});

test("an empty cache plus failed discovery is a failed catalog without the raw error", async () => {
  const discovery: Discovery = { initial: () => ({ models: [] }), refresh: async () => { throw new Error("secret-sentinel"); } };
  const k = await kindServer({ name: vibePlugin.name, root: ROOT, server: createServer(discovery) }, VibeModels, context);
  try {
    const owner = await k.person("Owner");
    const thing = await k.thingIn(k.pi);
    await k.holding(owner, k.pi, thing, async (ref, ctx) => {
      await until(ref.info, (value) => value.catalog.kind === "failed", within("failed catalog", ctx));
      assert.equal(ref.models.value.rows.length, 0);
      assert.ok(!JSON.stringify(ref.info.value).includes("secret-sentinel"));
    });
  } finally { await k.close(); }
});

test("a forced refresh while a background refresh runs is not folded into it: a forced one follows", async () => {
  const forces: boolean[] = [];
  const gates: (() => void)[] = [];
  const discovery: Discovery = {
    initial: () => ({ models: [fake], at: 1 }),
    refresh: async (force) => {
      forces.push(force);
      await new Promise<void>((resolve) => gates.push(resolve));
      return force ? [fake, { ...fake, id: "fake-forced", name: "Fake Forced" }] : [fake];
    },
  };
  const k = await kindServer({ name: vibePlugin.name, root: ROOT, server: createServer(discovery) }, VibeModels, context);
  try {
    const owner = await k.person("Owner");
    const thing = await k.thingIn(k.pi);
    await k.role(k.pi, thing, { kind: "person", person: owner.person }, "admin"); // refreshModels is Manage only
    await k.holding(owner, k.pi, thing, async (ref, ctx) => {
      await until(ref.models, (value) => value.rows.length === 1, within("cached models", ctx));
      assert.deepEqual(forces, [false], "the start-up refresh is running");
      const first = ref.refreshModels!({}, ctx);
      const second = ref.refreshModels!({}, ctx);
      gates.shift()!();
      const start = Date.now();
      while (forces.length < 2 && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(forces, [false, true], "one forced discovery follows the background one");
      gates.shift()!();
      await Promise.all([first, second]);
      assert.deepEqual(forces, [false, true], "both forced requests shared it");
      await until(ref.models, (value) => value.rows.some((row) => row.model === "fake-forced"), within("forced result", ctx));
    });
  } finally { await k.close(); }
});
