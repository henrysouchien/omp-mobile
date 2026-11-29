# @omp-mobile/omp-extension

OMP (oh-my-pi) extension that exposes the live OMP TUI session to the OMP Mobile companion. Observation and
prompting work on any OMP; the phone answer lane (`omp.answer-ui`) and `omp.command` follow the activation self-check
(see "OMP versions and the self-check" below) and are off with a reason when it fails. At
`session_start` it resolves the live `AgentSession` (`api.pi.AgentRegistry.global().get(ctx.agent.id)`,
identity-checked against `ctx.sessionManager`), then listens on a Unix socket and publishes a registration:

```
$OMP_MOBILE_HOME/hosts/                 (0700; OMP_MOBILE_HOME defaults to ~/.omp-mobile)
  <pid>-<8hex>.json                     HostRegistration (contracts ipc.ts), written atomically
  <pid>-<8hex>.sock                     NDJSON IPC socket (0600), companion is the client
  bridge-<pid>.log                      bridge diagnostics for OMP process <pid> (0600, ≤1 MiB per process)
```

Both registration files are removed in `session_shutdown` (also on `/exit`, SIGHUP/SIGTERM teardown), and
files left by dead earlier incarnations are deleted at the next start (their logs once older than 7 days).
The wire protocol is `packages/contracts/src/ipc.ts` (authoritative) and docs/PROTOCOL.md.

Only the main agent of a UI host registers; sub-agents and advisors never listen. Headless hosts
(`omp --print`) are skipped unless `OMP_MOBILE_BRIDGE_HEADLESS=1`.

The bridge also registers a tool named `ask` (`src/ask-tool.ts`) that overrides OMP's built-in and delegates to it
through `ctx.invokeTool`, so the terminal dialog is unchanged while a phone answer can settle it first. It is
registered inactive in every agent and activated at `session_start` only on the main agent of a UI host whose
native `ask` exists; the result is the `omp.answer-ui` capability. If OMP will not take the override (a surface
below is missing, or `registerTool` throws) the bridge logs `ask override unavailable` and runs without it.

## Runs and blocked turns

Runs (`BridgeHost`): `runState` follows OMP's run-state listener (`session.subscribeRunState`). A run opens when it
reports `running` and closes when it reports `idle`: at a normal end, and when `/clear` or `/new` abandons the run, for
which OMP sends no `agent_end`. A run stays open while it is paused on background work, retries or continues, so the
host keeps reporting `running` through those. When a run closes the host drops its activity, `turnStartedAt` and
active tool calls. A host bound to a session whose run is already open (`session.isRunActive`) reports `running`. On
an OMP without the listener, `agent_start` and `agent_end` bracket the run.

Blocked turns (`src/blocked-turn.ts`, `BridgeHost`): the host summary and `ipc.raw.snapshot.ok` carry
`blocked_since: null | {toolCallId, tool, kind, startedAt}` beside `queued` (older bridges omit it; the contract defaults
it to `null`). It is set only while `runState` is `running` and exactly one tool call is active (started, not ended; an
ended background `task` that keeps reporting does not count), and that call is a barrier: `kind: "wait"` for `wait` (and
legacy `hub` with `args.op === "wait"`), `"task"` for an active `task` call. Identity comes from the tool name and
arguments, never from prompt or activity text. `startedAt` is the ISO time the bridge saw `tool_execution_start`; a
concurrent edit or any second active call clears it, so landing work is never mistaken for a wait. The bridge only
reports this; it never moves or delivers queued messages on its own. Kind `"gate"` stays in the contract for bridges
that predate its removal.

Isolation: the observation bridge is meant to be installed ambiently, so its factory,
hooks, and socket, timer, session-subscription and IPC handlers catch and append to
`$OMP_MOBILE_HOME/hosts/bridge-<pid>.log` (created on first line; a successful start logs
`started <hostGeneration> on <socket>`). If the log file cannot be written the line goes to OMP's own logger
(`api.pi.logger`), else stderr. A failed start (e.g. unwritable home, socket path over 103 bytes) is logged
and leaves OMP running without a socket or registration.

## OMP versions and the self-check

