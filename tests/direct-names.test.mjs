// Direct mode: host tool names that Vibe 3.2.9 reserves become pi_ aliases, and a name clash that
// still reaches Vibe switches the next turn to the normal mode.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collect, core, extDir, fakeAgent, jiti, makeCore, model, sandbox, system, tool, user } from "./helpers.mjs";

const { aliases, DIRECT_CONFLICT } = await jiti.import(join(extDir, "core/direct.ts"));

// Every name that Vibe 3.2.9 refused in direct mode in the Run 5 sweep (raw names, no alias).
const RESERVED = ["edit", "read_file", "write_file", "run_typescript", "search_tool_functions",
  "wait", "sleep", "process_start", "process_output", "process_write", "process_list", "process_stop",
  "request_sign_in", "list_unauthenticated_sources"];

// Names the same sweep accepted as raw direct-mode tools.
const ACCEPTED = ["bash", "read", "grep", "find", "ls", "write", "skill", "task", "todo", "agents", "subagent",
  "sessions", "tools", "self", "list", "start", "stop", "output", "process", "run_python"];

test("every name Vibe reserves in direct mode gets a pi_ alias, and accepted names keep theirs", () => {
  const mapped = aliases(core.projectTools([...RESERVED, ...ACCEPTED].map((name) => tool(name))));
  assert.equal(new Set(mapped.map((t) => t.name)).size, mapped.length, "names stay unique");
  for (const t of mapped) {
    const want = RESERVED.includes(t.hostName) ? `pi_${t.hostName}` : t.hostName;
    assert.equal(t.name, want, t.hostName);
  }
  assert.deepEqual(aliases(mapped), mapped, "aliasing is idempotent");
});

test("a reserved name that is already taken gets the next free suffix", () => {
  const mapped = aliases(core.projectTools([tool("wait"), tool("pi_wait"), tool("pi_wait_2")]));
  const byHost = Object.fromEntries(mapped.map((t) => [t.hostName, t.name]));
  assert.deepEqual(byHost, { wait: "pi_wait_3", pi_wait: "pi_wait", pi_wait_2: "pi_wait_2" });
});

test("direct names stay with their hosts when projected collision suffixes move", () => {
  const reserved = new Map();
  const map = (...names) => Object.fromEntries(aliases(core.projectTools(names.map(name => tool(name))), reserved)
    .map(t => [t.hostName, t.name]));
  assert.deepEqual(map("test-name", "test.name"), { "test-name": "test_name", "test.name": "test_name_2" });
  const refreshed = map("test.name", "test_name");
  assert.equal(refreshed["test.name"], "test_name_2");
  assert.ok(!["test_name", "test_name_2"].includes(refreshed.test_name));
  assert.deepEqual(map("test.name", "test-name"), { "test.name": "test_name_2", "test-name": "test_name" });
});

test("direct names leave room for suffixes within Vibe's 64-character limit", () => {
  const name = "x".repeat(60) + "_10";
  const reserved = new Map([[name, "previous"]]);
  const [mapped] = aliases([{ name, hostName: "next", description: "Fixture", inputSchema: { type: "object" } }], reserved);
  assert.equal(mapped.name.length, 64);
  assert.equal(reserved.get(name), "previous");
  assert.equal(reserved.get(mapped.name), "next");
});

test("Vibe's direct-mode refusal is recognised and no other error is", () => {
  assert.match('direct tool name "wait" conflicts with a built-in tool', DIRECT_CONFLICT);
  assert.match("ambiguous duplicate direct tool name", DIRECT_CONFLICT);
  assert.doesNotMatch("Context window exceeded: Vibe started its own compaction", DIRECT_CONFLICT);
  assert.doesNotMatch("vibe-acp exited (code 78)", DIRECT_CONFLICT);
});

// The fake agent stands in for vibe-acp: under the direct launcher it refuses prompts that mention
// CONFLICT, the way Vibe refuses a clashing name.
const python3 = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].find((p) => existsSync(p));
const skip = python3 ? false : "needs python3";

function fakeInstall() {
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-names-"));
  const script = join(root, "vibe-acp");
  const run = `import os\nos.execv(${JSON.stringify(process.execPath)}, [${JSON.stringify(process.execPath)}, ${JSON.stringify(fakeAgent)}])\n`;
  writeFileSync(script, `#!${python3}\n"""\nfrom vibe.acp.entrypoint import main\n"""\n${run}`);
  chmodSync(script, 0o755);
  return { command: script, args: undefined, directLauncher: `import os\nos.environ["FAKE_DIRECT"] = "1"\n${run}` };
}

test("a clashing name fails that turn with Vibe's message, and the next turn runs in the normal mode", { skip }, async (t) => {
  const box = sandbox(t, { MISTRAL_VIBE_DIRECT: "1" });
  const warnings = [];
  const vibe = makeCore(t, box, { spare: false, ...fakeInstall(), onWarning: (m) => warnings.push(m) });
  const m = model();
  const failed = await collect(vibe.streamSimple(m, { messages: [system("test", [tool("wait")]), user("go CONFLICT")] }, { sessionId: "s1" }));
  assert.equal(failed.at(-1).type, "error");
  assert.match(failed.at(-1).error.errorMessage, /conflicts with a built-in tool.*normal mode/);
  const ok = await collect(vibe.streamSimple(m, { messages: [system("test", [tool("wait")]), user("hello")] }, { sessionId: "s1" }));
  assert.equal(ok.at(-1).type, "done", JSON.stringify(ok.at(-1)));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /clashes with a Vibe built-in/);
  const starts = box.events("initialize");
  assert.equal(starts[0].env.DIRECT, true);
  assert.notEqual(starts.at(-1).env.DIRECT, true, "the replacement process is not direct");
});
