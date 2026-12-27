---
id: AgDR-0001
timestamp: 2026-12-27T13:54:15Z
agent: codex
model: gpt-6.2-sol
trigger: user-prompt
status: executed
---

# Keep worker ownership through cleanup

> In the context of Pi and Roam sharing an ACP process pool, facing lifetime and routing bugs, I decided to keep state with the component that already owns it, accepting a bounded wait at shutdown.

## Context

- Vibe caches MCP tool definitions, but the host can change its tools during a session.
- The pool can park a turn for a host tool or start one before it has a worker. Neither condition ends the host's turn.
- Detaching ACP children dropped the existing forced-exit timeout. A detached PID-only reaper cannot safely signal a process after its original owner exits.

## Options considered

| Option | Pros | Cons |
| --- | --- | --- |
| Keep existing bridge and pool ownership, wait for the bounded ACP shutdown | No new process or protocol. The same owner can check identities and finish cleanup. | Pi waits for Vibe to exit on shutdown. |
| Put each Vibe process under a separate supervisor and restart a session when tools change | Can preserve asynchronous shutdown and start each tool set with fresh names. | Adds a process and lifecycle protocol, and turns ordinary tool changes into session restarts. |

## Decision

Chosen: **Keep existing ownership**, because the bridge can preserve advertised tool names and the pool can track pending and parked turns without restarting a conversation or introducing a supervisor. Use the existing TERM-to-KILL deadline instead of a PID-only reaper.

## Consequences

- Previously advertised direct-mode names keep their meaning within the ACP session. Removed tools fail rather than changing destinations. Persisted direct-mode sessions replay when the saved checkpoint lacks alias history.
- The pool does not release a parked worker before its continuation, and disposal cancels startup even before a worker is bound.
- Shutdown may wait for graceful exit. The live smoke test can then inspect its own finished journal.

## Artifacts

- `core/bridge.ts`, `core/pool.ts`, `core/acp.ts`, `tests/live-smoke.mjs`