OMP 19.0 is the floor (`OMP_MIN_VERSION` in `packages/contracts`). In an older OMP the factory registers nothing
(no hook, no tool, no socket) and writes one line saying which OMP is needed to `bridge-<pid>.log` and OMP's own
log. From 19.0 up, OMP versions are diagnostic, not a compatibility gate. At every main-session `session_start` the
bridge probes each OMP API and schema surface the answer and command lanes use. A missing surface turns off only
its lane, with the reason "OMP <version>: <surface>, … missing; update the bridge". The ask override also requires
ownership of the main agent's native ask in an interactive terminal. The manifest derives from those checks alone
(`laneSupport` in `src/omp-api.ts`), logged to `bridge-<pid>.log` as
`self-check {"ompVersion","ask","command","askRegistered","askOwned"}` whenever it changes.

The floor is the only version check. It exists so the bridge handles one form of `ask`: the HTML `<form>` argument
OMP has taken since 19.0, not the `questions[]` argument before it. There is no upper bound: an earlier range check
turned both lanes off on a release that passed every surface check. Presence and shape checks cannot prove
unchanged private behaviour; the tests that drive a real OMP remain the behaviour check.

| Lane | Surfaces probed (names as reported) |
| --- | --- |
| `omp.answer-ui` (`probeAskSurfaces`, `src/ask-tool.ts`) | `api.pi.AskTool` (constructible as `new AskTool({})`), `AskTool.label` / `.description` / `.loadMode`, `AskTool.parameters` with `html` as a string, `api.registerTool`, `api.getActiveTools`, `api.setActiveTools`, `session.extensionRunner.hasNativeTool`, `ctx.invokeTool` (the delegation context OMP builds for a re-registered built-in; probed where the session has a native `ask`) |
| `omp.command` (`probeCommandSurfaces`, `src/omp-api.ts`) | `api.getCommands`, `api.setSessionName`, `api.setThinkingLevel`, `api.setServiceTier`, `api.setModel`, `session.extensionRunner.createCommandContext`, `ctx.models.list`, `ctx.models.resolve`, `ctx.compact(options)` (takes the argument that carries `{ onComplete, onError }`) |

OMP's own ask renderer is not a surface the bridge uses: the override registers no render hooks and OMP draws its
generic tool card for `ask` calls. The dialog the user answers in the terminal is the native tool's. The bridge
imports nothing from `@oh-my-pi/pi-tui`: OMP 19.3 refuses to load an extension that imports its removed
subpaths (`/tools`, `/render`), even behind a `catch`, and the whole bridge then stays off.

Only presence and shape are observable without driving OMP: whether `ctx.compact` calls its receipt callbacks shows
only when it compacts (an OMP that never calls them answers `unknown`/`no-receipt`, never a false `admitted`), and
the ask override's model-visible text is pinned by `test/ask-tool.test.ts`.

### Probed OMP builds

QA history, not a gate: the builds the lanes were run against end to end. Builds older than the floor are left out.

| OMP | Date | Evidence |
| --- | --- | --- |
| 19.3.0 | 2026-11-28 | The workspace suites run against it, including the launches of a real OMP in tmux and this package's `test/integration.test.ts`. A bridge that imports the removed `@oh-my-pi/pi-tui` subpaths does not load in this build. |
| 19.2.1 | 2026-11-27 | The workspace suites run against it, including the launches of a real OMP in tmux (`apps/companion/test/launch.test.ts`) and this package's `test/integration.test.ts`. In daily use with several live sessions and a physical phone. |

## Build

```sh
bun run build        # → dist/omp-mobile-bridge.js (zod + contracts bundled; OMP itself comes from api.pi)
```

## Install

- Ambient (every OMP you start): copy or symlink the bundle into your agent extensions dir:
  `ln -s "$PWD/dist/omp-mobile-bridge.js" ~/.omp/agent/extensions/omp-mobile-bridge.js`
  (profiles: `~/.omp/profiles/<name>/agent/extensions/`). OMP loads extensions only at startup; an OMP
  launched without the extension cannot be attached later.
- Isolated run: `omp --trusted-extension /abs/path/dist/omp-mobile-bridge.js` (disables ambient extension
  discovery; cannot be combined with `-e`).

From the repository root, build and install a copied bundle with:

```sh
bun run --cwd integrations/omp-extension build
bun apps/companion/src/cli.ts install-extension --yes
```

The installer does not restart hosts. Start a new OMP process to load changed bridge code;
replacing the installed file, `/new`, and switching logical sessions do not reload an existing host.
Old hosts without `queueClearSupported: true` cannot safely perform snapshot-id queue clearing.

