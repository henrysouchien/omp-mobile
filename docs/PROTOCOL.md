# Protocol and module contracts

Status: implementation contract for the mobile stack (native app → companion → extension on a live OMP host, plus the terminal channel). Message payload schemas live in `packages/contracts` (zod, `.strict()`); this document fixes transport, routes, IPC and the client-core surface so the companion, extension, client-core and iOS app can be built in parallel.

## Filesystem layout on the Mac

```
~/.omp-mobile/                       (0700)
  hosts/                             extension registrations (owner-only)
    <hostGeneration>.json            {hostId, hostGeneration, pid, socketPath, ompVersion, cwd, startedAt}; socketPath absolute, max 103 (sun_path 104 incl. NUL)
    <hostGeneration>.sock            Unix domain socket the extension LISTENS on (0600)
  companion/
    devices.json                     paired devices: [{deviceId, tokenSha256, label, createdAt, terminalAllowed, revokedAt?}]
    pairing.json                     current one-time code (sha256 only) + expiresAt; deleted after use
    companion.log                    no secrets, no transcript content by default
```

`OMP_MOBILE_HOME` overrides `~/.omp-mobile` (tests and disposable runs use a temp dir).

`hostGeneration` = `<pid>-<random 8 hex>` minted by the extension at `session_start`; a restarted OMP always gets a new value. `hostId` = stable machine-level id (`hostname`), informational only.

## Extension ↔ companion IPC (newline-delimited JSON over the Unix socket)

The extension is the server; the companion is the client (the companion may start before or after OMP; it rescans `hosts/` on demand and on a 2 s timer and drops registrations whose pid is dead or whose socket refuses `hello`).

**The bridge is a raw data pump; projection lives in the companion.** A bridge loads once per OMP process and only reloads when that OMP restarts, so it forwards OMP's own data — `session.messages`, AgentSession events, `task:subagent:*` bus frames, tool-approval hook events — and the companion (`apps/companion/src/projection/`) turns it into the phone contract (`TranscriptEntry`, `OmpObservationEvent`), with the throttles below. The raw layer (`packages/contracts/src/ipc-raw.ts`) is additive-only: fields and event kinds may be added, never renamed, removed or narrowed, so phone and companion upgrades never require restarting OMP or running commands. In the other direction, a bridge newer than the companion is read too: fields the companion does not know are dropped from its frames (logged once per connection) instead of failing the frame, and unknown event kinds are ignored. The companion supports one bridge protocol version (`rawProtocol:1` in `ipc.hello.ok`); hosts running a different bridge are not listed as OMP sessions (their tmux session still appears under Terminals) and are logged once.

Client → extension:

