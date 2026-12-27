/**
 * Warm vibe-acp sessions, transcript sync, parked host tool calls and steering.
 *
 * Process model: one vibe-acp process (with its own loopback MCP bridge) per conversation key, plus
 * one warm spare that is already initialized and, once a model is known, already has a session
 * created and configured (model, thinking, mode). A new conversation adopts the spare, so the
 * 2.5-10 s Vibe start-up is paid off the critical path, and a new spare is started in the background.
 * After a burst of new conversations (several starting at once, such as a batch of subagents), the pool
 * keeps as many extra spares as there were cold starts in the burst, up to `MISTRAL_VIBE_SPARES` in
 * total, so the next burst starts warm. Extra spares unused for a few minutes are stopped.
 *
 * Per call, a conversation is one of:
 * - resume: Vibe's prompt is waiting on host tool calls; deliver the results (and any steering the
 *   host appended after them) into the same prompt;
 * - delta: Vibe is idle and has a prefix of the transcript; send only the new messages;
 * - rebuild: no live session, or the transcript diverged. Prefer `session/resume|load` (after an
 *   idle reap) or `session/fork` (a branch of another conversation) over a replay; replay only when
 *   neither applies, on a pre-warmed session.
 *
 * Cancelling keeps the session: the prompt is cancelled over ACP and the next call says so.
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { DIRECT_CONFLICT, DIRECT_GATE_EXIT, directInterpreter, launcher } from "./direct.ts";
import { AcpClosedError, AcpConnection, abortError, type AcpConfigOption, type AcpContent, type AcpPromptResult, type AcpUpdate } from "./acp.ts";
import {
  Bridge, bridgeToolOf, mergeCallInfo, metaToolName, toolFingerprint, type BridgeResult, type BridgeTool, type McpContent, type Park, type ToolCallInfo,
} from "./bridge.ts";
import { cacheDir, findVibeAcp, makeTempDir, removeTree, resolveVibeHome, stageHome, sweepStaleTemp, vibeEnv, type StagedHome } from "./home.ts";
import {
  PromptBuilder, capImages, fingerprint, hasContent, ignorable, isPrefix, renderDelta, renderReplay, renderSystemUpdate, resultContent,
  steeringContent, toolNote, type SystemRenderer,
} from "./transcript.ts";
import type { Msg, SystemMsg, ToolResultMsg } from "./types.ts";

const DIRECT_GATE_MESSAGE = "Direct mode stopped this turn before a model request with unexpected tools was sent (nothing from that request ran). The next turn uses the normal mode.";

export const DEFAULT_IDLE_MS = 15 * 60 * 1000;
/** Cold starts this close together count as one burst when sizing the extra spares. */
const BURST_WINDOW_MS = 60_000;
const EXTRA_IDLE_MS = 5 * 60_000;
export const COMPACTION_MESSAGE =
  "Context window exceeded: Vibe started its own compaction; compact in the host to continue.";
const INTERRUPTED_NOTE = "[Your previous reply was interrupted by the user before it finished.]\n";
/** How long the next turn waits for a cancelled prompt to stop before it replaces the process. */
const CANCEL_GRACE_MS = 3_000;
/** vibe-acp start-up (`initialize`) and session requests. Start-up is 2.5-10 s; these only catch hangs. */
const START_TIMEOUT_MS = 60_000;
const SESSION_TIMEOUT_MS = 60_000;
const CONFIG_TIMEOUT_MS = 30_000;
const CLOSED_MESSAGE = "The Mistral Vibe pool is closed.";
const TURN_RELEASED = Object.assign(new Error("The conversation was closed."), { name: "AbortError" });

export type SteerMode = "inline" | "followup" | "off";
const STEER_MODES: readonly SteerMode[] = ["inline", "followup", "off"];
/**
 * Turn progress for the host's status. `tool` is a Vibe-internal step (its tool search, a native tool
 * it tried), `blocked` a Vibe tool the plugin or Vibe refused, `compacting` Vibe's own compaction;
 * these three carry a short detail.
 */
export type Stage = "starting" | "thinking" | "replying" | "tool" | "blocked" | "compacting" | "idle";

/** How long a permission request for a call Vibe has not announced yet waits for its `tool_call` update. */
const PERMISSION_LOOKUP_MS = 1_000;

export interface PoolOptions {
  /** @internal Python source run in place of the direct-mode launcher. Tests only; never read from the environment. */
  directLauncher?: string;
  command?: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  /** Source Vibe home to stage from (default `$VIBE_HOME` or `~/.vibe`). */
  sourceHome?: string;
  /** Reap a conversation's idle process after this long. Default 15 min, or `MISTRAL_VIBE_IDLE_MS` (min 60 s). */
  idleMs?: number;
  /** Keep one warm spare process. Default on; `MISTRAL_VIBE_SPARE=0` turns it off. */
  spare?: boolean;
  /** Delay before starting a replacement spare, so it does not compete with the turn that took the last one. */
  spareDelayMs?: number;
  /** Most warm spares kept after bursts, counting the usual one. Default 3, or `MISTRAL_VIBE_SPARES`; 1 keeps only the usual spare. */
  maxSpares?: number;
  /** Stop extra spares unused for this long. Default 5 min. */
  extraIdleMs?: number;
  /** Longest wait for sibling tool calls Vibe announced but has not yet sent. Default 20 ms. */
  parkCollectMs?: number;
  escalateAfterMs?: number;
  pollWaitMs?: number;
  /** How steering after tool results reaches Vibe. "off" reproduces the old lost-steering behaviour (diagnostics only). */
  steer?: SteerMode;
  /** Model aliases and compaction thresholds to stage, so the host compacts before Vibe. */
  compactThresholds?: () => readonly (readonly [string, number])[];
  /** Renders mid-conversation system messages; hosts pass pi-ai's `renderSystemMessageUpdate`. */
  renderSystem?: SystemRenderer;
  /** Persistent folder for Vibe's session logs (default `<cache>/sessions`); `false` keeps them in the temp home. */
  sessionsDir?: string | false;
  /** How long the next turn waits for a cancelled prompt before replacing its process. Default 3 s. */
  cancelGraceMs?: number;
  /** Configuration problems worth telling the user about (an invalid setting). */
  onWarning?: (message: string) => void;
  debug?: (event: string, data?: Record<string, unknown>) => void;
}

/** Enough to `session/resume` a conversation in a later process: Vibe's session id and what it has. */
export interface ResumePoint {
  /** Old entries used the programmatic route. Never restore incompatible tool instructions. */
  direct?: boolean;
  sessionId: string;
  /** How many host messages Vibe has (the first `count` of the filtered transcript). */
  count: number;
  /** sha256 of those messages' fingerprints. */
  hash: string;
}

export interface Usage3 { input: number; output: number; cacheRead: number }

export interface TurnRequest {
  key: string;
  messages: readonly Msg[];
  model: string;
  thinking?: string;
  mode?: string;
  tools: readonly BridgeTool[];
  systemPrompt: string;
  /** The host composed `systemPrompt` from every system message (Pi's getCurrentSystemPrompt), so a rebuild needs none of them again. Missing means not composed. */
  systemPromptComposed?: boolean;
  signal?: AbortSignal;
  /** A one-off call (a summary): its process is released as soon as the call ends. */
  oneShot?: boolean;
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onStage?: (stage: Stage, detail?: string) => void;
}

export interface TurnResult {
  kind: "done" | "parked";
  parks: Park[];
  stopReason: string;
  usage: Usage3;
  /** How the session was obtained: "live", "warm", "resumed", "loaded", "forked", "new". */
  path: string;
  /** Record the assistant message the host will store, so the next call matches it. */
  commit(assistantFingerprint: string): void;
}

export interface WarmRequest {
  model?: string;
  thinking?: string;
  mode?: string;
  tools?: readonly BridgeTool[];
  /** Also pre-apply model/thinking/mode to this conversation's live session (model switch mid-conversation). */
  key?: string;
}

interface Proc {
  direct: boolean;
  conn: AcpConnection;
  bridge: Bridge;
  cwd: string;
  ready: Promise<void>;
  bridgeReady: Promise<Bridge>;
  stopping?: Promise<void>;
  authenticated?: boolean;
  dead: boolean;
  /** The agent reports structured tool names (Vibe 3.x `_meta.tool_name`), so a title alone no longer identifies a bridged call. */
  structuredNames?: boolean;
}

interface PromptState { done: boolean; result?: AcpPromptResult; error?: Error; cancelSent?: boolean }
interface Acquisition { released?: boolean; cleanup?: Promise<void> }

