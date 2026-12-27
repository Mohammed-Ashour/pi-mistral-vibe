// Direct mode offers host tools under their bare names (read, bash), so the permission rule must tell a
// bridged call from a Vibe-native call by the structured name, not by the bare name. Vibe 3.2.9 still
// names direct-mode calls `mcp_pi.<name>` (a live direct run logged `mcp_pi.pi_wait`), but that is not
// proven for every payload: a bare structured name is accepted only for an offered tool whose call was
// already announced as `mcp_pi.<that name>`. Runs under the fake direct launcher.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, fakeAgent, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";

const python3 = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].find((p) => existsSync(p));
const skip = python3 ? false : "needs python3";

function fakeInstall() {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-perm-"));
  const script = join(root, "vibe-acp");
  const run = `import os\nos.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}, ${JSON.stringify(fakeAgent)}])\n`;
  writeFileSync(script, `#!${python3}\n"""\nfrom vibe.acp.entrypoint import main\n"""\n${run}`);
  chmodSync(script, 0o755);
  return { command: script, args: undefined, directLauncher: `import os\nos.environ["FAKE_DIRECT"] = "1"\n${run}` };
}

const sys = system("Use the tools.", [tool("read"), tool("bash"), tool("codemode")]);

test("direct mode: a bridged call announced as mcp_pi.<bare host name> is approved from its id alone and reaches the host", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const m = model();
  const input = user("go PERMIT:read");
  const first = await call(vibe, m, [sys, input]);
  assert.equal(first.message.stopReason, "toolUse");
  const [c] = toolCalls(first.message);
  assert.equal(c.name, "read");
  const second = await call(vibe, m, [sys, input, first.message, result(c, "42")]);
  assert.match(textOf(second.message), /^permit:allow_always:42/);
  assert.equal(box.events("initialize")[0].env.DIRECT, true, "the direct launcher ran");
  assert.equal(box.events("permission")[0].outcome, "allow_always");
});

test("direct mode: a Vibe-native call named like an offered bare tool is refused", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const { message } = await call(vibe, model(), [sys, user("go NATIVE:bash")]);
  assert.equal(textOf(message), "native:reject_once");
  assert.equal(box.events("permission")[0].outcome, "reject_once");
  assert.equal(toolCalls(message).length, 0, "nothing reaches the host");
});

test("direct mode: an announced title spoofing mcp_pi.<tool> is refused when the structured name is native", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const { message } = await call(vibe, model(), [sys, user("go SPOOF")]);
  assert.equal(textOf(message), "spoof:reject_once");
  assert.equal(toolCalls(message).length, 0);
});

test("direct mode: a permission request with the bare name of the call announced as mcp_pi.<tool> is approved", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const m = model();
  const input = user("go PERMIT_BARE:read");
  const first = await call(vibe, m, [sys, input]);
  assert.equal(first.message.stopReason, "toolUse");
  const [c] = toolCalls(first.message);
  assert.equal(c.name, "read");
  const second = await call(vibe, m, [sys, input, first.message, result(c, "42")]);
  assert.match(textOf(second.message), /^bare:allow_always:42/);
  assert.deepEqual(box.events("permission")[0].toolCall._meta, { tool_name: "read" }, "the request carried the bare name");
});

test("direct mode: a bare name that differs from the announced mcp_pi.<tool> is refused", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const { message } = await call(vibe, model(), [sys, user("go PERMIT_BARE:read:bash")]);
  assert.equal(textOf(message), "bare:reject_once:not-run");
  assert.equal(toolCalls(message).length, 0);
});

for (const name of ["bash", "read"]) {
  test(`direct mode: a call known only by the bare name ${name} (offered) is refused`, { skip }, async (t) => {
    const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
    const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
    const { message } = await call(vibe, model(), [sys, user(`go NATIVE_BARE:${name}`)]);
    assert.equal(textOf(message), "nativebare:reject_once");
    assert.equal(box.events("permission")[0].outcome, "reject_once");
    assert.equal(toolCalls(message).length, 0, "nothing reaches the host");
  });
}