## Behaviour

The bridge is a thin **raw data pump** (`packages/contracts/src/ipc-raw.ts`): it forwards OMP's own session
messages, AgentSession events, bus frames and hook events as JSON-safe clones, and the companion projects them
into the phone contract. Bridges only reload when OMP restarts, so the raw layer is additive-only: presentation
changes belong in the companion (`apps/companion/src/projection/`), never here.

- `ipc.hello` → `ipc.hello.ok` with the host summary, capabilities manifest, `rawProtocol: 1` and
  `bridgeVersion` (`<package version>+<first 8 hex of sha256 of the bundle>`, hashed once when OMP imports it, so a
  bridge installed later never changes it; hash omitted if the bundle is unreadable). `ipc.subscribe` starts the
  `ipc.raw.event` stream (one contiguous per-host `seq`) and
  `ipc.host` whenever a summary field changes. Invalid frames get `ipc.error` (`invalid-message`, or
  `protocol-mismatch` for a hello with another protocol version).
- `ipc.raw.snapshot` → `ipc.raw.snapshot.ok` after every earlier event (coalesced events, queue and roster
  changes are sent first, so `seq` covers them): the newest ≤400 `session.messages` at absolute positions
  (`start`; halved down to 20 while the frame exceeds 8 MB), `streamMessage` (the assistant message still
  streaming, when not yet in `messages`), `tools` (latest `tool_execution_start`/`update` of each call still
  reporting; dropped on `tool_execution_end` or its toolResult `message_end` — a background `task` keeps
  reporting after both), `bus` (latest subagent frame per parent call/child/channel, ≤500), `approvals` (open
  `tool_approval_requested` events), `agents`, `queued`, `blocked_since`, `runState`, and `commands` / `models` /
  `thinkingLevels` (see "Host commands" below).
- Raw event bodies: `session` — AgentSession events `agent_start`, `agent_end` (without `messages`),
  `turn_start`, `message_start`, `message_update` (without `assistantMessageEvent`), `message_end`,
  `tool_execution_start|update|end`, `model_changed`, `auto_compaction_start|end`, `auto_retry_start|end`,
  `retry_fallback_applied|succeeded`, `notice`, `todo_reminder`, `irc_message` (IRC relay observations OMP
  paints but does not persist);
  `message_update`/`message_end` carry `index`, the message's absolute position. `message_update` (per message)
  and `tool_execution_update` (per tool call) are coalesced: latest wins, ≤20/s per key, and anything pending is
  flushed before any other event or snapshot. `bus` — `task:subagent:progress|lifecycle` frames. `hook` —
  `tool_approval_requested|resolved`. `messages` — messages OMP appended without `message_end` (e.g. `!cmd`),
  found by the 1 s reconcile tick while no run streams. `reset` — positions invalid, resnapshot:
  `session-switched` (logical session changed, with `previousLogicalSessionId`), `transcript-rewritten`
  (branch/tree, a shrinking history, or a message array that changed once `waitForSessionTransition` settled:
  OMP fires `session_switch` before it swaps in the resumed messages), `compacted`. `roster` / `queue` — full
  replacements when changed. `commands` — full replacement of `commands`, `models` and `thinkingLevels`, re-read at
  `session_start` (also a plugin reload), on a session change, `model_changed`, `agent_end`, after an
  `ipc.command` and before each snapshot, and sent when any of them changed.
- Clones (`src/raw.ts`): strings over 64 KiB keep their first and last 32 KiB around `…[N chars elided]…`;
  image blocks become `{ type: "image", mimeType, size, … }` without `data`; functions/symbols/undefined are
  dropped, bigints stringified, Dates ISO, cycles and nesting beyond 64 levels dropped. OMP stamps assistant
  messages with more fields after `message_end` (e.g. `contextSnapshot`), so a later snapshot's copy may carry
  extra fields.