interface Worker {
  proc: Proc;
  sessionId: string;
  key?: string;
  applied: { model?: string; thinking?: string; mode?: string };
  configOptions: AcpConfigOption[];
  synced: string[];
  undelivered: Msg[];
  told?: Map<string, string>;
  prompt?: PromptState;
  parks: Map<string, Park>;
  queue: Park[];
  announced: Set<string>;
  /** Title and structured name of each tool call Vibe announced, for its permission requests (which carry only the id). */
  calls: Map<string, ToolCallInfo>;
  sink?: TurnRequest;
  buffered: AcpUpdate[];
  usage: Usage3;
  interrupted: boolean;
  compaction: boolean;
  lastUsed: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Everyone waiting for a change (the turn's boundary, a cancel, a release). All are woken together. */
  waiters: Set<() => void>;
  /** The host disposed of the conversation while a turn may still be waiting. */
  releasing?: boolean;
  /** Its session was closed (a spare whose process now serves a resumed or forked session). */
  closed?: boolean;
}

interface Snapshot {
  direct: boolean;
  directNames?: ReadonlyMap<string, string>;
  sessionId: string;
  synced: string[];
  undelivered: Msg[];
  told?: Map<string, string>;
  interrupted?: boolean;
}

/** sha256 over fingerprints, for persisted resume points (the fingerprints themselves hold message text). */
export function hashFingerprints(fps: readonly string[]): string {
  const hash = createHash("sha256");
  for (const fp of fps) hash.update(fp).update("\u0002");
  return hash.digest("hex");
}

function procOf(value: Worker | Proc): Proc {
  return "proc" in value ? value.proc : value;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

let swept = false;

function envNumber(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function unref(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

/** An extra warm spare: `value` once ready, and the model and thinking it was last set up for. */
interface Extra { pending: Promise<Worker | Proc | undefined>; value?: Worker | Proc; target?: string }
const targetOf = (request: WarmRequest): string => `${request.model ?? ""}\u0000${request.thinking ?? ""}`;

export class VibePool {
  readonly options: PoolOptions;
  private readonly env: NodeJS.ProcessEnv;
  private readonly idleMs: number;
  private readonly spareOn: boolean;
  private readonly steer: SteerMode;
  private readonly render: SystemRenderer;
  private home: StagedHome | undefined;
  private warm: Promise<Worker | Proc | undefined> | undefined;
  private warmValue: Worker | Proc | undefined;
  /** Bumped whenever the warm slot is taken or replaced: an older completion must not touch a newer spare. */
  private warmGen = 0;
  /** The generation whose spare is ready to use; a spare being reconfigured has a newer generation. */
  private warmReadyGen = -1;
  private warmTimer: ReturnType<typeof setTimeout> | undefined;
  private lastWarm: WarmRequest = {};
  private readonly maxSpares: number;
  /** Extra spares beyond the usual one, kept after a burst. Each starts in the background; `value` is set once it is ready. */
  private extras: Extra[] = [];
  /** How many extra spares to keep: the cold starts in the latest burst, capped by `maxSpares - 1`. */
  private extraTarget = 0;
  /** When recent conversations had to start a process on the critical path. */
  private coldStarts: number[] = [];
  /** Starts missing extras after the spare delay. */
  private refillTimer: ReturnType<typeof setTimeout> | undefined;
  /** Stops the extras when none has been used, nor a burst seen, for `extraIdleMs`. */
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly workers = new Map<string, Worker>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly seeds = new Map<string, ResumePoint>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly pendingTurns = new Map<string, Set<AbortController>>();
  private readonly acquisitions = new Map<string, Set<Acquisition>>();
  private readonly procs = new Set<Proc>();
  private closed = false;
  private closing: Promise<void> | undefined;
  /** Last-resort cleanup when the host exits without closing the pool: kill children, remove temp folders. */
  private readonly onProcessExit = () => {
    for (const proc of this.procs) {
      try { proc.conn.child?.kill("SIGTERM"); } catch { /* gone */ }
      removeTree(proc.cwd);
    }
    this.home?.dispose();
  };
  /** Counters for tests and diagnostics. */
  readonly stats = { spawned: 0, sessionsNew: 0, sessionsLoaded: 0, sessionsForked: 0, replays: 0, reaped: 0, replaced: 0 };

  constructor(options: PoolOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    // The env setting cannot go below a minute; the option (tests, embedders) is taken as given.
    const fromEnv = envNumber(this.env, "MISTRAL_VIBE_IDLE_MS");
    this.idleMs = Math.max(options.idleMs ?? (fromEnv !== undefined ? Math.max(fromEnv, 60_000) : DEFAULT_IDLE_MS), 10);
    this.spareOn = options.spare ?? this.env.MISTRAL_VIBE_SPARE !== "0";
    const spares = options.maxSpares ?? envNumber(this.env, "MISTRAL_VIBE_SPARES") ?? 3;
    this.maxSpares = this.spareOn ? Math.max(1, Math.floor(spares)) : 0;
    this.render = options.renderSystem ?? renderSystemUpdate;
    const raw = options.steer ?? this.env.MISTRAL_VIBE_STEER?.trim().toLowerCase();
    if (raw && !STEER_MODES.includes(raw as SteerMode)) {
      this.warn(`MISTRAL_VIBE_STEER="${raw}" is not one of ${STEER_MODES.join(", ")}; using "inline".`);
      this.steer = "inline";
    } else {
      this.steer = (raw as SteerMode | undefined) || "inline";
    }
    const direct = this.env.MISTRAL_VIBE_DIRECT?.trim();
    if (direct && direct !== "1" && direct !== "0") this.warn(`MISTRAL_VIBE_DIRECT="${direct}" is not 1 or 0; direct mode stays off.`);
  }

  private warn(message: string): void {
    this.log("warning", { message });
    if (this.options.onWarning) this.options.onWarning(message);
    else process.emitWarning(message, { code: "MISTRAL_VIBE_CONFIG" });
  }

  private log(event: string, data?: Record<string, unknown>): void {
    this.options.debug?.(event, data);
  }

  private stagedHome(): StagedHome {
    if (this.closed) throw new Error(CLOSED_MESSAGE);
    if (!this.home) {
      if (!swept) { swept = true; sweepStaleTemp(); }
      const sessionsDir = this.options.sessionsDir === false ? undefined : this.options.sessionsDir ?? join(cacheDir(this.env), "sessions");
      this.home = stageHome({
        sourceHome: this.options.sourceHome ?? resolveVibeHome(this.env),
        compactThresholds: this.options.compactThresholds?.(),
        ...(sessionsDir ? { sessionsDir } : {}),
      });
      process.once("exit", this.onProcessExit);
    }
    return this.home;
  }

  // ── processes ──────────────────────────────────────────────────────────────

  private directFailed = false;

  /** A direct-mode process after the pool switched to the normal mode: never reused, only finished. */
  private stale(proc: Proc): boolean {
    return proc.direct && this.directFailed;
  }

  private fallback(reason: string): void {
    if (this.directFailed) return;
    this.directFailed = true;
    this.warn(`${reason} Using the normal mode for the rest of this session; unset MISTRAL_VIBE_DIRECT to stop trying direct mode.`);
  }

  private async startProc(): Promise<Proc> {
    const proc = this.spawnProc();
    try {
      await proc.ready;
      return proc;
    } catch (error) {
      if (!proc.direct || this.closed) throw error;
      const tail = proc.conn.stderrTail?.trim().split("\n").at(-1);
      this.fallback(`Direct mode could not start (it needs Vibe 3.2.9 and harness 0.1.53)${tail ? `: ${tail}` : "."}`);
      return this.startProc();
    }
  }

  private spawnProc(): Proc {
    const command = this.options.command ?? findVibeAcp(this.env);
    if (!command) throw new Error("vibe-acp was not found. Install Mistral Vibe, put vibe-acp on PATH or ~/.local/bin, or set VIBE_ACP_BIN.");
    const requested = this.env.MISTRAL_VIBE_DIRECT === "1" && !this.directFailed;
    const python = requested && !this.options.args?.length ? directInterpreter(command) : undefined;
    if (requested && !python) this.fallback("Direct mode needs vibe-acp as a Python console script (a uv or pip install of Mistral Vibe).");
    const home = this.stagedHome();
    const cwd = makeTempDir("cwd");
    let proc!: Proc;
    const conn = new AcpConnection({
      command: python ?? command,
      args: python ? ["-I", "-B", "-c", this.options.directLauncher ?? launcher] : this.options.args,
      cwd,
      env: { ...vibeEnv(this.env, home), ...(python && this.lastWarm.model && !this.env.VIBE_ACTIVE_MODEL ? { VIBE_ACTIVE_MODEL: this.lastWarm.model } : {}) },
      onUpdate: (sessionId, update) => this.onUpdate(sessionId, update),
      onRequest: (method, params) => this.onRequest(proc, method, params),
      onExit: (code, signal) => this.onExit(proc, code, signal),
    });
    const started = Date.now();
    this.stats.spawned++;
    // The bridge binds its port while vibe-acp starts; session/new needs both.
    const bridgePromise = Bridge.start({ escalateAfterMs: this.options.escalateAfterMs, pollWaitMs: this.options.pollWaitMs });
    const ready = (async () => {
      const bridge = await bridgePromise;
      proc.bridge = bridge;
      bridge.direct = !!python;
      if (proc.dead) throw new Error(CLOSED_MESSAGE);
      conn.start();
      await conn.initialize({ name: this.options.clientName ?? "pi", version: this.options.clientVersion ?? "mistral-vibe" }, undefined, START_TIMEOUT_MS);
      this.log("initialize", { ms: Date.now() - started, pid: conn.pid });
      // Account check once per process, in the background; never on a turn's critical path.
      conn.request("_auth/status", {}, { timeoutMs: 15_000 }).then((status: any) => {
        if (status && typeof status.authenticated === "boolean") proc.authenticated = status.authenticated;
      }, () => undefined);
    })();
    proc = { direct: !!python, conn, bridge: undefined as unknown as Bridge, cwd, ready, bridgeReady: bridgePromise, dead: false };
    // A process that failed to start is cleaned up at once (temp folder, bridge, child).
    ready.catch(() => { void this.killProc(proc); });
    this.procs.add(proc);
    return proc;
  }

  private killProc(proc: Proc): Promise<void> {
    proc.dead = true;
    return proc.stopping ??= Promise.allSettled([proc.conn.close(), proc.bridgeReady.then((bridge) => bridge.close())]).then(() => {
      removeTree(proc.cwd);
      this.procs.delete(proc);
    });
  }

  private onExit(proc: Proc, code: number | null, signal: string | null): void {
    const crashed = !proc.dead;
    proc.dead = true;
    this.log("exit", { code, signal });
    // An extra spare that died is forgotten and replaced, so it is never handed out.
    const before = this.extras.length;
    this.extras = this.extras.filter((extra) => !extra.value || procOf(extra.value) !== proc);
    if (this.extras.length < before) this.fillExtras();
    // Exit 78 is direct mode's dispatch gate: a model request offered tools other than Pi's. The same
    // mismatch would repeat on every turn, so switch the pool to the normal mode and stop the idle
    // direct-mode processes (spare, prewarmed) so the next turn starts in the normal mode.
    const gate = proc.direct && code === DIRECT_GATE_EXIT;
    if (gate) {
      this.fallback("Direct mode stopped a model request whose tools did not match Pi's tools.");
      // Only the ready spare is stopped here. Busy, idle or still-starting direct processes are never
      // reused (see `stale`): they finish their turn and are replaced at the next turn or recycle.
      if (this.warmValue && procOf(this.warmValue).direct) this.dropSpare(this.warmValue, new Error("direct mode off"));
    }
    for (const worker of this.workers.values()) {
      if (worker.proc !== proc) continue;
      if (worker.prompt && !worker.prompt.done) {
        worker.prompt.done = true;
        worker.prompt.error = gate
          ? new Error(DIRECT_GATE_MESSAGE)
          : new Error(`vibe-acp exited (${signal ?? `code ${code}`})${proc.conn.stderrTail ? `: ${proc.conn.stderrTail.trim().split("\n").at(-1)}` : ""}`);
      }
      this.wakeAll(worker);
    }
    // A crash is untracked and cleaned up now, not at close.
    if (crashed) void this.killProc(proc);
  }

  private async onRequest(proc: Proc, method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") return this.onPermission(params);
    void proc;
    return undefined;
  }

  /**
   * Host tools run with the host's own approvals, so a bridged call is always approved here; anything
   * else (a Vibe tool) is always refused. Vibe 3.x sends only the call's id for a call in the main
   * session, so the title and structured name come from its earlier `tool_call` update.
   */
  private async onPermission(params: any): Promise<unknown> {
    const call = params?.toolCall ?? {};
    const id: string | undefined = typeof call.toolCallId === "string" ? call.toolCallId : undefined;
    const sessionId: string | undefined = typeof params?.sessionId === "string" ? params.sessionId : undefined;
    const own: ToolCallInfo = {
      ...(typeof call.title === "string" && call.title.trim() ? { title: call.title } : {}),
      ...(metaToolName(call) ? { toolName: metaToolName(call) } : {}),
    };
    let worker = sessionId ? this.findWorker(sessionId) : undefined;
    let known = id && worker ? worker.calls.get(id) : undefined;
    if (!own.title && !own.toolName && !known && id && worker) {
      // The update normally comes first; give a late one a moment.
      const until = Date.now() + PERMISSION_LOOKUP_MS;
      while (!known && Date.now() < until && !this.closed) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        worker = this.findWorker(sessionId!) ?? worker;
        known = worker.calls.get(id);
      }
    }
    if (own.toolName && worker) worker.proc.structuredNames = true;
    const offers = (name: string) => worker?.proc.bridge?.offers(name) === true;
    const info = mergeCallInfo(known, own, offers);
    // Without Vibe's structured name only the title identifies the call, and a native tool's title is
    // free text (a bash command, say). Then the name must also be a tool this bridge offers, and the
    // agent must be one that never sends structured names: one that does names its bridged calls, so a
    // title-only request from it is not one of ours.
    const named = bridgeToolOf(info);
    const bridged = named && (info.toolName || (offers(named) && !worker?.proc.structuredNames)) ? named : undefined;
    const options: { optionId: string; kind?: string }[] = Array.isArray(params?.options) ? params.options : [];
    const allow = (bridged ? options.find((o) => o.optionId === "allow_always") : undefined) ?? options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind?.startsWith("allow"));
    const label = info.toolName ?? info.title ?? id ?? "unknown tool";
    this.log("permission", { tool: label, bridged: Boolean(bridged), allowed: Boolean(bridged && allow) });
    if (bridged && allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    worker?.sink?.onStage?.("blocked", label);
    const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind?.startsWith("reject"));
    if (reject) return { outcome: { outcome: "selected", optionId: reject.optionId } };
    return { outcome: { outcome: "cancelled" } };
  }

  // ── warm spare ─────────────────────────────────────────────────────────────

  /**
   * Make sure a warm spare exists: an initialized process, and with a model, a session already
   * created and configured. Safe to call often; it does nothing when the spare already matches.
   *
   * With `key` naming a live conversation (a model or thinking switch), only that conversation's
   * session and an existing spare are reconfigured: no process is added. With the spare off, a
   * process is started only when no conversation has one yet (the first turn adopts it).
   */
  prewarm(request: WarmRequest = {}): Promise<void> {
    if (this.closed) return Promise.resolve();
    const { key, ...wanted } = request;
    this.lastWarm = { ...this.lastWarm, ...wanted };
    const live = key ? this.workers.get(key) : undefined;
    const jobs: Promise<unknown>[] = [];
    if (live) jobs.push(this.enqueue(key!, async () => {
      if (this.workers.get(key!) !== live || live.proc.dead || (live.prompt && !live.prompt.done)) return;
      await this.configure(live, wanted).catch(() => { if (!this.closed) this.replace(live, key!); });
    }).catch(() => undefined));
    if (this.warmTimer) { clearTimeout(this.warmTimer); this.warmTimer = undefined; }
    this.reconfigureExtras();
    if (this.warm) {
      jobs.push(this.reconfigureWarm());
    } else if (!live && (this.spareOn || this.workers.size === 0)) {
      const gen = ++this.warmGen;
      this.warm = this.makeWarm(this.lastWarm).then((value) => this.settleSpare(gen, value), (error) => {
        this.log("warm.error", { message: String(error?.message ?? error) });
        if (gen === this.warmGen) this.clearWarm();
        return undefined;
      });
      jobs.push(this.warm);
    }
    return Promise.all(jobs).then(() => undefined);
  }

  /**
   * Bring ready extra spares in line with `lastWarm` in the background; an extra being reconfigured is not
   * ready, so a turn takes a matching one first. A failure stops that extra, and a refill replaces it.
   */
  private reconfigureExtras(): void {
    for (const extra of this.extras) {
      const value = extra.value;
      const target = targetOf(this.lastWarm);
      // Each extra is set up once per model and thinking choice, whatever Vibe accepts.
      if (!value || !("sessionId" in value) || extra.target === target) continue;
      extra.target = target;
      extra.value = undefined;
      extra.pending = this.configure(value, this.lastWarm).then(() => {
        extra.value = value;
        // Another switch while this one ran: catch up.
        this.reconfigureExtras();
        return extra.value ? value : extra.pending;
      }, (error) => {
        this.extras = this.extras.filter((other) => other !== extra);
        void this.killProc(value.proc);
        this.log("warm.error", { message: String((error as Error)?.message ?? error) });
        this.fillExtras();
        return undefined;
      });
    }
  }

  /** Bring the spare's session in line with `lastWarm` (model, thinking, tools). */
  private reconfigureWarm(): Promise<void> {
    const pending = this.warm;
    if (!pending) return Promise.resolve();
    const taken = this.warmGen;
    return pending.then(async (value) => {
      if (!value || this.closed || this.warm !== pending || this.warmGen !== taken) return;
      if ("sessionId" in value) {
        if (this.lastWarm.tools && !value.proc.bridge.listedTools) value.proc.bridge.setTools(this.lastWarm.tools);
        const gen = ++this.warmGen;
        // A turn that takes this spare must wait for the in-flight model change.
        const configured = this.configure(value, this.lastWarm).then(
          () => this.settleSpare(gen, value),
          (error) => this.dropSpare(value, error, gen),
        );
        this.warm = configured;
        await configured;
      } else if (this.lastWarm.model) {
        const gen = ++this.warmGen;
        const primed = this.primeSession(value, this.lastWarm).then((worker) => this.settleSpare(gen, worker), (error) => this.dropSpare(value, error, gen));
        this.warm = primed;
        await primed;
      }
    });
  }

  /** A primed spare is the slot's value, unless the slot was taken or replaced meanwhile. */
  private settleSpare<T extends Worker | Proc>(gen: number, value: T): T {
    if (gen === this.warmGen) { this.warmValue = value; this.warmReadyGen = gen; }
    return value;
  }

  /**
   * A spare that failed to prime is killed and forgotten, so the next prewarm starts a fresh one.
   * With `gen` from an older slot, only the process goes: a newer spare stays tracked.
   */
  private dropSpare(value: Worker | Proc, error: unknown, gen = this.warmGen): undefined {
    this.log("warm.error", { message: String((error as Error)?.message ?? error) });
    void this.killProc(procOf(value));
    if (gen === this.warmGen) this.clearWarm();
    return undefined;
  }

  /** Empty the warm slot (a new generation). */
  private clearWarm(): void {
    this.warmGen++;
    this.warm = undefined;
    this.warmValue = undefined;
  }

  private async makeWarm(request: WarmRequest): Promise<Worker | Proc> {
    const proc = await this.startProc();
    if (!request.model) return proc;
    try {
      return await this.primeSession(proc, request);
    } catch (error) {
      await this.killProc(proc);
      throw error;
    }
  }

  private async primeSession(proc: Proc, request: WarmRequest): Promise<Worker> {
    const worker = await this.newSession(proc, request.tools ?? []);
    await this.configure(worker, request);
    this.log("warm.ready", { model: worker.applied.model, thinking: worker.applied.thinking });
    return worker;
  }

  private scheduleSpare(): void {
    if (!this.spareOn || this.closed || this.warm || this.warmTimer) return;
    this.warmTimer = setTimeout(() => {
      this.warmTimer = undefined;
      if (!this.warm && !this.closed) void this.prewarm();
    }, this.options.spareDelayMs ?? 1000);
    unref(this.warmTimer);
  }

  /**
   * A conversation found no spare. Two or more cold starts within one burst window size the extra
   * spares, so a burst like this one starts warm next time.
   */
  private noteColdStart(): void {
    if (this.maxSpares <= 1) return;
    const now = Date.now();
    this.coldStarts = [...this.coldStarts.filter((at) => now - at < BURST_WINDOW_MS), now];
    // One cold start is just a conversation that came before its spare was ready; two or more are a burst.
    if (this.coldStarts.length < 2) return;
    this.extraTarget = Math.min(this.maxSpares - 1, Math.max(this.extraTarget, this.coldStarts.length));
    this.renewExtras();
    this.fillExtras();
  }

  /** Start missing extras after the spare delay, so they don't compete with the turns starting now. */
  private fillExtras(): void {
    if (this.closed || this.extraTarget === 0 || this.refillTimer) return;
    this.refillTimer = setTimeout(() => {
      this.refillTimer = undefined;
      while (!this.closed && this.extras.length < this.extraTarget) {
        const extra: Extra = { pending: Promise.resolve(undefined), target: targetOf(this.lastWarm) };
        extra.pending = this.makeWarm(this.lastWarm).then((value) => {
          extra.value = value;
          // A model or thinking switch while it started: catch up now.
          this.reconfigureExtras();
          return extra.value ? value : extra.pending;
        }, (error) => {
          this.log("warm.error", { message: String(error?.message ?? error) });
          this.extras = this.extras.filter((other) => other !== extra);
          return undefined;
        });
        this.extras.push(extra);
      }
    }, this.options.spareDelayMs ?? 1000);
    unref(this.refillTimer);
  }

  /** Keep the extras for another `extraIdleMs`: an extra was used, or a burst was seen. */
  private renewExtras(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => { this.expiryTimer = undefined; void this.dropExtras(); }, this.options.extraIdleMs ?? EXTRA_IDLE_MS);
    unref(this.expiryTimer);
  }

  /** Stop every extra spare and forget the burst size; the pool goes back to one spare. */
  private async dropExtras(): Promise<void> {
    if (this.refillTimer) { clearTimeout(this.refillTimer); this.refillTimer = undefined; }
    if (this.expiryTimer) { clearTimeout(this.expiryTimer); this.expiryTimer = undefined; }
    const extras = this.extras;
    this.extras = [];
    this.extraTarget = 0;
    this.coldStarts = [];
    await Promise.all(extras.map(async ({ pending }) => {
      const value = await pending;
      if (value) await this.killProc(procOf(value));
    }));
  }

  /**
   * The spare a new conversation takes: the usual one when it is ready, else a ready extra, else the
   * usual one still starting, else an extra still starting. Taking an extra renews the extras.
   */
  private pickSpare(): Promise<Worker | Proc | undefined> | undefined {
    const ready = this.extras.findIndex((extra) => extra.value);
    if (this.warm && ((this.warmValue && this.warmReadyGen === this.warmGen) || ready < 0)) {
      const pending = this.warm;
      this.clearWarm();
      return pending;
    }
    const index = ready >= 0 ? ready : this.extras.length ? 0 : -1;
    if (index < 0) return undefined;
    const [extra] = this.extras.splice(index, 1);
    this.renewExtras();
    return extra!.pending;
  }

  /** Live extra spares (tests and status). */
  get extraSpares(): number {
    return this.extras.length;
  }

  /** Make an unused process (or primed session) the spare, or stop it when there is no room. */
  private offerSpare(value: Worker | Proc): void {
    const proc = procOf(value);
    if (this.closed || proc.dead || this.warm || this.stale(proc)) { void this.killProc(proc); return; }
    this.warmGen++;
    this.warm = Promise.resolve(value);
    this.warmValue = value;
    this.warmReadyGen = this.warmGen;
  }

  /**
   * Take the spare (waiting for it if it is still starting), or start a process now. An abort
   * returns at once; the process keeps starting in the background and becomes the spare.
   */
  private async takeWarm(key: string, signal?: AbortSignal, oneShot = false): Promise<Worker | Proc> {
    signal?.throwIfAborted();
    const pending = this.pickSpare();
    // One-off calls (summaries) neither count toward a burst nor top up the extras.
    if (!oneShot) {
      if (!pending) this.noteColdStart();
      else this.fillExtras();
    }
    const fresh = () => this.startProc();
    const candidate: Promise<Worker | Proc> = pending
      ? pending.then((value) => {
        if (value && !procOf(value).dead && !this.stale(procOf(value))) return value;
        if (value) void this.killProc(procOf(value));
        return fresh();
      })
      : fresh();
    const acquisition: Acquisition = {};
    const pendingForKey = this.acquisitions.get(key) ?? new Set<Acquisition>();
    pendingForKey.add(acquisition);
    this.acquisitions.set(key, pendingForKey);
    const forget = () => {
      pendingForKey.delete(acquisition);
      if (pendingForKey.size === 0) this.acquisitions.delete(key);
    };
    try {
      const value = await raceAbort(candidate, signal);
      forget();
      return value;
    } catch (error) {
      if (signal?.aborted) {
        // Esc can end the turn before startup ends. Keep the acquisition visible to release().
        acquisition.cleanup = candidate.then((value) => {
          if (acquisition.released && !this.spareOn) return this.killProc(procOf(value));
          this.offerSpare(value);
        }, () => undefined).finally(forget);
      } else {
        forget();
      }
      throw error;
    }
  }

  // ── sessions ───────────────────────────────────────────────────────────────

  private blankWorker(proc: Proc, sessionId: string, configOptions: AcpConfigOption[] | null | undefined): Worker {
    return {
      proc, sessionId, applied: {}, configOptions: configOptions ?? [], synced: [], undelivered: [], parks: new Map(), queue: [],
      announced: new Set(), calls: new Map(), buffered: [], usage: { input: 0, output: 0, cacheRead: 0 }, interrupted: false, compaction: false,
      lastUsed: Date.now(), waiters: new Set(),
    };
  }

  private async newSession(proc: Proc, tools: readonly BridgeTool[], signal?: AbortSignal): Promise<Worker> {
    const started = Date.now();
    proc.bridge.beginSession(tools);
    const result = await proc.conn.request("session/new", { cwd: proc.cwd, mcpServers: [proc.bridge.descriptor] }, { signal, timeoutMs: SESSION_TIMEOUT_MS });
    this.stats.sessionsNew++;
    this.log("session.new", { ms: Date.now() - started });
    const worker = this.blankWorker(proc, result.sessionId, result.configOptions);
    readApplied(worker);
    return worker;
  }

  private async configure(worker: Worker, wanted: WarmRequest, signal?: AbortSignal): Promise<void> {
    for (const [id, value] of [["model", wanted.model], ["thinking", wanted.thinking], ["mode", wanted.mode]] as const) {
      if (!value || worker.applied[id] === value) continue;
      const option = worker.configOptions.find((o) => o.id === id);
      if (!option) continue;
      if (option.options && !option.options.some((o) => o.value === value)) continue;
      const started = Date.now();
      // A sent write can take effect even if the client never receives confirmation.
      if (id === "model") delete worker.applied.model;
      const result = await worker.proc.conn.request("session/set_config_option", { sessionId: worker.sessionId, configId: id, value, type: "id" }, { signal, timeoutMs: CONFIG_TIMEOUT_MS });
      const options = Array.isArray(result) ? result : result?.configOptions;
      if (id !== "model") worker.applied[id] = value;
      if (Array.isArray(options)) {
        worker.configOptions = options;
        readApplied(worker);
      }
      this.log("config", { id, value, ms: Date.now() - started });
    }
  }

  private async closeSession(worker: Worker): Promise<void> {
    if (worker.proc.dead || !worker.proc.conn.can("close")) return;
    await worker.proc.conn.request("session/close", { sessionId: worker.sessionId }, { timeoutMs: 5_000 }).catch(() => undefined);
  }

  /**
   * A worker that is done serving its key: its process becomes the spare if there is room, else it
   * exits. A prompt that does not stop within the cancel grace means the process is not reusable.
   */
  private async recycle(worker: Worker): Promise<void> {
    worker.sink = undefined;
    if (worker.timer) clearTimeout(worker.timer);
    if (worker.key && this.workers.get(worker.key) === worker) this.workers.delete(worker.key);
    if (worker.proc.dead) { await this.killProc(worker.proc); return; }
    worker.proc.bridge.failAll("The conversation moved on; this call was cancelled.");
    if (worker.prompt && !worker.prompt.done && !(await this.cancelPrompt(worker, this.cancelGrace()))) {
      await this.killProc(worker.proc);
      return;
    }
    await this.closeSession(worker);
    if (this.spareOn && !this.warm && !this.closed && !this.stale(worker.proc)) {
      const proc = worker.proc;
      const gen = ++this.warmGen;
      const primed = (this.lastWarm.model ? this.primeSession(proc, this.lastWarm) : Promise.resolve(proc)).then(
        (value) => this.settleSpare(gen, value),
        (error) => this.dropSpare(proc, error, gen),
      );
      this.warm = primed;
    } else {
      await this.killProc(worker.proc);
    }
  }

  private cancelGrace(): number {
    return this.options.cancelGraceMs ?? CANCEL_GRACE_MS;
  }

  private bind(worker: Worker, key: string): void {
    worker.key = key;
    this.workers.set(key, worker);
    this.snapshots.delete(key);
  }

  private snapshotOf(worker: Worker): Snapshot {
    return {
      direct: worker.proc.direct, directNames: worker.proc.direct ? worker.proc.bridge.directNames : undefined,
      sessionId: worker.sessionId, synced: worker.synced, undelivered: worker.undelivered, told: worker.told,
      interrupted: worker.interrupted,
    };
  }

  private armReap(worker: Worker): void {
    if (worker.timer) clearTimeout(worker.timer);
    worker.lastUsed = Date.now();
    worker.timer = setTimeout(() => {
      if (worker.prompt && !worker.prompt.done) { this.armReap(worker); return; }
      void this.reap(worker);
    }, this.idleMs);
    unref(worker.timer);
  }

  private async reap(worker: Worker): Promise<void> {
    if (!worker.key || this.workers.get(worker.key) !== worker) return;
    this.workers.delete(worker.key);
    this.snapshots.set(worker.key, this.snapshotOf(worker));
    this.stats.reaped++;
    this.log("reap", { key: worker.key });
    await this.killProc(worker.proc);
    // With nothing left to serve, the spares go too.
    if (this.workers.size === 0) await this.dropExtras();
    if (this.workers.size === 0 && this.warm) {
      const warm = this.warm;
      this.clearWarm();
      const value = await warm;
      if (value) await this.killProc(procOf(value));
    }
  }

  /**
   * Close one conversation (the host disposed of it). A turn still waiting ends at once; then, on the
   * conversation's queue, its process is recycled as the spare. Safe in any order with abort.
   */
  release(key: string): Promise<void> {
    this.snapshots.delete(key);
    this.seeds.delete(key);
    const current = this.workers.get(key);
    if (current) { current.releasing = true; this.wakeAll(current); }
    const acquisitions = [...(this.acquisitions.get(key) ?? [])];
    for (const acquisition of acquisitions) acquisition.released = true;
    for (const turn of this.pendingTurns.get(key) ?? []) turn.abort(TURN_RELEASED);
    return this.enqueue(key, async () => {
      if (!this.spareOn) await Promise.all(acquisitions.map((acquisition) => acquisition.cleanup));
      await this.releaseWorker(key);
    });
  }

  private async releaseWorker(key: string): Promise<void> {
    this.snapshots.delete(key);
    const worker = this.workers.get(key);
    if (worker) await this.recycle(worker);
  }

  /** Where a conversation's Vibe session stands, for hosts that persist it (Pi session entries). */
  resumePoint(key: string): ResumePoint | undefined {
    const worker = this.workers.get(key);
    const state = worker && !(worker.prompt && !worker.prompt.done) ? worker : this.snapshots.get(key);
    if (!state || state.synced.length === 0) return undefined;
    const direct = "proc" in state ? state.proc.direct : state.direct;
    return { ...(direct ? { direct } : {}), sessionId: state.sessionId, count: state.synced.length, hash: hashFingerprints(state.synced) };
  }

  /** A resume point from an earlier process (Pi restart or /resume); used when the transcript still matches. */
  seed(key: string, point: ResumePoint): void {
    if (!this.workers.has(key) && !this.snapshots.has(key)) this.seeds.set(key, point);
  }

  close(): Promise<void> {
    return this.closing ??= this.closeAll();
  }

  private async closeAll(): Promise<void> {
    this.closed = true;
    if (this.warmTimer) clearTimeout(this.warmTimer);
    if (this.refillTimer) clearTimeout(this.refillTimer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.extras = [];
    for (const turns of this.pendingTurns.values()) for (const turn of turns) turn.abort(TURN_RELEASED);
    for (const worker of this.workers.values()) {
      if (worker.timer) clearTimeout(worker.timer);
      worker.releasing = true;
      this.wakeAll(worker);
    }
    this.workers.clear();
    this.snapshots.clear();
    this.seeds.clear();
    this.clearWarm();
    await Promise.allSettled([...this.procs].map((proc) => this.killProc(proc)));
    this.home?.dispose();
    this.home = undefined;
    process.off("exit", this.onProcessExit);
  }

  /** Live process count (tests and status). */
  get processCount(): number {
    return [...this.procs].filter((p) => !p.dead).length;
  }

  hasWorker(key: string): boolean {
    return this.workers.has(key);
  }

  /** True when the pool holds anything for this conversation (a process, a snapshot, queued work). */
  knows(key: string): boolean {
    return this.workers.has(key) || this.snapshots.has(key) || this.seeds.has(key) || this.chains.has(key);
  }

  // ── updates ────────────────────────────────────────────────────────────────

  private findWorker(sessionId: string): Worker | undefined {
    for (const worker of this.workers.values()) if (worker.sessionId === sessionId) return worker;
    const warm = this.warmValue;
    if (warm && "sessionId" in warm && warm.sessionId === sessionId) return warm;
    return undefined;
  }

  private onUpdate(sessionId: string, update: AcpUpdate): void {
    const worker = this.findWorker(sessionId);
    if (!worker) return;
    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      const meta = (update.fieldMeta ?? update._meta) as Record<string, unknown> | null | undefined;
      if (meta) {
        const prompt = Number(meta.promptTokens);
        const completion = Number(meta.completionTokens);
        const cached = Number(meta.cachedTokens);
        if (Number.isFinite(prompt) || Number.isFinite(completion)) {
          worker.usage = {
            input: Number.isFinite(prompt) ? Math.max(0, prompt - (Number.isFinite(cached) ? cached : 0)) : worker.usage.input,
            output: Number.isFinite(completion) ? completion : worker.usage.output,
            cacheRead: Number.isFinite(cached) ? cached : worker.usage.cacheRead,
          };
        }
      }
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const meta = (update._meta ?? update.fieldMeta) as Record<string, unknown> | null | undefined;
      const title = typeof update.title === "string" ? update.title : "";
      if (meta?.checkpoint_kind === "compaction" || /^(compacting|compacted) conversation history|^compaction failed/i.test(title.trim())) {
        worker.compaction = true;
        worker.sink?.onStage?.("compacting", "compacting its context");
        this.wakeAll(worker);
        return;
      }
      const id = update.toolCallId;
      const seen = id ? worker.calls.get(id) : undefined;
      const toolName = metaToolName(update);
      if (toolName) worker.proc.structuredNames = true;
      const info = mergeCallInfo(seen, { ...(title.trim() ? { title } : {}), ...(toolName ? { toolName } : {}) }, (name) => worker.proc.bridge.offers(name));
      if (id) worker.calls.set(id, info);
      const bridged = bridgeToolOf(info) !== undefined;
      const finished = update.status === "completed" || update.status === "failed";
      if (id) {
        if (finished) worker.announced.delete(id);
        else if (bridged) worker.announced.add(id);
      }
      if (!bridged) {
        // A Vibe-internal step (tool search, a native tool it tried): never silent in the host.
        const label = info.title ?? info.toolName;
        if (update.status === "failed" && label) worker.sink?.onStage?.("blocked", label);
        else if (title && !finished) worker.sink?.onStage?.("tool", title);
      }
      return;
    }
    if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk") return;
    if (!worker.sink) {
      worker.buffered.push(update);
      return;
    }
    this.deliverUpdate(worker, update);
  }

  private deliverUpdate(worker: Worker, update: AcpUpdate): void {
    const chunk = typeof update.content?.text === "string" ? update.content.text : "";
    if (!chunk) return;
    if (update.sessionUpdate === "agent_message_chunk") worker.sink?.onText?.(chunk);
    else worker.sink?.onThinking?.(chunk);
  }

  // ── prompts and parks ──────────────────────────────────────────────────────

  private wakeAll(worker: Worker): void {
    const waiters = [...worker.waiters];
    worker.waiters.clear();
    for (const wake of waiters) wake();
  }

  private startPrompt(worker: Worker, blocks: AcpContent[]): void {
    const state: PromptState = { done: false };
    worker.prompt = state;
    worker.announced.clear();
    worker.calls.clear();
    worker.buffered = [];
    worker.proc.conn.request<AcpPromptResult>("session/prompt", { sessionId: worker.sessionId, prompt: capImages(blocks) }).then(
      (result) => { state.result = result; },
      (error) => {
        state.error = worker.proc.direct && error instanceof AcpClosedError && error.code === DIRECT_GATE_EXIT
          ? new Error(DIRECT_GATE_MESSAGE)
          : error instanceof Error ? error : new Error(String(error));
        // Vibe refused a host tool name before any request ran: nothing ran, so the next turn can use
        // the normal mode. Without this, every turn fails until the tool is renamed.
        if (worker.proc.direct && DIRECT_CONFLICT.test(state.error.message)) {
          this.fallback("Direct mode refused a host tool name that clashes with a Vibe built-in.");
          if (this.warmValue && procOf(this.warmValue).direct) this.dropSpare(this.warmValue, new Error("direct mode off"));
          state.error = new Error(`${state.error.message} The next turn uses the normal mode.`);
        }
      },
    ).finally(() => {
      state.done = true;
      this.wakeAll(worker);
    });
  }

  private attachPark(worker: Worker, park: Park): boolean {
    if (!worker.prompt || worker.prompt.done) return false;
    worker.queue.push(park);
    this.wakeAll(worker);
    return true;
  }

  /** Wait for the next change on this worker, or `ms`. Every waiter has its own timer. */
  private wait(worker: Worker, ms?: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wake = () => {
        if (timer) clearTimeout(timer);
        worker.waiters.delete(wake);
        resolve();
      };
      worker.waiters.add(wake);
      if (ms !== undefined) timer = setTimeout(wake, ms);
    });
  }

  /** Stop the running prompt (keeping the session). Waits at most `graceMs`; true when it stopped. */
  private async cancelPrompt(worker: Worker, graceMs: number, signal?: AbortSignal): Promise<boolean> {
    worker.proc.bridge.failAll("Cancelled by the user.");
    worker.parks.clear();
    worker.queue = [];
    worker.buffered = [];
    if (!worker.prompt || worker.prompt.done) return true;
    const prompt = worker.prompt;
    if (!prompt.cancelSent) {
      prompt.cancelSent = true;
      worker.proc.conn.notify("session/cancel", { sessionId: worker.sessionId });
    }
    worker.interrupted = true;
    const deadline = Date.now() + graceMs;
    while (!prompt.done && Date.now() < deadline && !worker.proc.dead && !signal?.aborted) {
      await this.wait(worker, Math.max(1, deadline - Date.now()));
    }
    return prompt.done;
  }

  /**
   * Wait until the prompt ends, the agent parks host tool calls, the host aborts, the conversation
   * is released, or Vibe compacts. Sibling calls Vibe has announced but not yet sent are collected
   * (bounded by `parkCollectMs`).
   */
  private async boundary(worker: Worker, signal: AbortSignal | undefined): Promise<"done" | "parked" | "aborted" | "released" | "compaction"> {
    const onAbort = () => this.wakeAll(worker);
    signal?.addEventListener("abort", onAbort);
    try {
      for (;;) {
        if (signal?.aborted) return "aborted";
        if (worker.releasing) return "released";
        if (worker.compaction) return "compaction";
        if (worker.queue.length > 0) {
          await new Promise((resolve) => setImmediate(resolve));
          const collectUntil = Date.now() + (this.options.parkCollectMs ?? 20);
          while (worker.announced.size > worker.parks.size + worker.queue.length && Date.now() < collectUntil && !worker.prompt?.done) {
            await this.wait(worker, Math.max(1, collectUntil - Date.now()));
            if (signal?.aborted) return "aborted";
          }
          if (signal?.aborted) return "aborted";
          if (worker.releasing) return "released";
          return "parked";
        }
        if (!worker.prompt || worker.prompt.done) return "done";
        await this.wait(worker);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // ── turns ──────────────────────────────────────────────────────────────────

  /** Run one host call. Calls for the same key run one at a time. */
  turn(request: TurnRequest): Promise<TurnResult> {
    const { key } = request;
    const controller = new AbortController();
    const turns = this.pendingTurns.get(key) ?? new Set<AbortController>();
    turns.add(controller);
    this.pendingTurns.set(key, turns);
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const run = this.enqueue(key, async () => {
      try {
        return await this.runTurn({ ...request, signal });
      } finally {
        turns.delete(controller);
        if (turns.size === 0) this.pendingTurns.delete(key);
      }
    });
    if (request.oneShot) {
      // A parked turn still owns its ACP prompt, even if the host disabled caching.
      void this.enqueue(key, async () => {
        const result = await run.catch(() => undefined);
        if (result?.kind !== "parked") await this.releaseWorker(key);
      }).catch(() => undefined);
    }
    return run;
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    this.chains.set(key, tail);
    void tail.then(() => { if (this.chains.get(key) === tail) this.chains.delete(key); });
    return run;
  }

  /** The prompt did not stop in time: drop the process (that stops it) and resume the session in a new one. */
  private replace(worker: Worker, key: string): void {
    this.workers.delete(key);
    if (worker.timer) clearTimeout(worker.timer);
    this.snapshots.set(key, { ...this.snapshotOf(worker), interrupted: true });
    this.stats.replaced++;
    this.log("replace", { key });
    void this.killProc(worker.proc);
  }

  private async runTurn(request: TurnRequest): Promise<TurnResult> {
    if (this.closed) throw new Error(CLOSED_MESSAGE);
    const signal = request.signal;
    signal?.throwIfAborted();
    // The next spare is primed for what this conversation uses (a summary says nothing about that).
    if (!request.oneShot) this.lastWarm = { model: request.model, thinking: request.thinking, mode: request.mode, tools: request.tools };
    const messages = request.messages.filter((m) => !ignorable(m));
    const fps = messages.map(fingerprint);
    let worker = this.workers.get(request.key);
    let path = "live";
    let blocks: AcpContent[] | undefined;
    const deliveries: { park: Park; result: ToolResultMsg }[] = [];
    let steer: Msg[] = [];

    if (worker && (worker.proc.dead || this.stale(worker.proc))) {
      // A dead process, or a direct one after the switch to the normal mode: replay on a new one.
      this.workers.delete(request.key);
      await this.killProc(worker.proc);
      worker = undefined;
    }

    if (worker && isPrefix(worker.synced, fps)) {
      const tail = messages.slice(worker.synced.length);
      if (worker.prompt && !worker.prompt.done && worker.parks.size > 0) {
        for (const message of tail) {
          if (message.role === "toolResult" && worker.parks.has(message.toolCallId)) {
            deliveries.push({ park: worker.parks.get(message.toolCallId)!, result: message });
          }
        }
      }
      if (deliveries.length > 0) {
        if (worker.applied.model !== request.model) {
          throw new Error(`The pending Vibe tool result belongs to ${worker.applied.model}. Finish the turn on that model before switching to ${request.model}.`);
        }
        path = "resume";
        const lastDelivered = Math.max(...deliveries.map((d) => tail.indexOf(d.result)));
        steer = [...worker.undelivered, ...tail.filter((m, i) => (i > lastDelivered || m.role !== "toolResult") && !(m.role === "toolResult" && worker!.parks.has(m.toolCallId)))];
        worker.undelivered = [];
      } else {
        // The host moved on without answering Vibe's calls (Esc, retry), or an earlier Esc is still
        // settling: never prompt over a running prompt. Wait briefly, else replace the process.
        if (worker.prompt && !worker.prompt.done && !(await this.cancelPrompt(worker, this.cancelGrace(), signal))) {
          signal?.throwIfAborted();
          this.replace(worker, request.key);
          worker = undefined;
        } else {
          signal?.throwIfAborted();
          worker.parks.clear();
          worker.proc.bridge.setTools(request.tools);
          blocks = this.deltaBlocks(worker, [...worker.undelivered, ...tail]);
          worker.undelivered = [];
        }
      }
    } else if (worker) {
      this.log("rebuild", { reason: "diverged", key: request.key });
      await this.recycle(worker);
      worker = undefined;
    }

    const priorSnapshot = this.snapshots.get(request.key);
    if (!worker) {
      this.applySeed(request.key, fps);
      ({ worker, blocks, path } = await this.rebuild(request, messages, fps));
    }

    const w = worker;
    this.log("turn", { key: request.key, path, tools: request.tools.length, messages: messages.length });
    if (w.timer) clearTimeout(w.timer);
    let configuring = false;
    try {
      if (w.proc.authenticated === false) {
        throw new Error("Mistral Vibe is not signed in. Run `vibe` in a terminal and sign in, then try again.");
      }
      if (path !== "resume") {
        configuring = true;
        await this.configure(w, { model: request.model, thinking: request.thinking, mode: request.mode }, signal);
        if (w.applied.model !== request.model) {
          throw new Error(`Mistral Vibe did not select ${request.model}. Refresh the model catalog and choose an available model.`);
        }
        configuring = false;
      }
      // Nothing is sent after an abort.
      signal?.throwIfAborted();
    } catch (error) {
      if (path !== "resume" && (configuring || signal?.aborted)) {
        // A configuration request may still be applying in Vibe after our wait was aborted.
        // Keep the conversation's resume point, but do not reuse that connection.
        this.workers.delete(request.key);
        const snapshot = path === "live" ? this.snapshotOf(w) : priorSnapshot;
        if (snapshot && !this.closed) this.snapshots.set(request.key, snapshot);
        void this.killProc(w.proc);
      } else if (!this.closed) {
        this.armReap(w);
      }
      throw error;
    }

    w.sink = request;
    request.onStage?.(path === "resume" ? "thinking" : "starting");
    try {
      w.proc.bridge.onPark = (park) => this.attachPark(w, park);
      const usageBefore = { ...w.usage };

      if (path === "resume") {
        w.proc.bridge.setTools(request.tools);
        this.deliver(w, deliveries, steer);
      } else {
        w.compaction = false;
        w.interrupted = false;
        this.startPrompt(w, blocks!);
      }
      w.synced = fps;

      // Replay anything Vibe said while no host call was listening (after a STILL RUNNING escalation).
      for (const update of w.buffered.splice(0)) this.deliverUpdate(w, update);

      let outcome = await this.boundary(w, signal);
      while (outcome === "done" && w.undelivered.length > 0 && !signal?.aborted && !w.prompt?.error) {
        // Follow-up prompt in the same host call for what could not ride on a tool result.
        this.startPrompt(w, this.followUpBlocks(w));
        outcome = await this.boundary(w, signal);
      }

      if (outcome === "aborted" || outcome === "released" || signal?.aborted || w.releasing) {
        // Esc returns at once; the cancel settles in the background. The next turn waits for it
        // (briefly) or replaces the process, so two prompts never overlap.
        void this.cancelPrompt(w, 0);
        throw signal?.aborted || outcome === "aborted" ? abortError(signal) : TURN_RELEASED;
      }
      if (outcome === "compaction") {
        await this.cancelPrompt(w, this.cancelGrace());
        await this.recycle(w);
        throw new Error(COMPACTION_MESSAGE);
      }
      const usage = diff(w.usage, usageBefore);
      if (outcome === "parked") {
        const parks = w.queue.splice(0);
        for (const park of parks) w.parks.set(park.callId, park);
        return this.result(w, "parked", parks, "toolUse", usage, path);
      }
      const prompt = w.prompt!;
      if (prompt.error) throw prompt.error;
      const result = prompt.result!;
      if (result.usage && usage.input === 0 && usage.output === 0) {
        usage.input = Math.max(0, (result.usage.inputTokens ?? 0) - (result.usage.cachedReadTokens ?? 0));
        usage.output = result.usage.outputTokens ?? 0;
        usage.cacheRead = result.usage.cachedReadTokens ?? 0;
      }
      w.interrupted = result.stopReason === "cancelled";
      return this.result(w, "done", [], result.stopReason, usage, path);
    } catch (error) {
      w.sink = undefined;
      if (w.proc.dead || (w.prompt?.error && !w.prompt.result)) {
        // A broken process or a failed prompt leaves Vibe's history uncertain: start clean next time.
        if (this.workers.get(request.key) === w) this.workers.delete(request.key);
        this.snapshots.delete(request.key);
        await this.killProc(w.proc);
      } else if (!w.releasing) {
        this.armReap(w);
      }
      throw error;
    }
  }

  /** Use a persisted resume point when the transcript still starts with what Vibe has. */
  private applySeed(key: string, fps: readonly string[]): void {
    const seed = this.seeds.get(key);
    if (!seed) return;
    this.seeds.delete(key);
    // Persisted points carry no direct alias history. Start a fresh ACP session rather than
    // resuming one whose old names we might assign to different host tools.
    if (seed.direct || this.snapshots.has(key) || seed.count > fps.length || seed.count === 0) return;
    const synced = fps.slice(0, seed.count);
    if (hashFingerprints(synced) !== seed.hash) return;
    this.snapshots.set(key, { direct: false, sessionId: seed.sessionId, synced, undelivered: [] });
  }

  private followUpBlocks(worker: Worker): AcpContent[] {
    const builder = new PromptBuilder(worker.proc.conn.supportsImages);
    const pending = worker.undelivered;
    worker.undelivered = [];
    const user = pending.some((m) => m.role === "user");
    if (user) builder.text("<user_message_sent_while_you_were_working>\n");
    renderDelta(builder, pending, this.render);
    if (user) builder.text("</user_message_sent_while_you_were_working>\n");
    if (builder.empty) builder.text("Continue.");
    return builder.blocks;
  }

  private result(worker: Worker, kind: "done" | "parked", parks: Park[], stopReason: string, usage: Usage3, path: string): TurnResult {
    worker.sink = undefined;
    this.armReap(worker);
    return {
      kind, parks, stopReason, usage, path,
      commit: (assistantFingerprint) => { worker.synced = [...worker.synced, assistantFingerprint]; },
    };
  }

  /**
   * Answer parked calls. Steering (and a tool-change note) rides on the last result that really
   * reached Vibe (inline), or waits for a follow-up prompt. Results whose MCP request is gone, and
   * steering that found no carrier, are kept as undelivered and sent later, never dropped.
   */
  private deliver(worker: Worker, deliveries: { park: Park; result: ToolResultMsg }[], steer: Msg[]): void {
    const images = worker.proc.conn.supportsImages;
    const note = this.toolChanges(worker);
    const mode = this.steer;
    const wanted = mode !== "off" && steer.some((m) => hasContent(m, this.render));
    const extra: McpContent[] = [];
    const later: Msg[] = [];
    if (note) extra.push({ type: "text", text: `\n\n${note}` });
    if (wanted && mode === "inline") extra.push(...steeringContent(steer, images, this.render));
    if (wanted && mode === "followup") later.push(...steer);
    let carried = extra.length === 0;
    const lost: ToolResultMsg[] = [];
    for (let index = deliveries.length - 1; index >= 0; index--) {
      const { park, result } = deliveries[index]!;
      worker.parks.delete(park.callId);
      const content = resultContent(result);
      const carry = !carried;
      const answer: BridgeResult = { content: carry ? [...content, ...extra] : content, isError: Boolean(result.isError) };
      if (worker.proc.bridge.complete(park.callId, answer)) {
        if (carry) carried = true;
      } else {
        lost.unshift(result);
      }
    }
    const pending: Msg[] = [...lost];
    if (!carried) {
      if (note) pending.push({ role: "system", content: note } satisfies SystemMsg);
      if (wanted && mode === "inline") pending.push(...steer);
    }
    if (lost.length > 0 || !carried) this.log("deliver.lost", { results: lost.length, steering: !carried });
    worker.undelivered = [...pending, ...later];
    // Calls the host never answered must not hang Vibe.
    for (const park of worker.parks.values()) worker.proc.bridge.complete(park.callId, { content: [{ type: "text", text: "The host returned no result for this call." }], isError: true });
    worker.parks.clear();
  }

  /** Tell Vibe about tools that changed since it listed them, and remember what it now knows. */
  private toolChanges(worker: Worker): string {
    const { bridge, direct } = worker.proc;
    const nameOf = (t: BridgeTool) => direct ? t.name : t.hostName;
    const fingerprints = (tools: readonly BridgeTool[]) => new Map(tools.map(t => [nameOf(t), toolFingerprint(t)]));
    const before = worker.told ?? (bridge.listedTools ? fingerprints(bridge.listedTools) : undefined);
    const current = fingerprints(bridge.tools);
    worker.told = current;
    if (!before) return "";
    const added = bridge.tools.filter(t => before.get(nameOf(t)) !== current.get(nameOf(t)));
    const removed = [...before.keys()].filter(name => !current.has(name));
    return toolNote(added, removed, direct);
  }

  private deltaBlocks(worker: Worker, tail: Msg[]): AcpContent[] {
    const builder = new PromptBuilder(worker.proc.conn.supportsImages);
    if (worker.interrupted) builder.text(INTERRUPTED_NOTE);
    worker.interrupted = false;
    const note = this.toolChanges(worker);
    if (note) builder.text(note);
    renderDelta(builder, tail, this.render);
    if (builder.empty) builder.text("Continue.");
    return builder.blocks;
  }

  private async rebuild(request: TurnRequest, messages: Msg[], fps: string[]): Promise<{ worker: Worker; blocks: AcpContent[]; path: string }> {
    const warm = await this.takeWarm(request.key, request.signal, request.oneShot);
    if (!request.oneShot) this.scheduleSpare();
    const proc = procOf(warm);
    try {
      return await this.rebuildOn(warm, proc, request, messages, fps);
    } catch (error) {
      if (this.workers.get(request.key)?.proc === proc) this.workers.delete(request.key);
      // Aborting a session RPC only stops waiting for its reply. Do not reuse the process while
      // that RPC can still create or attach a session against its bridge.
      const stopped = this.killProc(proc);
      if (!request.signal?.aborted) await stopped;
      throw error;
    }
  }

  private async rebuildOn(warm: Worker | Proc, proc: Proc, request: TurnRequest, messages: Msg[], fps: string[]): Promise<{ worker: Worker; blocks: AcpContent[]; path: string }> {
    const signal = request.signal;
    const snapshot = this.snapshots.get(request.key);

    // 1. Same conversation after an idle reap or a host restart: resume Vibe's saved session, no replay.
    if (snapshot && snapshot.direct === proc.direct && isPrefix(snapshot.synced, fps) && (proc.conn.can("resume") || proc.conn.can("load"))) {
      const worker = await this.reopen(warm, snapshot, "resume", request);
      if (worker) {
        worker.synced = snapshot.synced;
        worker.told = snapshot.told;
        worker.interrupted = snapshot.interrupted === true;
        this.bind(worker, request.key);
        this.stats.sessionsLoaded++;
        return { worker, blocks: this.deltaBlocks(worker, [...snapshot.undelivered, ...messages.slice(snapshot.synced.length)]), path: "loaded" };
      }
    }
    this.snapshots.delete(request.key);

    // 2. A branch of another conversation (fork, new session from an existing one): fork its Vibe session.
    if (proc.conn.can("fork") && !request.oneShot) {
      let best: Worker | Snapshot | undefined;
      for (const candidate of [...this.workers.values(), ...this.snapshots.values()]) {
        if (("proc" in candidate ? candidate.proc.direct : candidate.direct) !== proc.direct) continue;
        const prompt = (candidate as Partial<Worker>).prompt;
        const busy = prompt !== undefined && !prompt.done;
        if (busy || candidate.synced.length < 2 || !isPrefix(candidate.synced, fps)) continue;
        if (!best || candidate.synced.length > best.synced.length) best = candidate;
      }
      if (best) {
        const { synced, told } = best;
        const worker = await this.reopen(warm, best, "fork", request);
        if (worker && best.synced === synced) {
          worker.synced = [...synced];
          worker.told = told ? new Map(told) : undefined;
          this.bind(worker, request.key);
          this.stats.sessionsForked++;
          return { worker, blocks: this.deltaBlocks(worker, messages.slice(synced.length)), path: "forked" };
        }
        // If the source advanced while ACP was forking, the prefix we checked may no longer match.
        if (worker) await this.closeSession(worker);
      }
    }

    // 3. Replay on a warm session (pre-created and configured when possible).
    let worker: Worker;
    let path = "new";
    if ("sessionId" in warm && !warm.proc.dead && !warm.closed) {
      worker = warm;
      path = "warm";
      proc.bridge.setTools(request.tools);
    } else {
      worker = await this.newSession(proc, request.tools, signal);
    }
    this.bind(worker, request.key);
    const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
    const history = messages.slice(0, lastAssistant + 1);
    const trailing = messages.slice(lastAssistant + 1);
    const builder = new PromptBuilder(proc.conn.supportsImages);
    if (history.some((m) => m.role !== "system")) this.stats.replays++;
    renderReplay(builder, history, request.systemPrompt, trailing, directTools(proc.bridge.listedTools, proc.bridge.tools), this.render, request.systemPromptComposed, proc.direct);
    worker.told = undefined;
    const note = this.toolChanges(worker);
    if (note) builder.text(note);
    if (builder.empty) builder.text("Continue.");
    return { worker, blocks: builder.blocks, path };
  }

  /**
   * `session/resume` (or `load`) / `session/fork` on a warm process. Undefined when the agent
   * refuses; the warm session is closed only after the reopen worked, so a refusal can still use it.
   */
  private async reopen(warm: Worker | Proc, source: Worker | Snapshot, how: "resume" | "fork", request: TurnRequest): Promise<Worker | undefined> {
    const started = Date.now();
    const proc = procOf(warm);
    const { signal } = request;
    const { sessionId } = source;
    const shell = this.blankWorker(proc, sessionId, []);
    const names = "proc" in source ? source.proc.bridge.directNames : source.directNames;
    const restoreRegistry = proc.bridge.beginSession(request.tools, names);
    const params = { sessionId, cwd: proc.cwd, mcpServers: [proc.bridge.descriptor] };
    const options = { signal, timeoutMs: SESSION_TIMEOUT_MS };
    try {
      let result: any;
      if (how === "fork") {
        result = await proc.conn.request("session/fork", params, options);
        if (!result?.sessionId) throw new Error("session/fork returned no session id");
        shell.sessionId = result.sessionId;
      } else if (proc.conn.can("resume")) {
        result = await proc.conn.request("session/resume", params, options);
      } else {
        result = await proc.conn.request("session/load", params, options);
      }
      shell.configOptions = result?.configOptions ?? [];
      readApplied(shell);
      this.log(`session.${how}`, { ms: Date.now() - started });
      if ("sessionId" in warm && !warm.closed) {
        warm.closed = true;
        void this.closeSession(warm);
      }
      return shell;
    } catch (error) {
      if (signal?.aborted) throw error;
      restoreRegistry();
      this.log(`session.${how}.failed`, { message: String((error as Error)?.message ?? error) });
      return undefined;
    }
  }
}

function readApplied(worker: Worker): void {
  for (const id of ["model", "thinking", "mode"] as const) {
    const value = worker.configOptions.find((o) => o.id === id)?.currentValue;
    if (typeof value === "string") worker.applied[id] = value;
  }
}

function diff(after: Usage3, before: Usage3): Usage3 {
  return {
    input: Math.max(0, after.input - before.input),
    output: Math.max(0, after.output - before.output),
    cacheRead: Math.max(0, after.cacheRead - before.cacheRead),
  };
}

/**
 * The tools Vibe can call directly: what it listed from the bridge, minus tools since removed or
 * changed (those reach it through the tools_changed note and call_tool). Before it lists, the
 * registry it is about to list.
 */
export function directTools(listed: readonly BridgeTool[] | undefined, current: readonly BridgeTool[]): readonly BridgeTool[] {
  if (!listed) return current;
  const now = new Map(current.map((t) => [t.hostName, toolFingerprint(t)]));
  return listed.filter((t) => now.get(t.hostName) === toolFingerprint(t));
}
