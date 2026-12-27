# pi-mistral-vibe Architecture

## Purpose

Run Mistral Vibe as a model provider in Pi and Pi Roam while leaving tool execution and approval with the host.

## Scope and Assumptions

As of 2026-12-27. The shared core talks to a local `vibe-acp` installation over ACP. Direct mode is experimental and checks for supported Vibe and harness versions at startup.

## System Overview

Pi and Pi Roam adapt their model, transcript, and tool APIs to the same core. The core owns ACP workers and exposes the host's available tools over a loopback MCP bridge.

## Architecture Diagram

```mermaid
flowchart LR
    Host[Pi or Pi Roam] --> Core[Shared core]
    Core -->|ACP over stdio| Vibe[vibe-acp]
    Vibe -->|MCP over loopback HTTP| Bridge[Tool bridge]
    Bridge -->|Parked tool call| Core
    Core -->|Tool call and result| Host
```

## Runtime Entry Points

- `index.ts` registers the Pi provider and handles Pi session events.
- `roam/server.ts` serves the Roam model catalog. `roam/worker.ts` and `roam/runtime.ts` register the provider and prewarm sessions.

## Architectural Layers

- Host adapters call `core/provider.ts` to build the host's stream from Vibe output.
- `core/pool.ts` owns warm processes and conversation state. `core/acp.ts` owns child-process I/O and shutdown.
- `core/bridge.ts` advertises and dispatches tools. `core/direct.ts` adapts names for Vibe's direct-mode launcher.

## External Integrations

Pi supplies the extension API. Pi Roam supplies the plugin and worker APIs. The installed `vibe-acp` binary owns sign-in and provider requests.

## Core Data Flow (Current)

1. The host supplies the model, transcript, and current tool definitions. The pool adopts or opens a Vibe session and confirms the requested model before sending a new prompt.
2. A bridged tool call parks the ACP prompt. The host executes the call under its own approvals and returns the result to that prompt on the next provider call, regardless of cache policy.
3. Conversation disposal cancels queued or starting turns as well as running ones. Pool shutdown stops the children before writing back updated tokens and removing the staged home.

## Module Ownership Boundaries

- The host owns tool execution. The bridge owns advertised tool names and must not redirect an old name to a different tool within a Vibe session.
- The pool owns conversation and process lifetimes. `core/home.ts` stages and removes the private Vibe home; it does not supervise children.
- `tests/live-smoke.mjs` owns its generated fixture and separate host-tools journal. It does not expose a general-purpose file reader.

## Architecture Change Protocol

Check both Pi and Roam when changing shared worker or bridge behavior. Run `scripts/test.sh` and `tests/roam.sh`; use fake ACP workers for regression tests.

## Future Clarifications

Revisit nonblocking shutdown only if a process owner can enforce a deadline after the host exits without relying on PID-only polling.
