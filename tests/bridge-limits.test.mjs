// The bridge offers at most 128 host tools to Vibe. Past that, the user is told, once per conversation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { call, makeCore, model, sandbox, system, tool, user } from "./helpers.mjs";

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
