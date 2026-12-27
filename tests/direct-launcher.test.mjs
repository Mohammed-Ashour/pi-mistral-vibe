// The real embedded direct-mode launcher (core/direct.ts), run as production runs it (`python -I -B -c`),
// against stub Vibe 3.2.9 / harness 0.1.53 modules in a throwaway venv. No Vibe, no model request:
// the stub's HTTP client only records whether a request would have been sent.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { extDir, jiti } from "./helpers.mjs";

const { launcher, DIRECT_GATE_EXIT } = await jiti.import(join(extDir, "core/direct.ts"));
const python3 = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"].find((p) => existsSync(p));

const DISABLED = ["file_system", "command_environment", "large_output", "skills", "subagents", "background_processes", "model_wait"];

const STUBS = {
  "mistral_vibe-3.2.9.dist-info/METADATA": "Metadata-Version: 2.1\nName: mistral-vibe\nVersion: 3.2.9\n",
  "mistral_vibe-3.2.9.dist-info/RECORD": "",
  "mistralai_vibe_harness-0.1.53.dist-info/METADATA": "Metadata-Version: 2.1\nName: mistralai-vibe-harness\nVersion: 0.1.53\n",
  "mistralai_vibe_harness-0.1.53.dist-info/RECORD": "",
  "vibe/__init__.py": `import os\n__version__ = os.environ.get("STUB_VIBE_VERSION", "3.2.9")\n`,
  "vibe/acp/__init__.py": "",
  // Stands in for Vibe: builds its tool settings, asks the harness for the MCP tool groups, and makes
  // one model request with the tools it was given (plus STUB_EXTRA_TOOL, a surface the gate must refuse).
  "vibe/acp/entrypoint.py": `
import asyncio, json, os
from types import SimpleNamespace

def log(line):
    with open(os.environ["STUB_LOG"], "a") as f:
        f.write(line + "\\n")

def main():
    from mistralai_vibe_local_harness import protocol as p
    from mistralai_vibe_local_harness.vibe import _host, _completion, _mcp_models as m
    program = p.RustProgrammaticToolSettings(mode="enabled", max_effects=5, max_operations=5, max_elapsed_ms=10, max_sleep_ms=1)
    families = ${JSON.stringify(DISABLED)}
    settings = p.RustToolSettings(programmatic=program, bash={"mode": "enabled"}, bash_timeout=30, max_wait_ms=1000,
                                  **{k: {"mode": "enabled"} for k in families})
    log("settings " + json.dumps({k: getattr(settings, k).mode for k in families + ["programmatic"]}, sort_keys=True)
        + " bash_timeout=" + repr(settings.bash_timeout))
    names = os.environ["STUB_TOOLS"].split(",")
    tools = tuple(m.MCPToolDescriptor(server_name="pi", remote_name=n, group_name="mcp_pi", programmatic_name=n, display_name=n,
                                      description="the " + n + " tool", input_schema={"type": "object"}, output_schema=None,
                                      annotations=None, enabled=True) for n in names)
    snapshot = SimpleNamespace(groups=[m.MCPToolGroup(name="mcp_pi", description="pi", tools=tools)])
    groups = _host._integration_tool_groups(SimpleNamespace(tool_groups=[]), mcp_snapshot=snapshot, connector_snapshot=None)
    exposed = [t for g in groups for t in g.tools]
    log("exposure " + ",".join(t.name + ":" + t.exposure for t in exposed))
    offered = [{"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.input_schema}} for t in exposed]
    extra = os.environ.get("STUB_EXTRA_TOOL")
    if extra:
        offered.append({"type": "function", "function": {"name": extra, "description": "native", "parameters": {"type": "object"}}})
    asyncio.run(_completion._call_provider("chat", [], offered, None, None, None, None, None, None))
    log("returned")
    return 0
`,
  "mistralai_vibe_local_harness/__init__.py": "",
  "mistralai_vibe_local_harness/protocol.py": `
from types import SimpleNamespace

class _Model:
    def __init__(self, /, **data):
        self.__dict__.update(data)
    def model_dump(self):
        return dict(self.__dict__)
    @classmethod
    def model_validate(cls, data):
        return cls(**data)
    def model_copy(self, update=None):
        return type(self)(**{**self.__dict__, **(update or {})})

class RustProgrammaticToolSettings(_Model):
    pass

class RustProvidedToolDefinition(_Model):
    pass

class RustToolGroupDefinition(_Model):
    pass

class _Field:
    def __init__(self, annotation):
        self.annotation = annotation

class RustToolSettings:
    model_fields = {k: _Field(dict) for k in ${JSON.stringify([...DISABLED, "bash", "bash_timeout", "max_wait_ms"])}}
    model_fields["programmatic"] = _Field(RustProgrammaticToolSettings)
    def __init__(self, /, **data):
        for k, v in data.items():
            if isinstance(v, dict):
                v = SimpleNamespace(**v)
            setattr(self, k, v)
`,
  "mistralai_vibe_local_harness/vibe/__init__.py": "",
  "mistralai_vibe_local_harness/vibe/_mcp_models.py": `
class MCPToolDescriptor:
    def __init__(self, *, server_name, remote_name, group_name, programmatic_name, display_name, description,
                 input_schema, output_schema, annotations, enabled):
        self.server_name, self.remote_name, self.group_name = server_name, remote_name, group_name
        self.programmatic_name, self.display_name, self.description = programmatic_name, display_name, description
        self.input_schema, self.output_schema, self.annotations, self.enabled = input_schema, output_schema, annotations, enabled

class MCPToolGroup:
    def __init__(self, *, name, description, tools):
        self.name, self.description, self.tools = name, description, tools
`,
  "mistralai_vibe_local_harness/vibe/_host.py": `
from .. import protocol as p

def _integration_tool_groups(base, *, mcp_snapshot, connector_snapshot):
    groups = list(base.tool_groups)
    for g in mcp_snapshot.groups:
        groups.append(p.RustToolGroupDefinition(name=g.name, tools=[
            p.RustProvidedToolDefinition(name=d.programmatic_name, description=d.description,
                                         input_schema=d.input_schema, exposure="programmatic")
            for d in g.tools]))
    return groups
`,
  // STUB_SHAPE=old: an older private signature the launcher must refuse before Vibe starts.
  "mistralai_vibe_local_harness/vibe/_completion.py": `
import json, os
import httpx

if os.environ.get("STUB_SHAPE") == "old":
    async def _call_provider(action, messages, tools, request_config, credential, route, on_retry, on_delta):
        raise AssertionError("not reached")
else:
    async def _call_provider(action, messages, tools, request_config, credential, route, on_retry, on_delta, malformed):
        request = httpx.Request("/v1/chat/completions", json.dumps({"model": "m", "messages": messages, "tools": tools}).encode())
        return await httpx.AsyncClient()._send_single_request(request)
`,
  ...Object.fromEntries(["httpx", "httpx2"].map((name) => [`${name}/__init__.py`, `
import os

class _URL:
    def __init__(self, path):
        self.path = path

class Request:
    def __init__(self, path, content):
        self.url = _URL(path)
        self.content = content

class AsyncClient:
    async def _send_single_request(self, request):
        with open(os.environ["STUB_LOG"], "a") as f:
            f.write("sent ${name}\\n")
        return "response"
`])),
};