| message | reply |
| --- | --- |
| `{t:'ipc.hello', protocol:1}` | `{t:'ipc.hello.ok', protocol:1, host: OmpHostSummary, bridgeVersion, rawProtocol:1, heartbeatMs?}` (`host.hostGeneration` must equal the registration file; otherwise the companion deletes the stale file; `bridgeVersion` = `<package version>+<bundle sha256 prefix>`, logged per host; `heartbeatMs` (5000, omitted by older bridges) promises an `ipc.host` at least that often while `runState` is `running`) |
| `{t:'ipc.raw.snapshot'}` | `{t:'ipc.raw.snapshot.ok', seq, logicalSessionId, sessionName?, runState, start, messages, streamMessage, tools, bus, approvals, agents, queued, commands, models, thinkingLevels}` — the newest `session.messages` (absolute positions from `start`), the streaming message, the latest update of each running tool (an open `ask` is read from its `tool_execution_start.args`), the latest subagent bus rows and open approvals, after raw event `seq`; `commands` = non-builtin slash commands (`pi.getCommands()`, `{name, description?, source:'extension'|'custom'|'mcp'|'file'}`), `models` = `{id, label?, provider?}[]` OMP can switch to, `thinkingLevels` = levels OMP accepts for the current model (each `[]` when the bridge cannot tell; omitted by older bridges) |
| `{t:'ipc.subscribe'}` | stream of `{t:'ipc.raw.event', seq, body}` until the socket closes (`body.kind`: `session` — a raw AgentSession event with the message's absolute `index`; `message_update`/`tool_execution_update` coalesced to ≤ 20/s, latest wins; `messages` — appended without `message_end`; `bus`; `hook`; `reset` — positions invalid, take a new raw snapshot; `roster`; `queue`; `commands` — full replacement of `commands`/`models`/`thinkingLevels`, on a command refresh or plugin reload); `{t:'ipc.host', host: OmpHostSummary}` whenever host summary fields change (logical session switch, model change, run state), and every `heartbeatMs` while running even when unchanged (the heartbeat). A companion that got `heartbeatMs` marks a running host `unresponsiveSince` (its last frame's time; OMP suspended or its event loop wedged) after three beats without any frame, clears it on the next frame, and still forwards operations to it; hosts without `heartbeatMs` are never marked. It does not re-publish an unchanged summary to the phone |
| `{t:'ipc.prompt', clientOperationId, logicalSessionId, text, mode}` | `{t:'ipc.result', clientOperationId, outcome:'admitted'|'rejected'|'unknown', code?, detail?}` — companion maps `admitted`→ phone `accepted`. The bridge answers at the first of: `session.prompt` rejecting/resolving (queued → `admitted`), the prompt's run starting (`agent_start`/`turn_start`) → `admitted`, or 750 ms without either → `unknown` code `sent` (handed to OMP, no receipt yet), which the companion maps to phone `sent`. `mode` 'auto' = `steer` semantics (idle → plain prompt, running → queued steer, like the TUI's Enter); 'followUp' queues until the turn yields. Text starting with `/<name>` is admitted only when `<name>` is one of the host's non-builtin commands (`pi.getCommands()`: extension, custom, MCP, file commands — the ones listed in `commands`) and goes to `session.prompt`; anything else is `rejected` code `slash-command-unsupported` (TUI builtins are unreachable as text; the ones the phone drives go through `ipc.command`). The phone's `app.snapshot` carries at most the newest 200 transcript entries with `truncatedBefore` = omitted count (plus the messages the raw snapshot left out) |
| `{t:'ipc.abort', clientOperationId, logicalSessionId}` | same `ipc.result` shape; `stale-session` when `logicalSessionId` is not the host's current logical session; `admitted` once OMP is idle within 4 s, else `unknown` code `no-receipt` |
| `{t:'ipc.answer', clientOperationId, logicalSessionId, interactionId, answer: PendingAnswer}` | same `ipc.result` shape, fenced like `ipc.abort` (`stale-session`). `interactionId` is the pending entry's id (`ask:<toolCallId>`). `rejected` code `interaction-not-pending` when the ask is already settled (answered in the terminal, cancelled) or unknown; `answer-invalid` when a label is not among the question's options, free text is sent where none is allowed, or a question id is unknown. Otherwise the bridge settles its `ask` with the answer (the terminal dialog closes; `cancel` = the terminal's user cancel, which aborts the turn) and answers `admitted` once the call's `tool_execution_end` is observed within 4 s, else `unknown` code `no-receipt` |
| `{t:'ipc.command', clientOperationId, logicalSessionId, command: OmpTypedCommand}` | same `ipc.result` shape plus `detail?`, fenced like `ipc.abort`. `command.op`: `rename {name}` (`pi.setSessionName`), `thinking {level}` (`pi.setThinkingLevel`), `serviceTier {tier:'fast'\|'slow'\|'default'}` (`pi.setServiceTier`), `compact {instructions?}` (`ctx.compact`), `model {model}` (`ctx.models.resolve` + `pi.setModel`). `admitted` when OMP applied it; `rejected` code `command-unsupported` when this OMP lacks the API, `command-failed` (with OMP's message in `detail`) when it threw |

`{t:'ipc.error', code:'invalid-message'|'protocol-mismatch', detail}` — extension rejects a frame it could not accept; companion treats it as a protocol failure. `ipc.result` codes: `stale-session`, `slash-command-unsupported`, `interaction-not-pending`, `answer-invalid`, `no-receipt`, `command-unsupported`, `command-failed`, plus prompt's `sent`; `detail?` is a human-readable reason the companion forwards to `request.result.detail`.

The extension publishes its capabilities in `OmpHostSummary.capabilities: CapabilitiesManifest`; unqualified operations are `unsupported` or `unverified` with a reason. The extension closes the socket and removes both files inside its `session_shutdown` handler (budget 2 s). Its `OmpHostSummary` (`ipc.hello.ok`, `ipc.host`) carries `commands` and `thinkingLevels` but not `models`, which travel only in the raw snapshot and `commands` bodies (the companion serves them on `GET /v1/hosts/:hostGeneration/models`); a bridge from before that change still sends `models` in its summary, which the companion drops as an unknown field.

Transcript projection (the companion owns it, from the raw frames): `TranscriptEntry` is a union on `kind` (`packages/contracts/src/transcript.ts`): `user` (`synthetic` for synthetic user turns, `liveSteered`; OMP's transcript draws nothing for `developer` messages, so neither does the projection), `assistant` (raw Markdown in OMP's tool timeline: text before the first tool call is `m<i>`, text after a call `m<i>:after:<toolCallId>`; `stopReason`/`errorText` only on the message's last piece, and a turn that ended on a tool call gets an empty closing piece after it; `errorText` only where OMP draws an error line — an Esc interrupt is `aborted` without it, silent aborts and superseded retries carry no stop, a recovered retry is an info `notice` `m<i>:retry`), `thinking` (prose-only: fences already elided to `...`), `image` (no bytes), `bashExecution` / `pythonExecution` (user `!`/`$` runs), `compaction` (raw `method`), `branchSummary`, `handoff` (the `<handoff-context>` body without tags), `fileMention` (per-file line count / skip reason / size / image), and OMP's designed `display:true` custom cards, built from `details`, never from the model-facing `content`: `advisor` (`details.notes`; old sessions parse the `<advisory>` XML), `status` (`background-tan-dispatch`; `launch-completion` one per daemon, `m<i>:status<k>` after the first), `irc` (`irc:incoming|autoreply|relay|workpool`, the peer's body only), `diagnostics` (`lsp-late-diagnostic`), `collabPrompt`, `skillPrompt` (`attribution: user` starts a turn), `notice` (`collab-entry-too-large`). Any other `display:true` custom or hook message is `custom` with `presentation: framed` (`accent` for `live-delegation`); `display:false` never reaches the wire. `tool` merges a call with its result by toolCallId; `ToolCallView` discriminates on `view` (`bash|read|write|edit|grep|glob|find|task|web_search|eval|todo|ask|mcp|wait|generic`; `mcp` for `mcp__*` tools with `server`/`tool` from the result details, else split from the minted name; `wait` is OMP's poll card from `details` — `jobs`, `agents`, the consumed peer message `waited`, `interrupted` — with `phase:warning` where OMP paints ⚠: nothing watched, or a failed job); see transcript.ts for the fields of each view.

Beyond `session.messages` (the model context): OMP's display transcript also draws turns its context rebuild drops — retried attempts (`retryRecovery`), empty error turns, `prewalk-plan`/`vibe-mode-context` messages. At every seed the companion reads them from the session file's current branch (with the compacted history above the window, `readSessionDisplay`) and places them before the context message they preceded, ids `r<k>:<entry id>` (skipped when the mirror already holds the same message, i.e. this run never rebuilt its context). Live lines (not messages): OMP paints some session events as transcript lines that its own rebuild drops. The companion sends them as `transcript-append` entries with ids `live:<n>` — `notice` for `notice` events, a failed `auto_retry_end` (`Retry failed after N attempts: …`), each attempt a successful `auto_retry_end` recovered (its dim note, placed above the answer that replaced it), `retry_fallback_applied|succeeded` and auto-maintenance outcomes; `todoReminder` for `todo_reminder`; `irc` for IRC relay observations (`irc_message` other than `irc:incoming`, which also lands as a message). It keeps the newest 50 in its snapshots, placed where they arrived, until the next reseed (reset). Pending UI: besides tool approvals, a running `ask` call (from `tool_execution_start` until its end/result) is a `select` entry `ask:<toolCallId>` with the first question as `title`, its option labels, and `Question 1 of N` when it asks several; still `answerable: false`. `OmpHostSummary.awaitingInput` (companion-filled once the mirror is seeded) is whether any pending UI is open; subscribers get a fresh summary with each `pending-ui` event.

Streaming: the assistant message being generated is re-sent (its thinking, Markdown and pending tool calls, only the entries that changed) at most 10 times a second; when it ends, entries it no longer contains settle empty. Tool progress: `tool_execution_start` (`phase:running`) and `tool_execution_update` (accumulated output and typed `details`, `phase:partial`) replace the tool's `tool:<toolCallId>` entry, at most 4 `transcript-append`s per second per tool call. Snapshots taken mid-run carry the last sent entry. The tool result's `message_end` settles the entry, and no progress update is sent after it — except for a background `task` (`async.state:running`): its card stays partial and follows the subagents on OMP's `task:subagent:progress|lifecycle` bus until every child settled (`async.state:completed|failed`). A rebuilt transcript (reseed after a compaction or session switch) has only OMP's persisted dispatch-time result, so the projection settles a parked job from the later `async-result` delivery of the same job id (`details.jobs[].jobId`; a task member by its agent id, status from its `<task-result status>` envelope, duration from the job); while the companion still holds the job's live entry, snapshots carry that one.

## Phone ↔ companion HTTP (loopback `http://127.0.0.1:47831`, physical device later via Tailscale Serve HTTPS)

All routes except `/v1/pair` require `Authorization: Bearer <token>`. Errors are `{error:{code, detail, reason?}}` with 401 `unauthenticated|revoked`, 403 `forbidden`, 404 `not-found`, 409 `stale-generation`, 422 `invalid-request`, 503 `host-unavailable`, 500 `internal`. `detail` is for logs and its wording is not a contract; `reason` is the stable machine reason where a route defines one.

Compat rule for additive response fields: the schemas are strict and the companion always sends every field it knows; there is no request-side gating. An app with the tolerant reader ("Versions and what each side tolerates" below) ignores a field it does not know. An app built before that reader rejects any body that carries one and shows a generic failure, so the deploy order still holds until every phone has it: the phone build ships before the companion that sends a new field is restarted. `reason` is optional because only routes that define one send it (every `/v1/files` 403); its value is a plain string, so a reason added later parses too, and the app words an absent or unknown reason generically.

| route | body → response |
| --- | --- |
| `POST /v1/pair` | `{code, deviceName}` → `{deviceId, token, companion:{protocol:1, hostId}}` (single use; `code` `/^[A-Za-z0-9-]{4,32}$/`; `deviceName` 1–64; code from `omp-mobile-companion pair`) |
| `GET /v1/me` | `{deviceId, label, grants:{ompObserve:boolean, terminal:boolean}, protocol:1}` |
| `POST /v1/devices/:id/revoke` | `{}` → `{revoked:true}` (also closes that device's sockets) |
| `GET /v1/hosts` | `{hosts: OmpHostSummary[]}` (only live, hello-verified registrations) |
| `GET /v1/hosts/:hostGeneration/snapshot` | `{snapshot: OmpConversationSnapshot, cursor: Cursor}` |
| `GET /v1/hosts/:hostGeneration/models` | `HostModelsResponse` `{models: {id, label?, provider?}[]}`: the models that live host's OMP can switch to, as of its last raw snapshot or `commands` body (`[]` when its bridge cannot list them); 404 `not-found` for a generation that is not live. Host summaries (`/v1/hosts`, snapshots, `omp.host` events) carry no models |
| `GET /v1/subagent-transcripts?cwd=…&rootSessionFile=…&rootLogicalSessionId=…` | `OmpSubagentTranscriptListResponse {root, transcripts: OmpSubagentTranscriptDescriptor[]}`: recursive child metadata under the captured root, including saved nested descendants and pending live children. Requires the existing paired-device/`ompObserve` authority; no terminal grant. |
| `GET /v1/terminals` | `{terminals: TerminalSummary[]}` (`tmux list-sessions` on the user's default server; sessions created by the companion carry `owner:'companion'`; a session whose OMP was skipped for its bridge's raw protocol carries `bridge:'older'` (update the extension, start a new OMP) or `bridge:'newer'` (update the companion)) |
| `POST /v1/terminals` | `terminal.create` → `TerminalSummary` |
| `POST /v1/terminals/:id/terminate` | `terminal.terminate` → `{ok:true}` (requires `confirm:true` and terminal grant) |
| `GET /v1/files?root=<abs dir>&path=<as authored>[&session=<session file>]` | `FileReadResponse` `{path, absolutePath, root, size, modifiedAt, revision, content:{kind:'text', text, truncated}\|{kind:'binary'}}`. `root` must be a configured project or a live host's cwd and is the base for relative paths; `~/…` and absolute paths are allowed too. The file's realpath must sit under the home directory or an allowed root (403 `forbidden` otherwise, symlinks included; a missing path is judged with symlinks followed as far as it exists). Credential locations are refused before that check and before anything reveals whether the file exists, on the path as authored and as resolved (403 `forbidden`, detail `sensitive path`, also for an absent file there; logged as outcome `forbidden-sensitive`, never with the path): anything at or under `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.config/gh`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.omp-mobile`, `~/Library/Keychains` (and their symlink targets); OMP credential files under `~/.omp` (profiles included) or OMP's XDG `~/.local/share/omp`, `~/.local/state/omp`, `~/.cache/omp`, outside `sessions/` directories: `agent.db` (+`-wal`/`-shm`/`-journal`), `auth*`, `config.yml`/`config.yaml`, `settings.json`, `models.yml`/`models.yaml`/`models.json`, `mcp.json` (transcripts and `local://` artifacts stay readable); and basenames anywhere matching `id_*` without an extension, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keychain*`, `.env`, `.env.*` except `.env.example`/`.env.sample`/`.env.template`/`.env.dist`. `local://X` resolves to `<session minus .jsonl>/local/X` and needs `session` (422 without it); it must stay inside that `local/` directory, which is itself allowed when `session` is a live host's session file or a saved session of an allowed root (so a `--session-dir`/`sessionsDir` outside home works); an unknown session's `local://` files are read only under home or a root (403 detail `… and the session is not a live or saved OMP session`). Every 403 carries `reason` (`FileRefusalReason`): `sensitive` (credential location), `outside-roots` (outside home and the roots, or a `local://` path leaving its `local/` directory), `local-without-session` (a `local://` file of an unknown session outside home and the roots), `unknown-root` (`root` is not a project or live cwd), `permission-denied` (macOS refused the lookup). Text is capped at 1 MiB, cut after the last newline (`truncated`, `size` stays the real size); a NUL in the first 8 KiB or non-UTF-8 bytes is `binary`. `revision` = SHA-256 prefix over size + bytes read. 404 missing, 422 directory / non-file URL / path over 512 chars. Logged as `files.read {deviceId, outcome, bytes}`, never content. Paired device only; no extra grant. |
| `GET /v1/files/list?root=<abs dir>&query=<text>` | `FileListResponse` `{root, query, entries:{path, kind:'file'\|'dir', score?}[], truncated}`: fuzzy matches for the composer's `@` mentions, best first, at most 20 (`FILE_LIST_LIMIT`). `root` follows the `/v1/files` rule (a configured project or a live host's cwd, else 403 `forbidden` reason `unknown-root`; the response echoes the configured form); `path` is relative to it, POSIX, no trailing `/`; `query` is echoed as received. An empty or blank query lists nothing; `query` over 256 chars (`FILE_LIST_QUERY_MAX`) or missing is 422. Matching is a case-insensitive subsequence, scored on the basename first (exact and prefix names highest, a file's name without its extension counting as exact, and a file's exact or prefix name just above a folder's; a query with `/` is scored on the whole path), deeper and longer paths slightly lower, files before folders at equal scores. A query of up to 3 characters lists only hits whose first two characters (the whole query when shorter) sit side by side at a word start of the basename (or of the path for a basename miss). The walk is breadth-first, never enters `.git` or `node_modules`, follows every `.gitignore` below the root (each applies under its own directory: comments, `!`, trailing-`/` directories, anchoring, `**`), lists symlinks without following them (only when the target is neither sensitive nor outside home and the root), and leaves out every credential location `/v1/files` refuses (directories wholly under one are not entered). It stops at 25k entries or 2 s; one walk per root is reused for 30 s. `truncated`: more matches than `entries`, or the walk stopped at a cap. Logged as `files.list {deviceId, outcome:'ok'\|'truncated'\|<refusal>, count, ms, walk:'cold'\|'cached'\|null}` (`ms`: route time; `walk`: the root's walk ran for this request or was reused, null when none was needed), never paths or the query. Paired device only; no extra grant; capability `files.list`. |
| `GET /v1/usage` | `UsageResponse` (strict neutral provider capacity, described below). Paired device only, no live host/project/terminal grant; `Cache-Control: no-store` on success and errors. |

Pairing deep link: `omp-mobile-companion pair [--base-url URL]` also prints `ompmobile://pair?baseUrl=<urlencoded base URL>&code=<code>` (base URL default `http://127.0.0.1:47831`). The link never pairs on its own: an unpaired app prefills its pairing form and asks "Pair with this companion? Send a pairing code to <baseUrl>?" (Cancel / Pair), submitting `POST /v1/pair` only on Pair; an already-paired app asks before replacing its pairing with that base URL.

### Read-only global provider usage

`usage.read` is companion-owned and advertised even with no host. Capability support means the route exists, not that the executable, credentials or provider quota endpoint are healthy. Clients gate the screen with the existing companion capability manifest; an older companion gets an update message, not a speculative request. This addition changes neither grants nor host/IPC/socket schemas.

`packages/contracts/src/usage.ts` exports strict schemas and types for every object below (all timestamps are `IsoTimestamp`; optional amounts mean unknown, not zero):

```ts
UsageResponse = { generatedAt, cachedAt, cacheExpiresAt, sources: UsageSource[] }
UsageSource = { id, label, capacity: UsageCapacity[], accounts: UsageAccount[] }
UsageCapacity = {
  id, label, windowLabel, durationMs?, accountCount,
  usedAccountEquivalents, remainingAccountEquivalents
}
UsageAccount = {
  id, label, plan?, fetchedAt?, availability: 'available'|'unavailable'|'disabled',
  notices: string[], meters: UsageMeter[]
}
UsageMeter = {
  id, label, window?: { label, durationMs?, resetsAt?, resetLabel? },
  amount: {
    unit: 'percent'|'tokens'|'requests'|'credits'|'usd'|'minutes'|'bytes'|'unknown',
    used?, limit?, remaining?, usedFraction?, remainingFraction?
  },
  status: 'ok'|'warning'|'exhausted'|'unknown', sharedGroup?, notices: string[]
}
```

IDs are unique within their source/account/capacity scope; source IDs are unique in the response. Display strings are 1–512 characters, IDs 1–128, notices at most 64. Amounts and fractions are finite and preserve overage/negative remainders; only visual fill is clamped. Account count is a nonnegative integer; durations are nonnegative. Capacity numbers are OMP's own account-equivalent aggregates, never sums of raw routing limits and never a common token balance or common reset. Genuine shared-group copies within an account/window coalesce without summing. Missing quota endpoints and unavailable/disabled accounts remain explicit cards; an empty valid snapshot is 200.

Account labels intentionally match the non-redacted OMP text-mode **base identity** (`metadata.email`, then `accountId`, then scoped `accountId`, otherwise provider-local `account N`); the paired owner's email/account name is permitted only in this field. Project-only/enterprise-only fallback labels stay generic. Plan is separate when explicitly reported. Organization/project IDs, organization qualifiers, enterprise URLs, credential IDs, reset-credit actions, raw metadata and stdout/stderr are never forwarded. Stable account IDs are 24-hex-character SHA-256 projections of provider plus the available private identity tuple, not upstream credential IDs; unidentified accounts remain distinct and snapshot-local. Meter/shared-group/capacity keys are also opaque. Other display strings/caveats are privacy screened; safe static caveats preserve observed-spend/last-good/idle-window semantics. Usage is global configured-profile capacity, not the conversation's selected account, context tokens, billing analytics or history.

The adapter runs argv `[config.launch.ompPath, "usage", "--json"]` without a shell, tmux, terminal creation or live-host interaction, with cwd the Mac user's home. It inherits the process environment overlaid by `launch.env`. Only `--profile value`/`--profile=value` is extracted from `launch.extraArgs` into `OMP_PROFILE`; otherwise `OMP_PROFILE`/`PI_PROFILE`/`PI_CODING_AGENT_DIR` precedence stays intact. `resolveOmpProfile` is shared with the existing bridge-path check. Normal global extension discovery remains enabled (configured extensions execute their code; this is not a sandbox). It does not enumerate each project's separate extension/auth scope, invalidate OMP's cache or retry probes.

One adapter per companion single-flights concurrent reads and caches **successful** projected snapshots for 30 seconds after acquisition; configuration/executable/environment changes discard that cache. `generatedAt` is the CLI envelope time; `cachedAt`/`cacheExpiresAt` describe only the companion cache. Account `fetchedAt` is the original provider observation, which may be older because OMP caches and can return last-good values. A failed refresh never silently serves an expired companion cache. The process deadline is 30 seconds, with concurrent drains bounded to 4 MiB stdout and 64 KiB stderr; deadline/overflow/shutdown kills and reaps only the adapter's subprocess.

Only an authenticated `GET /v1/usage` request raises Bun's request-local HTTP idle timeout to 40 seconds, leaving time for the bounded 30-second subprocess result/error to reach the phone. Other routes retain their existing transport deadlines.

Route-only failures: 503 `usage-unavailable` with safe `reason: executable-unavailable|command-failed|configuration-unavailable|configuration-changed|disposed`; 504 `usage-timeout` with `reason: timeout`; 500 `internal` with `reason: output-limit|invalid-output`. Malformed JSON/required structure, nonfinite values and history envelopes are invalid output, never zero usage. Bearer failures retain existing 401 behavior. No command output, account identity, executable path or provider error is included in failure detail.

Development-only recorded QA may explicitly set process environment `OMP_MOBILE_USAGE_FIXTURE=/absolute/path/to/synthetic.json`. Unless `NODE_ENV=production`, this replaces only the CLI acquisition with a bounded fixture-file read through the **same** upstream validation/privacy projection/cache. It is off by default, not phone-controlled, and not a real-data cache; synthetic fixtures belong outside the repository. Slow/failure QA uses an explicitly configured fixture executable or the injected argv runner, not production feature modes. `UsageAdapter({config, runner?})`, `read()` and `dispose()` expose the isolated adapter/test seam.

### Session recap and Home recency (2026-10-30)

- `OmpHostSummary` and `SavedSessionSummary` accept optional nullable `latestRecap: {id, text, createdAt}`. The ID is an opaque positive-decimal SQLite row ID; text is the original nonblank persisted OMP reply; `createdAt` is an ISO timestamp from OMP's second-resolution journal. Absent means lookup unavailable or an older companion; null means a successful lookup found no matching recap. The parent summary supplies session identity.
- The companion alone reads `session_recaps` from `~/.omp/agent/history.db` through a read-only connection. Trusted service configuration can set `OMP_MOBILE_HISTORY_DB` or `serve --history-db <path>` for a custom profile/disposable runtime. It joins actual logical session/header IDs and verifies cwd, picks `created_at DESC, id DESC`, retries unavailable lookups on ordinary refresh, and handles database replacement. It never generates recaps or mutates OMP's database/schema.
- Live summaries additionally accept optional `sessionUpdatedAt` (ISO), sampled from the current JSONL modification time on the registry's normal refresh. Missing/unreadable files omit it; session switches clear the previous sample. This is neither completion nor unread state; Home calls its fallback `startedAt` **Opened**, not Updated.
- Both fields flow through existing HTTP, snapshots, launch responses and `omp.host` summary events. No new route, grant, capability, transcript entry or raw IPC version is introduced. Recap changes publish a summary-only update; saved rows enrich on their already-authorized project listing.
- Home and saved pickers show historical recap context under the title. The conversation's dim italic `※ recap:` footer is mobile latest-context presentation, not a replayed OMP transcript notice: it requires a fresh complete matching observation, no main/child/pending/queued work, and a recap strictly newer than every transcript entry. Equal-second or unknown ordering stays hidden; offline context is never presented as a fresh footer.
- **Deploy the new phone parser first, then the enriched companion.** Optional fields allow new apps to read old producers, not old strict parsers to read new keys. No compatibility shim or relaxed schema is provided.

Home organization is a per-device presentation preference (Attention, Recent, Name, Project), not a server sort parameter. Order/section membership commits on Home focus, foreground, pull-to-refresh or mode change. Status/recap updates remain live without reordering; new rows append and removed rows disappear between commits. Saved pickers retain their existing project-scoped Recent ordering.


## Phone ↔ companion WebSocket (`GET /v1/ws`, same bearer header)

Client → server: `connection.hello` (first; `{schemaVersion:1, scope, authSessionId, deviceCredential, want:('omp.observe'|'terminal')[]}`), `omp.subscribe`, `omp.unsubscribe`, `omp.prompt`, `omp.abort`, `omp.answer`, `omp.command`, `omp.session.new`, `omp.session.switch`, `terminal.create`, `terminal.attach`, `terminal.input`, `terminal.resize`, `terminal.detach`, `terminal.terminate`. Server: `connection.ready` or `connection.error {code:'unauthenticated'|'revoked'|'forbidden'|'stale-host'|'unsupported-schema'|'scope-mismatch'|'invalid-message', detail, clientOperationId?}` then closes; plus `app.snapshot`, `app.event`, `app.resync-required`, `request.result`, `terminal.output`, `terminal.status`, `terminal.stale`.

Heartbeat: once ready, the companion sends `connection.ping {id, intervalMs}` every 15 s and the client answers `connection.pong {id}`. A client that has seen a ping treats two silent intervals (+2 s slack) as a dead link: it drops the socket and reconnects, which marks its observations stale until the resnapshot. A companion closes a connection (1001) that has answered pings before and then leaves two unanswered. Older clients drop `connection.ping` as an unreadable frame (it names no generation) and never pong, so they are never closed for it; older companions never ping, so the client never arms its watchdog.

Upgrade hardening: an upgrade carrying an `Origin` header is refused (403 `forbidden`) unless that origin's host equals the request's `Host` (React Native iOS sends the socket URL's own origin; browsers on other sites are refused); before `connection.hello` succeeds, frames over 64 KiB close the socket (1009) and at most 16 sockets may wait for hello (the oldest is closed with 4408).

- `omp.subscribe {clientOperationId, scope, hostGeneration, logicalSessionId?}` → `app.snapshot` (the companion's projection of its per-host raw mirror, the same one `/v1/hosts/:gen/snapshot` serves), then `app.event` with strictly increasing integer `cursor.position` minted per subscription by the companion (the host's projected-event number, `last+1` for `omp.host` summary frames). A lost raw event or a raw `reset` is reported as `incomplete`/`session-switched` and the companion rebuilds its mirror from a new raw snapshot; clients resubscribe. `omp.unsubscribe {clientOperationId, hostGeneration}` ends that host's subscription without closing the socket. Extension drop: `app.resync-required {reason:'generation-changed'}` and the subscription ends. One subscription per host per socket.
- `omp.prompt {clientOperationId, scope, hostGeneration, logicalSessionId, text}` / `omp.abort {clientOperationId, scope, hostGeneration, logicalSessionId}` → `request.result {clientOperationId, targetGeneration:string|null, outcome:'sent'|'accepted'|'rejected'|'unknown', code?, detail?}`. IPC `admitted`→`accepted`, IPC `unknown` code `sent`→`sent`. `sent` is not a receipt; `unknown` disables retry. The companion waits 30 s for the bridge's `ipc.result` on prompts and session ops, 8 s on aborts and answers, 60 s on typed commands (hello/snapshot: 2 s); past that it answers `unknown` code `timeout`. `targetGeneration` is null when the request addressed none.
- `omp.answer {clientOperationId, scope, hostGeneration, logicalSessionId, interactionId, answer}` → `ipc.answer` → `request.result`, gated by host capability `omp.answer-ui` (else `rejected` code `capability-unsupported`) and fenced like `omp.abort`. `answer` (`PendingAnswer`) is `{kind:'select', answers:[{questionId, selected: string[] (option labels), customInput?, note?}]}` — one entry per question, `selected` may be empty only with non-empty `customInput` — or `{kind:'cancel'}` (the terminal's user cancel: aborts the turn). IPC codes pass through: `interaction-not-pending` (already answered in the terminal, cancelled, or unknown id), `answer-invalid`; IPC `unknown`/`no-receipt` → `unknown`. The entry leaves `pendingUi` only when the observed `pending-ui` event drops it; clients never remove it optimistically.
- `omp.command {clientOperationId, scope, hostGeneration, logicalSessionId, command}` → `ipc.command` → `request.result`, gated by host capability `omp.command` and fenced like `omp.abort`. `command` (`OmpTypedCommand`, discriminated on `op`): `rename {name (1–200)}`, `thinking {level:'off'|'minimal'|'low'|'medium'|'high'|'xhigh'}`, `serviceTier {tier:'fast'|'slow'|'default'}`, `compact {instructions? (≤ 4000)}`, `model {model}` (a spec string as OMP's `/model` accepts). Codes `command-unsupported`, `command-failed` (`detail` = OMP's message).
- `terminal.attach {terminalId, expectedGeneration?, readOnly}` → `terminal.status` then a stream of `terminal.output` (base64 chunks, `seq` per attachment). Server coalesces output to ≤16 KB frames and applies backpressure by pausing PTY reads when the socket buffer exceeds 1 MB. `terminal.input` and `terminal.resize` are fenced on `generation`; mismatch → `terminal.stale {clientOperationId, terminalId, generation, currentGeneration:string|null, outcome:'rejected'}` (`currentGeneration` is live, or null if gone; nothing is retargeted). `terminal.detach` ends the attachment without killing the tmux session. Socket close = detach. No input is ever queued or replayed across reconnects.
- `terminal.resize` policy: the companion's attach client always uses `tmux attach -f ignore-size`, so its PTY never enters tmux's own window sizing. `role:'active-controller'` (the phone's default, also while a Mac client is attached) resizes that PTY and fits the session's current window to it with `resize-window -x -y` (height minus the status line); the Mac's clients then show the phone-sized window. `resize-window` sets the window's `window-size` to `manual`; the previous window value (or `default` when inherited) is stored first in the window option `@ompm-size-restore`. When the last controlling phone detaches or switches to `viewer-fit`, each window it resized adopts the largest attached non-phone client (`resize-window -A`; with none attached it keeps its size) and gets its `window-size` back, unless the value was changed meanwhile. `role:'viewer-fit'` ("Follow Mac size" on the phone) is recorded only and never resizes the window. Read-only attachments are always `viewer-fit`.
- Mouse policy: a writable (`readOnly:false`) attachment turns tmux `mouse` on for that session (session scope, only if it was off) so the phone's one-finger drag, sent as wheel reports, scrolls pane history in copy-mode. The previous session value (or `default` when inherited) is stored in the session option `@ompm-mouse-restore` and put back when the last phone detaches, unless the session value was changed meanwhile. While a phone is attached, local clients of that session see mouse mode on too. The page never turns a drag into arrow keys: with no mouse tracking in the alternate screen, the drag does nothing.

Terminal generation = `<tmux session id ($N)>-<created epoch>`; a recreated session with the same name gets a new generation.

## Read-only subagent transcript observation

This companion-owned feature reads ordinary OMP child journals without opening, restoring, reviving or mutating a child. Raw IPC and the installed bridge are unchanged. A child view receives newly **persisted messages**, not token/thinking deltas or in-progress tool output: the UI caption is “Updates after each message”, with read-only provenance. A quiet file, idle row or settled file snapshot is not evidence of successful execution.

Wire identities (strict objects in `packages/contracts/src/omp.ts`):

```ts
type OmpSubagentTranscriptRoot = {
  cwd: string;                     // absolute captured project path
  rootSessionFile: string;         // captured absolute root JSONL path
  rootLogicalSessionId: string;    // captured parent UUID, not a host generation
};
type OmpSubagentTranscriptTarget = {
  root: OmpSubagentTranscriptRoot;
  agentPath: string[];             // nonempty ordered full filename stems
};
type OmpSubagentTranscriptDescriptor = {
  target: OmpSubagentTranscriptTarget;
  agentId: string;
  parentAgentId: string | null;
  logicalSessionId: string | null;
  availability: 'ready' | 'pending' | 'unavailable';
};
```

Each `agentPath` element is one filesystem level: `["design-2", "design-2.OurRoster"]` is not split on dots. Empty/dot/dot-dot stems, NUL, slash and backslash are invalid. Advisors, backups and non-journal artifacts are excluded by the companion resolver. Root admission follows known live session/configured project policy, verifies root header identity, and revalidates canonical containment and parent links before reading descendants; authored tool-result paths are never authority. The directory returns one admitted root and unique descriptors belonging to that root; unknown/not-yet-written child UUIDs are `null`, never the identity `"unknown"`.

The requested root tuple is preserved on directory/snapshot wire targets; canonical paths stay internal to admission and shared-follower identity. File opening is descriptor-anchored: intermediate directories and the regular-file leaf are opened without following replacement symlinks, and header/content publication is bound to a stable journal version. Child `local://` access additionally admits the child's actual artifacts/local boundary; a symlink destination cannot become a new allowed root merely because the session journal is known.

Over the **same authenticated WebSocket** as main observations:

- `omp.subagent-transcript.subscribe {clientOperationId, scope, observationId, target}` starts a child subscription. `observationId` is a client correlation fence, not an authorization token; canonical source work is shared/ref-counted by the companion independently of it. Each active observation remains bound to its frozen root across parent session switches, host removal and bridge exits.
- `omp.subagent-transcript.unsubscribe {clientOperationId, observationId}` releases only this observation. Socket close/revoke releases its file resources too; neither action cancels child execution.
- Initial rejection is `request.result` with the subscribe `clientOperationId` and `targetGeneration:null`; the error `code` distinguishes unsupported capability, forbidden/stale/missing root/source and read limitations. No automatic mutation replay exists: these requests are read-only.
- Initial and later successful file views use existing `app.snapshot` envelopes with exactly one body: `{ns:'omp.subagent-transcript', observationId, target, logicalSessionId:string|null, sessionFile:string|null, runState:'unknown'|'idle'|'running', availability:'ready'|'pending'|'unavailable', transcript:TranscriptEntry[], truncatedBefore:number, updateGranularity:'persisted-message'}`. The target echoes the subscribed frozen tuple; resolved `sessionFile` supplies child context for existing file-reader links. Run state comes only from a matching authoritative roster, otherwise `unknown`. A pending live source is a valid waiting snapshot with nullable identity/path, not a not-found error.
- Every child snapshot/status uses cursor `scope:'omp.subagent-transcript'`, `retention:'file-snapshot-replace'`, and a monotonically increasing nonnegative integer `position` within its attachment. `generation` is a companion child-stream incarnation, never a parent/child host generation; a fresh subscription has a new attachment. Child bodies are rejected under main cursor scope, and child snapshots are never represented as host transcript-append deltas.
- A failed established source uses `app.event` with `{ns:'omp.subagent-transcript-status', observationId, state:'unavailable'|'incomplete', code:'not-found'|'forbidden'|'stale-root'|'corrupt-source'|'source-too-large'|'read-failed', detail?:string}`. `detail` is at most 1000 characters and contains no journal content. Keep the last successful snapshot visible, marked stale, instead of replacing it with an empty-success view. A later valid replacement snapshot clears the status.
- Snapshots reuse existing transcript projection and its 200-entry window; `truncatedBefore` is the omitted entry count. Branch changes, compaction and atomic/same-size rewrites replace the view. A source beyond the reader's bounded size limit reports `source-too-large`; it does not silently become “No messages”.

On disconnect the client retains each child view stale; reconnect issues one fresh file-snapshot subscription per target regardless of screen refcount. There is no durable cursor/event replay promise. Late frames from retired observation ids, other attachments/streams, non-advancing cursors or foreign scopes cannot replace the view. Last observer release retains an in-memory stale view; revoke, Mac/environment identity change and forget clear child state/refs. Main observations and the main persistent view-cache format are unchanged.

Capability `omp.observe.subagent-transcript` is companion-owned and advertises persisted-message semantics through the existing capability operation list. No new grant, top-level ready/me field, schema-version bump or bridge reload is required. New child frames are **request-gated**: an old phone never subscribes and continues receiving only the old main namespaces. New phones disable/explain child viewing when the companion does not advertise the capability. Directory responses and all child snapshot/status frames pass the same strict outgoing wire guard as other OMP-derived data.

## Versions and what each side tolerates

Four numbers version separately (`packages/contracts/src/identity.ts`, `ipc-raw.ts`), so changing one never disconnects the peers of another:

| Number | Between | Travels in |
| --- | --- | --- |
| `AppProtocolVersion` | app ↔ companion | `schemaVersion` of `connection.hello`, `app.event` and `app.snapshot`; `protocol` of `GET /v1/me` and the pair response |
| `IpcProtocolVersion` | companion ↔ bridge | `protocol` of `ipc.hello` and `ipc.hello.ok`; `protocol.companion` of a capability manifest |
| `RawProtocolVersion` | companion ↔ bridge, the raw observation data | `rawProtocol` of `ipc.hello.ok` |
| `ManifestSchemaVersion` | whoever writes a capability manifest ↔ the app | `schemaVersion` of the manifest |

All are 1. A running OMP keeps the bridge it started with, which is why the app's number must be free to move without the bridge's.

**Within one `AppProtocolVersion` the protocol only grows**: new optional fields, new capability ids, new event kinds, new enum members where the table below gives the reader a fallback. A feature is discovered from the capability manifest, never from a version comparison. A new request shape is offered only to a companion whose manifest advertises it, because a companion still rejects an unknown request key.

**The schemas stay strict; tolerance belongs to a reader.** The companion validates what it sends against the strict schema and sends those bytes, so a field the schema does not declare never leaves the Mac. The app reads everything the companion sends, HTTP bodies and WebSocket frames, through one tolerant reader (`packages/client-core/src/wire.ts`, rules in `packages/contracts/src/repair.ts`, the same ones the wire guard below applies to OMP's data). It gives up what it does not know and then requires the strict schema to accept what is left:

| What the app does not know | What it does |
| --- | --- |
| A field | Ignores it. It is not kept, so nothing the app later sends can echo it. |
| A value of an optional field | Reads the object without that field. |
| A `runState` or agent `role` | Reads it as `unknown`. |
| A kind of transcript entry | Shows a notice with the same `id` and `timestamp` ("This item needs a newer version of the app"). |
| A kind of pending prompt | Shows it with `answerable: false` ("Answer it in the terminal"). |
| A row of a list whose rows stand alone (hosts, terminals, projects, saved sessions, agents, queued prompts, commands, models, capability operations, file entries) | Leaves the row out. |
| An `app.event` body (an unknown `ns`, an unknown observation mutation) | Does not apply it or advance the cursor: marks the view stale and subscribes again for a snapshot. |
| The same, when the frame carries `advisory: true` | Drops it. The sender uses the mark for an event that is safe to miss. |
| An `app.snapshot` it cannot use | Does not treat it as fresh: the last view stays, marked stale, with a version-mismatch error. |
| A `request.result` (an unknown `outcome`, …) | Settles the request as `outcome: "unknown"`, code `protocol-mismatch`. It is not retried and not shown as done. |
| A message type (`t`) | Ignores the frame. |
| Anything else that is required | The body or frame is unreadable: `protocol-mismatch`. |

Each distinct thing given up is logged once through the platform's diagnostic sink as `wire.tolerated {source, issueCount, issues:[{path, code, message, received?}]}`: field paths and enum values, never content.

**A change of `AppProtocolVersion` itself is not something a reader tolerates; it is detected.** `probeAppProtocol` reads only the number, before anything version-specific is validated, and answers same, peer older, peer newer or malformed.

- The app probes `protocol` of `GET /v1/me` before every connection attempt. A different number stops the attempt before the socket with `ConnectionState.reason` `protocol-mismatch:app-outdated` (the companion is newer: update the app) or `protocol-mismatch:companion-outdated`; a number it cannot read is the plain `protocol-mismatch`. While that holds, every other HTTP action is refused locally with the same code. Each such action first asks `/v1/me` again, so the app recovers by itself once the versions agree.
- Pairing never strands a spent code. The app reads the pair response through `PairResponseCore`, the three fields that keep their names and shapes across protocol versions (`deviceId`, `token`, `companion.protocol`), stores the credential, and only then judges the version. A companion on another version leaves the app paired and showing which side to update.
- The companion answers a `connection.hello` whose `schemaVersion` is another number with `connection.error {code:'unsupported-schema'}`, naming both numbers and the side to update, and logs `request.refused` with reason `wrong-version`. A hello with no readable number is `invalid-message` as before.


## Wire guard: OMP-derived data never fails a strict parser

Every companion message is defined by a strict schema (`packages/contracts`), and an app built before the tolerant reader above fails a whole HTTP body or WebSocket frame over one rejected field; the companion parses the bridge's frames with strict schemas too. Several fields carry values derived from OMP (transcript entries, run states, thinking levels, capability operations, saved sessions), so a value an OMP update introduces could otherwise fail the Home list, a whole conversation, or keep a host from being listed at all. The companion therefore never sends a message the strict schema rejects because of such data, whatever the app on the other end tolerates, and does not drop a bridge frame over one such value (`apps/companion/src/wire-guard.ts`; the repair rules are shared with the app's reader, `packages/contracts/src/repair.ts`). Closed enums and strict objects stay as they are; what a parser cannot read degrades one field, row or entry.

Every OMP-derived frame (all WebSocket server messages except `terminal.output`, which carries tmux bytes) and body (`GET /v1/hosts`, `GET /v1/hosts/:gen/snapshot`, `GET /v1/hosts/:gen/models`, `GET /v1/projects/sessions`, `POST /v1/hosts/launch`) is validated, just before it is sent, against the schema the app parses it with (`ServerMessage`, `HostsResponse`, `HostSnapshotResponse`, `HostModelsResponse`, `ProjectSessionsResponse`, `LaunchResponse`), on the JSON that will be sent. A valid message goes out unchanged. An invalid one is repaired on a private copy, validated again, and sent only if valid:

- an unknown key is removed; an invalid optional field is removed (a host whose `thinkingLevel` the app does not know is listed without it);
- a required `runState` or agent `role` the app does not know reads as `unknown`; a `pendingUi` entry's `answerable` that breaks its rule becomes false;
- a transcript entry that stays invalid becomes a `notice` entry (`level:'warning'`, `source:'companion'`, text "OMP sent an item this phone could not show") with the same `id` and `timestamp`, so cursors and later `transcript-append`s of that id still line up; a `pendingUi` entry that stays invalid becomes a non-answerable stand-in with the same `id` ("answer it in the terminal");
- any other invalid row of a list (hosts, agents, queued prompts, commands, models, `thinkingLevels`, capability `operations`, saved sessions, snapshot bodies other than the conversation) is dropped, and so is a row repeating an earlier row's key;
- what cannot be made valid is dropped, never sent: a host row (the rest of `/v1/hosts` is sent), a live `app.event`, a snapshot body other than the conversation. A live event of namespace `omp.observation`, `omp.conversation` or `omp.agent` that is dropped is followed by `app.resync-required {reason:'gap'}` with the event's cursor, so the client resubscribes and takes a fresh (repaired) snapshot, as it does after a lost raw event; a dropped `omp.host` summary is not (the next one or the Home poll carries it). A body or snapshot that cannot be made valid is answered `500 internal` (`the companion could not encode this response for the phone`), and a snapshot frame whose conversation cannot be made valid is not sent.

Inbound, the same repair rules apply to the bridge's frames (`IpcClient`, via `WireGuard.decode`): a frame the strict IPC schema rejects, beyond the unknown-key stripping and unknown raw event kinds the companion already tolerates (`ipc.frame-unknown-fields`, `ipc.event-unknown`), is repaired and applied instead of dropped. Priority is the host summary of `ipc.hello.ok` and `ipc.host` (a hello the companion cannot read means the host is never listed): an enum value the contracts lack in an optional field (`thinkingLevel`, …) is removed, an unknown `runState` reads as `unknown`, an unreadable row of `capabilities.operations`, `queued`, `commands` or `thinkingLevels` is dropped. The same goes for `ipc.raw.snapshot.ok` (`agents`, `queued`, `commands`, `models`, `thinkingLevels`, and its `tools`, `bus` and `approvals` rows) and `ipc.raw.event` bodies (`roster`, `queue`, `commands` rows). Not repairable, so still dropped as before (`ipc.frame-invalid` once per connection, plus a `wire.dropped` line; an unreadable `ipc.raw.event` is still applied as a skipped seq, so the mirror's stream stays contiguous): a required field with no neutral value (a wrong `hostGeneration`, `pid` or `protocol`, a `RawMessage` without `role`, which would shift the absolute message positions). A repaired bridge frame is logged as `wire.repaired` with `source:'ipc:<t>'` (for example `ipc:ipc.hello.ok`) and the registration's `ompVersion`.

Each distinct problem is logged once per host generation to `companion.log` as `wire.repaired` (warn; the message went out, or the bridge frame was applied, repaired) or `wire.dropped` (error; it did not go out or was not applied) with `{source, hostGeneration, ompVersion, issueCount, issues:[{path, code, message, received?}]}`. `source` is the route (`GET /v1/hosts`), the WebSocket message type (`app.snapshot`) or `ipc:<t>`; `path` is the zod issue path with array indexes as `*`; `received` is only the rejected value of an enum/literal field or the names of unknown keys. No message content is logged. Validation costs about 0.4 ms for a 75 KB snapshot frame and 3 ms for 750 KB (1,500 entries), measured on the rich-demo projection; repair work happens only for a message that failed.

## client-core public surface (`@omp-mobile/client-core`)

Pure TypeScript, injected platform services, one owner per environment. Consumers (iOS screens) use only this surface.

```ts
export interface PlatformServices {
  fetch: typeof fetch;
  WebSocket: typeof WebSocket;            // RN global
  secureStore: { get(k: string): Promise<string | null>; set(k: string, v: string): Promise<void>; delete(k: string): Promise<void> };
  now(): number;
}

export type ConnectionState =
  | { kind: 'unpaired' }
  | { kind: 'disconnected'; reason?: string }
  | { kind: 'connecting' }
  | { kind: 'connected'; grants: { ompObserve: boolean; terminal: boolean } }
  | { kind: 'reconnecting'; attempt: number }
  | { kind: 'revoked' };

export interface ClientStore {                       // subscribe/getState pattern, no React
  getState(): ClientState;
  subscribe(listener: (s: ClientState) => void): () => void;
}

export interface ClientState {
  connection: ConnectionState;
  environment: { baseUrl: string; deviceId?: string } | null;
  hosts: { items: OmpHostSummary[]; loadedAt: number | null; error?: string };
  terminals: { items: TerminalSummary[]; loadedAt: number | null; error?: string };
  observations: Record<string /*hostGeneration*/, ObservationState>;
  subagentObservations: Record<string /*subagentTranscriptKey(target)*/, SubagentObservationState>;
  pendingRequests: Record<string /*clientOperationId*/, { kind: 'prompt' | 'abort' | 'answer' | 'command'; startedAt: number }>;
}
export interface ObservationState {
  completeness: 'settled-snapshot' | 'live-partial' | 'incomplete' | 'unknown';
  stale: boolean;                                    // true after disconnect until resnapshot
  host: OmpHostSummary | null;
  logicalSessionId: string | null;
  transcript: TranscriptEntry[];                     // reduced from snapshot + transcript-append
  agents: OmpAgentSnapshot[];
  runState: 'idle' | 'running' | 'unknown';
  pendingUi: PendingUiEntry[];
  cursor: Cursor | null;
}
export interface SubagentObservationState {
  target: OmpSubagentTranscriptTarget;
  observationId: string;
  snapshot: OmpSubagentTranscriptSnapshot | null;
  stale: boolean;
  status: {state:'unavailable'|'incomplete'; code:string; detail?:string} | null;
  cursor: Cursor | null;
  attachmentId: string | null;
}

export interface Client {
  store: ClientStore;
  pair(baseUrl: string, code: string, deviceName: string): Promise<void>;     // stores credentials, sets environment
  connect(): Promise<void>;                                                    // opens WS, sends connection.hello, handles reconnect with backoff
  disconnect(): void;
  setForeground(foreground: boolean): void;                                    // backoff cap 5 s foreground / 30 s background; foregrounding retries now
  forget(): Promise<void>;                                                     // clears secure store + state
  revokeSelf(): Promise<void>;                                                 // POST /v1/devices/:id/revoke for this device
  refreshHosts(): Promise<void>;                                               // single-flight: overlapping calls share one GET /v1/hosts
  refreshTerminals(): Promise<void>;                                           // single-flight like refreshHosts
  hostModels(hostGeneration: string): Promise<OmpHostModel[]>;                 // GET /v1/hosts/:gen/models, on demand (model picker); never kept in state
  observe(hostGeneration: string): () => void;                                // starts omp.subscribe; stop sends omp.unsubscribe
  subagentTranscripts: {
    list(root: OmpSubagentTranscriptRoot): Promise<OmpSubagentTranscriptListResponse>;
  };
  observeSubagentTranscript(target: OmpSubagentTranscriptTarget): () => void;    // shared socket/refcount; stop never cancels child
  omp: {
    prompt(hostGeneration: string, logicalSessionId: string, text: string): Promise<RequestResult>;
    abort(hostGeneration: string): Promise<RequestResult>;
    answer(hostGeneration: string, interactionId: string, answer: PendingAnswer, logicalSessionId?: string): Promise<RequestResult>;
    command(hostGeneration: string, command: OmpTypedCommand, logicalSessionId?: string): Promise<RequestResult>;
  };
  terminal: {
    create(name?: string): Promise<TerminalSummary>;
    attach(terminalId: string, opts: { readOnly: boolean; onOutput(bytesBase64: string): void; onStatus(s: TerminalStatusMsg): void }): TerminalAttachment;
    terminate(terminalId: string, generation: string): Promise<void>;
  };
  usage: { read(): Promise<UsageResponse> };          // authenticated GET /v1/usage; screen-local, never global state
}
export interface TerminalAttachment {
  generation: string;
  input(text: string): void;                          // rejects (throws) when detached; never queued
  resize(grid: { cols: number; rows: number }, role: 'viewer-fit' | 'active-controller'): void;
  detach(): void;
}
export function createClient(services: PlatformServices): Client;
```

`createClient` must be instantiated once per app process; React binding is a thin `useClientState(selector)` hook implemented in apps/ios (not in client-core).

`subagentTranscriptKey(target)` is exported for child selectors. It encodes all three root fields plus the ordered full-stem ancestry; neither a registry agent id nor a nullable child UUID is a cache key. Child feed/diff/file views select this map and never fall back to the parent's `observations[hostGeneration]`.

## Non-goals (stay explicit in UI)

No answering tool approvals or non-`ask` prompts from the phone (OMP offers no route; they are shown read-only with "Answer in the terminal"), no TUI builtin slash commands as text (only the typed `omp.command` subset), no hot attach to OMP processes launched without the extension (those appear only as tmux terminals), no physical-device Tailscale path yet (Serve is not configured; HTTPS cert domain not enabled on the tailnet).

## Additive protocol features

All additive; schemas in `packages/contracts`. Older producers stay valid through defaults.

- `OmpHostSummary` + `tmux: {socketPath, sessionId:'$N', paneId:'%N'} | null` (default null), `sessionFile: string | null` (absolute JSONL path; default null), `queued: {id, kind:'steer'|'followUp', text}[]` (default `[]`, ids unique), `commands: {name, description?, source:'extension'|'custom'|'mcp'|'file'}[]`, `thinkingLevels: ('off'|'minimal'|'low'|'medium'|'high'|'xhigh')[]` (each default `[]`: the bridge does not know). The summary carries no model catalog (`models` was dropped: OMP's catalog is hundreds of entries, tens of KB per host, and every host list poll, snapshot and `omp.host` event repeated it); the phone fetches it with `GET /v1/hosts/:hostGeneration/models` (`HostModelsResponse {models: {id, label?, provider?}[]}`) when the model picker opens. The summary is strict, so an app that has this change rejects the extra `models` key of an older companion (restart the companion first; see docs/INSTALL.md).
- `PendingUiEntry` + `questions?: PendingQuestion[]` (select asks: every question, `{id, question, header?, context?, options, multi?, recommended? (0-based), allowCustom}`; ids unique; OMP's id or `q<n>`; `context` is the HTML form's text that belongs to the question, plain text, [ADR-002](adr/ADR-002-ask-question-context.md)), `toolName?`, `reason?` (approvals); options may carry `preview?`. `answerable` is `true` only for a `select` entry with `questions` on a host whose `omp.answer-ui` is supported (the schema rejects any other `answerable: true`); a capability change re-emits `pending-ui`.
- `OmpConversationSnapshot` + `queued` (same shape, default `[]`).
- Observation `queue-changed {ns:'omp.observation', kind:'queue-changed', logicalSessionId, hostGeneration, queued}` — full replacement of the queue.
- `omp.prompt` / `ipc.prompt` + `mode: 'auto'|'steer'|'followUp'` (default `auto`: idle → plain prompt, running → steer, the TUI's Enter).
- WS client → server (answered by `request.result`, outcome `accepted|rejected|unknown`; codes `cwd-mismatch`, `not-found`, `host-busy`, `interaction-not-pending`, `answer-invalid`, `command-unsupported`, `command-failed`, plus the existing `stale-generation`/`capability-unsupported`):

| WS message | IPC frame (→ `ipc.result`) |
| --- | --- |
| `omp.session.new {clientOperationId, scope, hostGeneration}` | `ipc.session.new {clientOperationId}` |
| `omp.session.switch {clientOperationId, scope, hostGeneration, sessionFile}` | `ipc.session.switch {clientOperationId, sessionFile}` |
| `omp.answer {clientOperationId, scope, hostGeneration, logicalSessionId, interactionId, answer}` | `ipc.answer {clientOperationId, logicalSessionId, interactionId, answer}` |
| `omp.command {clientOperationId, scope, hostGeneration, logicalSessionId, command}` | `ipc.command {clientOperationId, logicalSessionId, command}` |

- HTTP:

| route | body → response |
| --- | --- |
| `GET /v1/projects` | `{projects: ProjectSummary[]}`; `ProjectSummary {name, cwd, liveHosts}` (cwd unique) |
| `GET /v1/projects/sessions?cwd=<cwd>` | `{sessions: SavedSessionSummary[]}`; `SavedSessionSummary {sessionFile, id, title:string\|null, timestamp (ISO), cwd, turns:number\|null, live}` (`live`: a live host has this `sessionFile`) |
| `POST /v1/hosts/launch` | `LaunchRequest {projectCwd, mode:'fresh'\|'continue'\|'resume', sessionFile? (required iff resume), name?}` → `LaunchResponse {host: OmpHostSummary, terminal:{terminalId, generation, name}}` |

  New error codes: 409 `extension-not-installed`, 409 `already-live`, 504 `launch-timeout`.
- Capability ids: host-side `omp.prompt` (mode auto), `omp.prompt.steer`, `omp.prompt.followUp`, `omp.abort`, `omp.session.new`, `omp.session.switch`, `omp.answer-ui` (supported when the bridge owns `ask` for the session: main agent, UI, `invokeTool`; else `unsupported` with a reason), `omp.command` (supported when the bridge exposes the typed command route); companion-side `omp.launch`, `files.read` (`GET /v1/files`), `files.list` (`GET /v1/files/list`), `usage.read` (`GET /v1/usage`). `CapabilityId` segments after the first may be camelCase.
