// The bridge offers at most 128 host tools to Vibe. Past that, the user is told, once per conversation.
// Cancelling every open call also forgets escalated (STILL RUNNING) ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { call, extDir, jiti, makeCore, model, sandbox, system, tool, user } from "./helpers.mjs";

const { Bridge } = await jiti.import(join(extDir, "core/bridge.ts"));

test("more than 128 host tools: Vibe gets 128 and the user gets one notice for the conversation", async (t) => {
  const box = sandbox(t);
  const notices = [];
  const vibe = makeCore(t, box, { spare: false, onNotice: (m) => notices.push(m) });
  const tools = Array.from({ length: 130 }, (_, i) => tool(`tool_${String(i).padStart(3, "0")}`));
  const m = model();
  await call(vibe, m, [system("test", tools), user("hi")]);
  await call(vibe, m, [system("test", tools), user("again")]);
  assert.deepEqual(notices, ["Mistral Vibe: only the first 128 of 130 host tools reach it; the rest are not offered."]);
});

test("128 host tools: no notice", async (t) => {
  const box = sandbox(t);
  const notices = [];
  const vibe = makeCore(t, box, { spare: false, onNotice: (m) => notices.push(m) });
  const tools = Array.from({ length: 128 }, (_, i) => tool(`tool_${i}`));
  await call(vibe, model(), [system("test", tools), user("hi")]);
  assert.deepEqual(notices, []);
});

test("cancelling an escalated call without a poll leaves no bridge record, and a late result cannot bring it back", async (t) => {
  const bridge = await Bridge.start({ escalateAfterMs: 20, pollWaitMs: 50 });
  const alive = setInterval(() => {}, 1000); // the bridge's own timers are unref'd
  t.after(() => { clearInterval(alive); return bridge.close(); });
  bridge.setTools([{ name: "read", hostName: "read", description: "Read", inputSchema: { type: "object", properties: {} } }]);
  const parks = [];
  bridge.onPark = (park) => { parks.push(park); return true; };
  const first = await bridge.callTool("read", {}, new AbortController().signal);
  assert.match(first.content[0].text, /^STILL RUNNING/);
  assert.equal(bridge.escalations.size, 1);
  bridge.failAll("The conversation moved on; this call was cancelled.");
  assert.equal(bridge.escalations.size, 0, "the escalation record is gone");
  assert.equal(bridge.pendingCount, 0);
  assert.equal(bridge.complete(parks[0].callId, { content: [{ type: "text", text: "late" }] }), false, "a late host result is dropped");
  assert.equal(bridge.escalations.size, 0);
  const poll = await bridge.callTool("bridge_poll_result", { callId: parks[0].callId }, new AbortController().signal);
  assert.match(poll.content[0].text, /No running host call/);
});

test("cancelling wakes a poll that is waiting on an escalated call with the failure", async (t) => {
  const bridge = await Bridge.start({ escalateAfterMs: 20, pollWaitMs: 5000 });
  const alive = setInterval(() => {}, 1000); // the bridge's own timers are unref'd
  t.after(() => { clearInterval(alive); return bridge.close(); });
  bridge.setTools([{ name: "read", hostName: "read", description: "Read", inputSchema: { type: "object", properties: {} } }]);
  const parks = [];
  bridge.onPark = (park) => { parks.push(park); return true; };
  await bridge.callTool("read", {}, new AbortController().signal);
  const polling = bridge.callTool("bridge_poll_result", { callId: parks[0].callId }, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 20));
  bridge.failAll("cancelled");
  const poll = await polling;
  assert.equal(poll.content[0].text, "cancelled");
  assert.equal(poll.isError, true);
  assert.equal(bridge.escalations.size, 0);
});
