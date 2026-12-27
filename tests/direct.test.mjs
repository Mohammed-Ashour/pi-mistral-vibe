import assert from "node:assert/strict";
import { test } from "node:test";
import { call, collect, core, extDir, jiti, makeCore, model, result, sandbox, system, textOf, tool, toolCalls, user } from "./helpers.mjs";
import { join } from "node:path";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fakeAgent } from "./helpers.mjs";
const { aliases } = await jiti.import(join(extDir, "core/direct.ts"));
const { toolNote } = await jiti.import(join(extDir, "core/transcript.ts"));

test("direct edit aliases preserve the original host and avoid collisions", () => {
  const tools = core.projectTools([tool("edit"), tool("pi_edit")]);
  const direct = aliases(tools);
  assert.deepEqual(direct.map(t => t.name), ["pi_edit_2", "pi_edit"]);
  assert.equal(direct[0].hostName, "edit");
  assert.match(core.bridgeNote(direct, true), /pi_edit_2/);
  assert.match(core.bridgeNote(tools), /tools.mcp_pi.edit/);
  const note = toolNote(direct, [], true);
  assert.match(note, /- pi_edit_2: the edit tool/);
  assert.doesNotMatch(note, /run_typescript/);
  assert.match(toolNote(direct, []), /- edit: the edit tool/);
});

test("incompatible agent warns once and keeps the programmatic route and native gate", async t => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, onWarning: message => warnings.push(message) });
  for (const sessionId of ["one", "two"]) {
    const { message } = await call(vibe, model(), [system("test", [tool("edit")]), user("NATIVE:read_file")], { sessionId });
    assert.equal(textOf(message), "native:reject_once");
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /normal mode/);
  assert.equal(box.events("prompt").length, 2);
  for (const event of box.events("prompt")) assert.match(event.text, /tools.mcp_pi.edit/);
});

const python3 = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].find((p) => existsSync(p));
const skip = python3 ? false : "needs python3";

/**
 * A fake uv install: a console script with a real python3 shebang that runs the fake agent, plus a
 * stand-in for the direct launcher (the real one needs Vibe's Python packages). `failDirect` makes
 * the launcher fail the way an unsupported Vibe does.
 */
function fakeInstall({ failDirect = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-direct-"));
  const script = join(root, "vibe-acp");
  const run = `import os\nos.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}, ${JSON.stringify(fakeAgent)}])\n`;
  writeFileSync(script, `#!${python3}\n"""\nfrom vibe.acp.entrypoint import main\n"""\n${run}`);
  chmodSync(script, 0o755);
  const directLauncher = failDirect
    ? `import sys\nsys.exit("unsupported Vibe direct MCP interface")\n`
    : `import os\nos.environ["FAKE_DIRECT"] = "1"\n${run}`;
  return { command: script, args: undefined, directLauncher };
}

test("direct mode starts through the launcher when the install is a Python console script", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  await call(vibe, model(), [system("test", [tool("edit")]), user("hi")]);
  assert.equal(box.events("initialize")[0].env.DIRECT, true);
  assert.deepEqual(warnings, []);
  assert.match(box.events("prompt")[0].text, /pi_edit/, "Pi's edit is offered as pi_edit");
  assert.doesNotMatch(box.events("prompt")[0].text, /run_typescript/);
});

test("direct registry refresh keeps listed names and announces the new meta-call alias", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const m = model();
  const transcript = [system("test", [tool("edit"), tool("pi_edit")])];
  const turn = async (input) => {
    transcript.push(user(input));
    const { message } = await call(vibe, m, transcript);
    transcript.push(message);
    return message;
  };

  await turn("hello");
  assert.deepEqual(box.events("listed")[0].tools.slice(0, 2), ["pi_edit_2", "pi_edit"]);
  transcript.push({ ...system("", [tool("pi-edit")]), toolsRemoved: [{ name: "pi_edit" }] });
  const [survivor] = toolCalls(await turn("USE_TOOL:pi_edit_2"));
  assert.equal(survivor.name, "edit", "the previously listed alias still reaches edit");
  const note = box.events("prompt").at(-1).text;
  assert.match(note, /<tools_changed>[\s\S]*- pi_edit_3: the pi-edit tool[\s\S]*no longer available[^\n]*pi_edit\n/);
  transcript.push(result(survivor, "done"), system("", [tool("wait")]));
  const { message } = await call(vibe, m, transcript);
  transcript.push(message);
  assert.match(box.events("toolResult").at(-1).text, /<tools_changed>[\s\S]*- pi_wait: the wait tool/);
  assert.equal(box.events("prompt").length, 2, "the note rides on the result without sending another prompt");

  for (const [command, error] of [
    ["USE_TOOL:pi_edit", /no longer available/],
    ["CALL_TOOL:pi_edit", /Unknown or removed tool/],
    ["CALL_TOOL:tools.mcp_pi.pi_edit", /Unknown or removed tool/],
  ]) {
    const refused = await turn(command);
    assert.deepEqual(toolCalls(refused), [], command);
    assert.match(textOf(refused), error, command);
  }
  const [replacement] = toolCalls(await turn("CALL_TOOL:pi_edit_3"));
  assert.equal(replacement.name, "pi-edit");
  assert.deepEqual(replacement.arguments, { n: 5 });
  assert.equal(box.events("sessionNew").length, 1);
  assert.equal(box.events("listed").length, 1);
});