- Host summary extras: `tmux` (`$TMUX` socket path + `$TMUX_PANE`, with the `$N` session id asked from that
  tmux server once at `session_start`; null outside tmux or if tmux is not on `PATH`), `sessionFile`
  (`session.sessionFile`), `blocked_since` and `queued`; OMP's status line: `thinkingLevel` (`auto` when auto thinking is on, else
  `session.thinkingLevel`), `context` (`getContextUsage()`: tokens, window, percent clamped to 0–100), `costUsd`
  (`getSessionStats().cost`) — re-read on the 1 s tick and on run/message/model/thinking/compaction events —,
  `git` (`git status --porcelain=v1 --branch` of the cwd, async, at most every 5 s; omitted outside a repository
  or on a detached HEAD) and `activity` (the working loader: `Working…` from `agent_start` with the turn's
  `startedAt`, then each tool's `intent`, `Retrying (n/m)`, `Compacting…`; cleared at `agent_end` and when the run closes).
- Roster rows carry OMP's registry `kind` and `status` (`running|idle|parked|aborted`), and for a running
  subagent `currentTool`, `currentToolArgs` (or its last intent), `elapsedMs` and `task` from its latest
  `task:subagent:progress` frame.
- `ipc.prompt` `mode`: every prompt goes through `session.prompt(text, {streamingBehavior})` with `followUp`
  for `mode: followUp` and `steer` otherwise. OMP ignores the behavior while idle (plain prompt) and queues
  with it while a run streams, so `auto` is the TUI's Enter. `admitted` once the run starts (`agent_start`/
  `turn_start`, counted only when no run was streaming) or the prompt is queued; `unknown` code `sent` when
  neither happened within 750 ms (OMP's pre-run work — usage preflight, key refresh, `before_agent_start`
  hooks — can take seconds on a real provider); `rejected` with `stale-session` when `logicalSessionId` is not
  the current one, `not-admitted` when OMP declined it, `host-busy` only if OMP still throws `AgentBusyError`.
- Host commands: the slash commands `session.prompt` itself runs, in its order (agent-session.ts
  `#tryExecuteExtensionCommand`, `#tryExecuteCustomCommand`, `expandSlashCommand`): `pi.getCommands()` source
  `extension` → `extension`, source `prompt` → `mcp` when the name is one of `session.mcpPromptCommands`, else
  `custom`; then `session.slashCommands` → `file`. First name wins; `skill` commands are left out (the TUI's
  input controller expands `/skill:x`, `session.prompt` does not). `models` is `ctx.models.list()` on a fresh
  command context (`provider/id` specs, `name` as label, deduplicated); `thinkingLevels` is `off` plus
  `session.getAvailableThinkingLevels()` for the current model in the contract's order (OMP's `max` has no
  contract level), or every contract level when OMP does not expose it. The host summary carries `commands` and
  `thinkingLevels` but not `models` (the catalog is large; the companion serves it on demand).
- Slash guard: TUI builtins (`/new`, `/model`, …) are handled by the TUI's input controller and would otherwise
  reach the model as literal text. Text starting with `/` is therefore admitted only if its command name (OMP's
  parse: up to the first space) is a host command; OMP runs it (locally, or as an expanded prompt for a file
  command) and it is answered as a prompt. Anything else is `rejected` / `slash-command-unsupported` without
  reaching OMP.
- Queue: raw `session.agent.peekSteeringQueue()` then `peekFollowUpQueue()` expose pending input including
  agent-attributed messages. Hidden custom companions remain hidden; custom chip text, the first text block,
  and image-only `[Image]` labels retain OMP's display semantics. Already-delivered live steering is not pending.
  Opaque host-local IDs bind to native message objects via a WeakMap, never queue position or text; reordering
  and equal-text arrivals cannot retarget an ID. Optional `queuedAt` is the native millisecond timestamp in ISO,
  not snapshot time. The queue is re-read on every session event, every 500 ms while running and before each
  snapshot; changes emit a `queue` body (full list) and an `ipc.host`. A queued prompt's `queue` body precedes
  its `ipc.result`.
- Host summaries and raw snapshots always publish `queueClearSupported`, true exactly when the runtime agent
  has `replaceQueue` and `peekFollowUpQueue`. Older bridges omit it; callers must require true.
  Optional `turnStartedAt` records when the run opened and lasts until it closes, independently of loader activity.
  It is unknown when attaching mid-run and resets on a logical-session change.
- `ipc.queue.clear {clientOperationId,logicalSessionId,ids}` synchronously removes only still-pending follow-up
  objects identified in a prior snapshot. It never aborts, prompts, edits steering, or removes a later equal-text
  arrival. Recognized contiguous hidden companions are bound to a visible entry when its ID is first captured.
  Clearing that still-pending entry also removes only its captured companion objects that remain pending;
  later hidden arrivals and unrelated hidden-only context survive, even after another snapshot refresh.
  No matched visible IDs means no mutation. `ipc.queue.clear.ok {clientOperationId,removed,remaining,runState}`
  reports removed visible queue entries and the full remaining displayed queue, not delivery proof. Missing APIs reject
  via `ipc.result` with `clear-unsupported`; stale sessions reject with `stale-session`, and runtime errors with
  `clear-failed`. An active turn stays active.