let venv;
function stubVenv(t) {
  if (venv) return venv;
  const root = mkdtempSync(join(tmpdir(), "mistral-vibe-launcher-"));
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  execFileSync(python3, ["-m", "venv", "--without-pip", join(root, "venv")], { stdio: "ignore" });
  const python = join(root, "venv", "bin", "python");
  const site = execFileSync(python, ["-I", "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { encoding: "utf8" }).trim();
  for (const [path, source] of Object.entries(STUBS)) {
    mkdirSync(dirname(join(site, path)), { recursive: true });
    writeFileSync(join(site, path), source);
  }
  venv = { root, python };
  return venv;
}

function launch(t, env) {
  const { root, python } = stubVenv(t);
  const log = join(root, `log-${Math.random().toString(36).slice(2)}`);
  writeFileSync(log, "");
  const run = spawnSync(python, ["-I", "-B", "-c", launcher], {
    env: { PATH: process.env.PATH, STUB_LOG: log, STUB_TOOLS: "read,call_tool,bridge_poll_result", ...env }, encoding: "utf8", timeout: 60_000,
  });
  return { ...run, log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

const skip = python3 ? false : "needs python3";

test("direct launcher: matching tools reach the model request, as direct tools, with Vibe's own tools disabled", { skip }, (t) => {
  const run = launch(t, {});
  assert.equal(run.status, 0, run.stderr);
  const settings = JSON.parse(run.log[0].replace(/^settings /, "").replace(/ bash_timeout=.*$/, ""));
  assert.deepEqual(settings, Object.fromEntries([...DISABLED, "programmatic"].sort().map((k) => [k, "disabled"])));
  assert.match(run.log[0], /bash_timeout=None$/);
  assert.equal(run.log[1], "exposure read:direct,call_tool:direct,bridge_poll_result:direct");
  assert.deepEqual(run.log.slice(2), ["sent httpx", "returned"], "the verified request was sent once");
});

test("direct launcher: a model request with a tool Pi did not offer exits 78 before anything is sent", { skip }, (t) => {
  const run = launch(t, { STUB_EXTRA_TOOL: "bash" });
  assert.equal(run.status, DIRECT_GATE_EXIT, run.stderr);
  assert.match(run.stderr, /Direct MCP gate refused model request/);
  assert.ok(!run.log.some((line) => line.startsWith("sent")), run.log.join("\n"));
});

test("direct launcher: a request without the bridge's meta tools is refused before send", { skip }, (t) => {
  const run = launch(t, { STUB_TOOLS: "read" });
  assert.equal(run.status, DIRECT_GATE_EXIT, run.stderr);
  assert.ok(!run.log.some((line) => line.startsWith("sent")));
});

for (const [label, env] of [["an older private provider signature", { STUB_SHAPE: "old" }], ["another Vibe version", { STUB_VIBE_VERSION: "3.3.0" }]]) {
  test(`direct launcher: ${label} is refused at start-up, before Vibe runs or any request`, { skip }, (t) => {
    const run = launch(t, env);
    assert.notEqual(run.status, 0);
    assert.notEqual(run.status, DIRECT_GATE_EXIT, "a start-up failure, which the pool answers with the normal mode");
    assert.match(run.stderr, /unsupported Vibe direct MCP interface/);
    assert.deepEqual(run.log, [], "Vibe's main never ran");
  });
}