test("direct resume after an idle reap inherits retired names", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const m = model();
  const first = [system("test", [tool("edit")]), user("hello")];
  const { message } = await call(vibe, m, first);
  const retired = [...first, message, { ...system(""), toolsRemoved: [{ name: "edit" }] }, user("retire edit")];
  const after = await call(vibe, m, retired);
  await vibe.pool.reap(vibe.pool.workers.get("s1"));
  const resumed = await call(vibe, m, [...retired, after.message, system("", [tool("pi_edit")]), user("USE_TOOL:pi_edit")]);
  assert.deepEqual(toolCalls(resumed.message), []);
  assert.match(textOf(resumed.message), /no longer available/);
  assert.equal(box.events("sessionResume").length, 1);
  assert.deepEqual(box.events("listed").at(-1).tools.slice(0, 1), ["pi_edit_2"]);
});

test("a direct launcher that fails to start falls back to the normal mode once", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall({ failDirect: true }), onWarning: (m) => warnings.push(m) });
  for (const sessionId of ["one", "two"]) await call(vibe, model(), [system("test", [tool("edit")]), user("hi")], { sessionId });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not start[\s\S]*unsupported Vibe direct MCP interface[\s\S]*normal mode/);
  assert.ok(box.events("initialize").every((e) => e.env.DIRECT === false));
  for (const event of box.events("prompt")) assert.match(event.text, /tools\.mcp_pi\.edit/);
});

test("a dispatch gate exit fails that turn clearly and switches later turns to the normal mode", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  const m = model();
  const sys = system("test", [tool("edit")]);
  const events = await collect(vibe.streamSimple(m, { messages: [sys, user("GATE")] }, { sessionId: "s1" }));
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).error.errorMessage, /Direct mode stopped this turn/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /did not match Pi's tools[\s\S]*unset MISTRAL_VIBE_DIRECT/);
  const next = await call(vibe, m, [sys, user("hello again")], { sessionId: "s2" });
  assert.match(textOf(next.message), /hello again/);
  assert.equal(box.events("initialize").at(-1).env.DIRECT, false, "the next process runs in the normal mode");
});

test("an unknown MISTRAL_VIBE_DIRECT value warns and leaves direct mode off", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "true" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  await call(vibe, model(), [user("hi")]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /MISTRAL_VIBE_DIRECT="true" is not 1 or 0/);
  assert.equal(box.events("initialize")[0].env.DIRECT, false);
});

test("after a gate exit, a direct process that was busy is not reused for later turns", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall() });
  const m = model();
  const sys = system("test", [tool("read")]);
  // Conversation A parks a tool call in its direct process.
  const a = user("USE_TOOL:read");
  const parked = await call(vibe, m, [sys, a], { sessionId: "A" });
  const [c] = toolCalls(parked.message);
  // Conversation B hits the gate in its own direct process.
  await collect(vibe.streamSimple(m, { messages: [sys, user("GATE")] }, { sessionId: "B" }));
  // A continues: its busy direct process is retired and the turn replays in the normal mode.
  await call(vibe, m, [sys, a, parked.message, result(c, "file body")], { sessionId: "A" });
  assert.equal(box.events("initialize").at(-1).env.DIRECT, false, "A's turn runs on a new normal-mode process");
  const last = box.events("prompt").at(-1).text;
  assert.match(last, /<conversation_so_far>[\s\S]*file body/, "the conversation is replayed there");
  assert.match(last, /tools\.mcp_pi\.read/, "with the normal-mode tool note");
});

test("direct aliases avoid Vibe builtins and occupied Pi names", () => {
  const reserved = ["edit", "read_file", "write_file", "run_typescript", "search_tool_functions"];
  const host = reserved.flatMap(name => [name, "pi_" + name, "pi_" + name + "_2"]);
  const tools = core.projectTools(host.map(name => tool(name)));
  const mapped = aliases(tools);
  assert.equal(new Set(mapped.map(t => t.name)).size, host.length);
  for (const t of mapped) {
    assert.equal(t.name, reserved.includes(t.hostName) ? "pi_" + t.hostName + "_3" : t.hostName);
  }
  assert.deepEqual(aliases(mapped), mapped);
});

test("the direct launcher checks package versions before importing Vibe", async () => {
  const { launcher } = await jiti.import(join(extDir, "core/direct.ts"));
  const firstVibeImport = launcher.search(/^from (vibe|mistralai_vibe_local_harness)\b/m);
  assert.ok(firstVibeImport > 0);
  assert.ok(launcher.indexOf('version("mistral-vibe")') < firstVibeImport);
  assert.ok(launcher.indexOf('version("mistralai-vibe-harness")') < firstVibeImport);
  assert.match(launcher.slice(firstVibeImport), /check\(__version__ == "3\.2\.9"\)/, "the runtime version is still checked");
});

test("direct seeds the requested model unless the child already has an override", { skip }, async t => {
  for (const override of [undefined, "fake-two"]) {
    const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1", VIBE_ACTIVE_MODEL: override });
    const install = fakeInstall();
    install.directLauncher = 'import os\nassert os.environ.get("VIBE_ACTIVE_MODEL") == ' +
      JSON.stringify(override ?? "fake-one") + '\n' + install.directLauncher;
    const vibe = makeCore(t, box, { spare: false, ...install });
    await call(vibe, model(), [system("test"), user("hi")]);
    assert.equal(box.events("initialize")[0].env.DIRECT, true);
  }
});