- `ipc.retire {messageId}` and `ipc.replace {messageId,text}` are session-fenced queue edits. They match the exact
  `[msg <messageId>]` token in user-authored text in either lane, including existing inline headers. Retire removes
  matches; replace substitutes the supplied full text at each match's existing position, retaining non-text blocks
  and message metadata. Both remove only recognized contiguous hidden-user companions immediately before a match.
  Replies `ipc.retire.ok` / `ipc.replace.ok` report the count, all remaining queue entries, and `delivered_hint`
  (true only for no match, never delivery proof). Missing queue APIs and failures are explicit
  `retire-unsupported|retire-failed` / `replace-unsupported|replace-failed`.
- `ipc.drain` merges all queued text-only user prompts, steering then follow-up, with `\n\n` between text blocks
  and prompts. Non-text/image-bearing user items and unrelated entries remain queued. In one synchronous block,
  it replaces the queues and submits exactly one `session.prompt` with `streamingBehavior: "followUp"` and
  `expandPromptTemplates: false`; it never interrupts a run or clears queues. Empty and over-100,000-UTF-16-unit
  merges reject before mutation (`drain-empty|drain-too-large`). It uses ordinary prompt admission receipts;
  rejection before enqueue restores removed entries at their original indices without overwriting newer input.
  Counts belong to the caller's before/after snapshots, not a success detail.
- `ipc.session.new` / `ipc.session.switch {sessionFile}` run `newSession()` / `switchSession()` on a fresh
  `session.extensionRunner.createCommandContext()` (the TUI's own handlers, same process), then answer after
  `waitForSessionTransition()`. Refusals: `host-busy` while a run streams or a transition is applying (the
  user's turn is never aborted); `cwd-mismatch` unless the file sits directly in the live session's sessions
  directory (OMP keeps one per cwd; symlinks resolved) and its header records the host's `cwd` (fails closed:
  no header or no `cwd` is refused, as is any switch from a `--no-session` host); `not-found` for a
  missing/unreadable/non-regular file there (opened non-blocking, so a FIFO cannot stall OMP); `cancelled`
  when an OMP hook vetoes it.
- `ipc.abort` is fenced like `ipc.prompt` (`stale-session` unless `logicalSessionId` is current), then calls
  `session.abort()`, which resolves once the agent is idle: `admitted` when that happens within 4 s,
  `rejected` / `abort-failed` if it throws, else `unknown` / `no-receipt` (the stop may still land; the run state
  will say).
- `ipc.answer {interactionId, answer}` (capability `omp.answer-ui`) is fenced the same way, then settles an owned
  ask (`interactionId` `ask:<toolCallId>`) through the override: a `select` answer is checked against the
  question's options and formatted exactly as OMP's own result, `cancel` behaves like Esc in the terminal (aborts
  the turn). `rejected`: `capability-unsupported` when the bridge does not own `ask` on this session,
  `interaction-not-pending` when the call no longer waits on the phone (answered in the terminal, aborted,
  unknown), `answer-invalid` for a label not among the options, free text where none is allowed, or a tool
  approval id (approvals are answered in the terminal). Otherwise `admitted` once that call's
  `tool_execution_end` was forwarded, within 4 s, else `unknown` / `no-receipt`. A logical session switch and
  `session_shutdown` withdraw every pending phone registration.
- `ipc.command {command}` (capability `omp.command`, supported whenever the extension API is at hand) is fenced
  the same way and runs documented extension APIs: `rename` → `pi.setSessionName`; `thinking` →
  `pi.setThinkingLevel`, refused unless the level is in `thinkingLevels`; `serviceTier` → `pi.setServiceTier` for
  the current model's family (OMP's `serviceTierFamily`, reproduced: `fast` → `priority`, `slow` → `flex`,
  `default` → cleared; Anthropic has no `flex`, its slow mode is a provider setting); `compact` →
  `ctx.compact()` on a fresh command context; `model` → `ctx.models.resolve(spec)` then `pi.setModel`.
  `admitted` once OMP resolved within 45 s (a compaction waits for the whole summary), else `unknown` /
  `no-receipt`; `rejected` with `command-unsupported` (with a reason) when this OMP lacks the API, or
  `command-failed` with OMP's message as `detail` (unknown model, no API key, a level the model does not
  accept, a model without a service-tier control, or anything OMP throws). OMP's interactive compact resolves
  even when it failed (it only shows the error in the TUI), so a resolved `compact` is `admitted` only on OMP's
  proof — its `onComplete` callback or a `session_compact` during the call — `command-failed` with the reason OMP
  passed to `onError` (e.g. `Nothing to compact (session too small)`, `Compaction cancelled`), else `unknown` /
  `no-receipt`. Without instructions the bridge passes `{onComplete, onError}`; with instructions it passes the
  string (OMP drops instructions from an options object), so only `session_compact` counts and a failure is
  `unknown`.
