# ADR-003: The bridge observes and relays; it carries no session policy

- **Status:** Accepted 2026-11-26. Implemented in `integrations/omp-extension`.
- **Scope:** the OMP extension ("the bridge"). No change to the companion, the app or the IPC schema.

## Context

Earlier builds of the bridge also enforced operator policy inside the OMP process: a cap on how many sessions could
run a model turn at once, a session log for other tools, and automatic promotion of queued messages behind a blocked
turn. Each needed its own configuration, some wrote outside the bridge's home directory, and the cap changed what
the bridge reported: a turn held by the cap was shown as idle.

Keeping that policy out of the bridge by letting another extension hold turns through a bridge interface was
designed and rejected. On OMP 19.2.1:

- OMP does not cancel a pending model-call hook. A hook that ignores its abort signal hangs Escape, Stop and `/new`.
- The order in which two extensions bind is not fixed. One can bind before the session exists and the other after
  the first frame, and only the late one is told the session started.
- A run can end without `agent_end`: `/clear` and `/new` abandon it, and a session subscriber sees nothing.
- One run spans pauses. A run waiting on a background job, a retry or a continuation after Stop is still the same
  run; a session subscriber sees `agent_pause`, not `agent_end`.

An interface that is correct under all four is larger than the policy it would carry.

## Decision

1. **The bridge reports and relays.** It never delays, refuses or reorders a turn, a tool call or a queued message
   on its own. It registers no `tool_call` hook and no model-call hook.
2. **No interface for other extensions.** Policy belongs in a separate OMP extension, which needs nothing from the
   bridge: it resolves the session the same way, and anything it changes (a queue, for instance) reaches the phone
   through the bridge's own polling. Tools outside the process use what the bridge already publishes: the host files
   under `$OMP_MOBILE_HOME/hosts/` and the IPC socket.
3. **Run state follows OMP's run-state listener** (`session.subscribeRunState`). A run opens when it reports
   `running` and closes when it reports `idle`, which covers a normal end, `/clear` and `/new`, and stays open across
   pauses. When a run closes the host drops that run's activity, start time and active tool calls. A host bound to a
   session whose run is already open (`session.isRunActive`) reports `running`. On an OMP without the listener,
   `agent_start` and `agent_end` bracket the run.
4. **`blocked_since` is observation only:** the sole active tool call of a running turn, when it is `wait`, the
   legacy `hub` with `op: "wait"`, or `task`. Nothing acts on it inside the bridge.
5. **The bridge writes only under `$OMP_MOBILE_HOME`.**

## Consequences

- A fresh install has nothing to configure and leaves no files elsewhere.
- The phone, the host summary and a raw snapshot agree on run state, because nothing overrides it.
- Kind `gate` stays in the `blocked_since` contract enum so summaries from older bridges still parse. Current
  bridges never send it.
- An operator who wants a concurrency cap, a session log or message promotion writes an OMP extension for it.

## Tests

`integrations/omp-extension/test/run-state.test.ts` replays the event streams above against a fake session;
`blocked-turn.test.ts` covers which tool calls are barriers; the integration test drives a real OMP.