- `ipc.command {command:{op:"followUpMode",mode:"all"|"one-at-a-time"}}` directly calls the live
  `session.agent.setFollowUpMode`, without writing settings or calling the persisted session setter. This primitive
  checks its own agent API independently of the other command surfaces; a missing setter is `command-unsupported`,
  and a thrown error or optional `getFollowUpMode` readback mismatch is `command-failed`.
- Inbound frames are decoded with one streaming UTF-8 decoder per connection, so multi-byte characters split
  across socket reads arrive intact.
- Agent roster: registry `onChange` plus a 1 s registry poll, because OMP emits no notification when a
  child session attaches; live child sessions are subscribed for run state. Dev prompt `tool: <shell command>`
  makes the synthetic provider call `bash` once; launch OMP with `--tools=bash` instead of `--no-tools` to try it.

## Disposable dev host

`scripts/dev-omp.sh [name] [cwd]` builds the bundle and starts an interactive OMP in the private tmux server
`tmux -L ompm-dev` with a throwaway agent/config/XDG dir under `/tmp/omp-mobile-dev/<name>/runtime`, the
local synthetic provider in `dev/synthetic-provider.ts` (`ompm-synthetic/local`, no network or credentials;
each reply streams in 4 deltas over ~1.6 s so prompts can be steered/queued mid-run) and `OMP_MOBILE_HOME`
defaulting to `/tmp/omp-mobile-dev/home`. The pane's `TMUX`/`TMUX_PANE` and tmux's directory on `PATH` are
passed through so the bridge can report its tmux location. It prints the registration, socket and attach
command. `scripts/dev-omp.sh --stop <name>` ends it.

## Raw fixture

`bun dev/record-raw-fixture.ts [out.ndjson]` starts a disposable rich-demo OMP (`scripts/dev-omp.sh`
session `ompm-fixture`, real tools), sends hello/raw snapshot/subscribe and the prompt `demo`, and writes
every line the bridge sent until the demo's follow-up turn ended and a final raw snapshot arrived (default
`apps/companion/test/fixtures/rich-demo.ndjson`, consumed by the companion's projection tests), then stops it. The
local login name in tool output is written as `user`.

## Tests

`bun run test` (build + `bun test`): raw clone and coalescer unit tests, the raw pump against a fake OMP session
(coalescing, flush order, running tools/bus/approvals in snapshots, reconcile tick, resets, snapshot bounds),
stale-file cleanup, a bundle check that `dist/omp-mobile-bridge.js` default-exports the factory (ambient
discovery), factory tests against a fake OMP api (sub-agents never register, failed start/throwing api/missing
ask override are logged not thrown, raw hello, slash guard), answer/command tests against a fake session, API and
ask override (manifest flips, `ipc.answer` fence/refusals/receipts, `ipc.command` mapping and refusals, host
command lists and the `/` guard per source), the ask override's own tests, and an integration test that runs the
installed `omp` through
`scripts/dev-omp.sh` and drives hello (`rawProtocol`, `bridgeVersion` of the loaded bundle, capabilities, tmux
mapping, session file)/raw snapshot/subscribe/prompt (`message_end` indices)/abort, the `/new` refusal, steer
and follow-up queueing, session new/switch (`reset`s plus `host-busy`/`cwd-mismatch`/`not-found` refusals), the
rich demo's tool executions and subagent bus frames, `/compact` (`compacted` reset) and `/exit` cleanup over
the socket. It is skipped with a message when `omp` or `tmux` is not installed.
