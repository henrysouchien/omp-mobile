import {
  ClientError,
  companionSupport,
  formatDuration,
  isProtocolMismatch,
  outdatedSide,
  type ConnectionState,
  type ObservationState,
  type OperationSupport,
  type SessionListDescriptor,
} from "@omp-mobile/client-core";
import type {
  OmpAgentSnapshot,
  OmpHostCommand,
  OmpHostModel,
  OmpHostSummary,
  OmpSessionRecap,
  OmpTypedCommand,
  OmpSubagentTranscriptRoot,
  OmpSubagentTranscriptDescriptor,
  RequestResult,
  SavedSessionSummary,
  TerminalBridge,
  TerminalOwner,
  TerminalStatus,
  TerminalSummary,
  ToolCallView,
  TranscriptEntry,
} from "@omp-mobile/contracts";
import type { SessionActivity, StatusPillTone } from "@omp-mobile/native-ui";

/** Saved child reads require affirmative support from the current companion handshake. */
export function subagentTranscriptAccess(connection: ConnectionState) {
  const { support } = companionSupport(connection, "omp.observe.subagent-transcript");
  return {
    supported: support === "supported",
    unsupported: support === "unsupported",
    message: support === "unsupported" ? "Update the companion on your Mac to open subagent conversations" : null,
  };
}

export interface Badge {
  readonly label: string;
  readonly tone: StatusPillTone;
}

/**
 * The one sentence every "not connected to the Mac" surface uses (Home and Conversation banners). The
 * reconnect loop is automatic, so reconnecting and disconnected read the same.
 */
export const OFFLINE_NOTICE = "Offline — reconnecting to your Mac";

/**
 * Designed state for a frame or response this build cannot read (client-core `protocol-mismatch`): the
 * session's OMP bridge or the companion is another version, and waiting will not fix it.
 */
export const PROTOCOL_MISMATCH_TEXT = "This session's bridge or companion is a different version — restart it (see INSTALL)";
export const APP_OUTDATED_TEXT = "The companion on your Mac is newer than this app — update the app";
export const COMPANION_OUTDATED_TEXT = "The companion on your Mac is older than this app — update it (see INSTALL)";

/** The sentence for a {@link isProtocolMismatch} error: which side to update when the versions say so, else the general one. */
export function mismatchText(error: string | null | undefined): string {
  const side = outdatedSide(error);
  return side === "app" ? APP_OUTDATED_TEXT : side === "companion" ? COMPANION_OUTDATED_TEXT : PROTOCOL_MISMATCH_TEXT;
}

/** Why the socket is down: a version mismatch (no retry heals it), else the usual offline sentence. */
export function offlineNotice(connection: ConnectionState): string {
  return connection.kind === "disconnected" && isProtocolMismatch(connection.reason) ? mismatchText(connection.reason) : OFFLINE_NOTICE;
}

/**
 * Header connection pill. Any lost connection is `Offline` (warning, not danger) once lists were loaded:
 * the rows are real but no longer live.
 */
export function connectionBadge(connection: ConnectionState, hasCachedData: boolean): Badge {
  switch (connection.kind) {
    case "connected":
      return { label: "Connected", tone: "success" };
    case "connecting":
      return { label: "Connecting", tone: "subtle" };
    case "reconnecting":
    case "disconnected":
      if (connection.kind === "disconnected" && isProtocolMismatch(connection.reason)) {
        return { label: "Version mismatch", tone: "danger" };
      }
      return hasCachedData ? { label: "Offline", tone: "warning" } : { label: "Disconnected", tone: "danger" };
    case "revoked":
      return { label: "Revoked", tone: "danger" };
    case "unpaired":
      return { label: "Not paired", tone: "subtle" };
  }
}

/**
 * OMP agent hub status (agent-hub-renderer.ts): running, idle, parked (resumable, no live session), aborted. The
 * roster rides the additive raw bridge contract, so an agent without a hub status reports its run state.
 */
export type AgentStatus = NonNullable<OmpAgentSnapshot["status"]> | "unknown";

export function agentStatus(agent: OmpAgentSnapshot): AgentStatus {
  return agent.status ?? agent.runState;
}

export function agentStatusBadge(status: AgentStatus): Badge {
  switch (status) {
    case "running":
      return { label: "Running", tone: "update" };
    case "idle":
      return { label: "Idle", tone: "subtle" };
    case "parked":
      return { label: "Parked", tone: "subtle" };
    case "aborted":
      return { label: "Aborted", tone: "danger" };
    case "unknown":
      return { label: "Unknown", tone: "subtle" };
  }
}

/** Hub kind label: the main agent, a subagent by its definition (`task`, `sonic`), or a read-only advisor. */
export function agentKindLabel(agent: OmpAgentSnapshot): string {
  switch (agent.kind ?? (agent.role === "root" ? "main" : agent.role === "child" ? "sub" : undefined)) {
    case "main":
      return "Main agent";
    case "sub":
      return agent.agentType ?? "Subagent";
    case "advisor":
      return "Advisor · read-only";
    case undefined:
      return "Agent";
  }
}

/**
 * OMP's hub "Current" line for a running agent — the tool and its argument preview (agent-hub.ts: `bash · for i
 * in …`) — plus how long the run has taken. Elapsed sits before the preview so the one-line row's tail truncation
 * cuts the preview, not the ticking time. Undefined unless the agent is running a tool.
 */
export function agentActivity(agent: OmpAgentSnapshot): string | undefined {
  if (agentStatus(agent) !== "running" || !agent.currentTool) return undefined;
  return [agent.currentTool, agent.elapsedMs === undefined ? undefined : formatDuration(agent.elapsedMs), agent.currentToolArgs]
    .filter(Boolean)
    .join(" · ");
}

/** `24K`, `200K`, `1.2M` (OMP context-thresholds.ts token formatting). */
function compactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(Math.round(tokens));
}

/** OMP's context segment as one dim token: `12% · 24K/200K`, or `24K/?` when the window is unknown. */
export function contextUsageLabel(context: NonNullable<OmpHostSummary["context"]>): string {
  const window = context.window === undefined ? "?" : compactTokenCount(context.window);
  const usage = `${compactTokenCount(context.tokens)}/${window}`;
  return context.percent === undefined ? usage : `${Math.round(context.percent)}% · ${usage}`;
}

/** Working-pill verb for a running tool's view (OMP replaces "Working…" with what the agent is doing). */
const TOOL_VERBS: Partial<Record<ToolCallView["view"], string>> = {
  read: "Reading…",
  write: "Writing…",
  edit: "Editing…",
  bash: "Running a command…",
  grep: "Searching…",
  glob: "Searching…",
  find: "Searching…",
  web_search: "Searching the web…",
  eval: "Running code…",
  task: "Running agents…",
  todo: "Updating todos…",
  ask: "Asking…",
  wait: "Waiting for jobs…",
};

/**
 * What OMP's working line says (event-controller.ts): the bridge's activity verb (the tool intent, `Retrying (n/m)`,
 * `Compacting…`), else a verb for the newest tool still running, else undefined ("Working for …").
 */
export function workingVerb(host: OmpHostSummary | null, transcript: readonly TranscriptEntry[]): string | undefined {
  const verb = host?.activity?.verb.trim();
  // OMP's default loader text is the pill's own "Working for"; only a specific verb replaces it.
  if (verb && verb !== "Working…" && verb !== "Working...") return verb;
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const entry = transcript[index]!;
    if (entry.kind !== "tool") continue;
    const { call } = entry;
    if (call.phase !== "pending" && call.phase !== "running" && call.phase !== "partial") return undefined;
    return TOOL_VERBS[call.view] ?? `Running ${call.view === "mcp" ? call.tool : call.toolName}…`;
  }
  return undefined;
}

export function terminalStatusBadge(status: TerminalStatus | "connecting"): Badge {
  switch (status) {
    case "attached":
      return { label: "Attached", tone: "success" };
    case "exited":
    case "terminated":
      return { label: status === "exited" ? "Exited" : "Terminated", tone: "danger" };
    case "unavailable":
      return { label: "Unavailable", tone: "danger" };
    case "detached":
      return { label: "Detached", tone: "warning" };
    case "creating":
    case "discovered":
    case "connecting":
      return { label: "Connecting", tone: "subtle" };
  }
}

export function ownerLabel(owner: TerminalOwner): string {
  switch (owner) {
    case "companion":
      return "Phone";
    case "external":
      return "Mac";
    case "omp":
      return "OMP";
    case "unknown":
      return "Unknown";
  }
}

/**
 * A terminal whose OMP the companion skipped for its bridge's raw protocol: the row's note, its pill, and the
 * whole fix for VoiceOver. `older` = the extension is behind, `newer` = the companion is.
 */
export const TERMINAL_BRIDGE_TEXT: Record<TerminalBridge, { readonly note: string; readonly action: string; readonly fix: string }> = {
  older: {
    note: "OMP here runs an older bridge",
    action: "Update extension",
    fix: "update the OMP Mobile extension and start a new OMP session",
  },
  newer: {
    note: "OMP here runs a newer bridge",
    action: "Update companion",
    fix: "update the companion on your Mac",
  },
};

export function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) || "/" : trimmed;
}

/**
 * Last non-synthetic prompt this phone observed in the host's current session, collapsed to one line. A live view
 * is the current session (switches are pushed); a retained stale view counts only while the host list still names
 * its session, so a terminal `/new` never leaves the previous session's prompt as the title.
 */
function lastUserPrompt(host: OmpHostSummary, observation: ObservationState | undefined): string | undefined {
  if (!observation || (observation.stale && observation.logicalSessionId !== host.logicalSessionId)) return undefined;
  const transcript = observation.transcript;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const entry = transcript[i]!;
    if (entry.kind !== "user" || entry.synthetic) continue;
    const text = entry.text.replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return undefined;
}

/**
 * OMP's session name (title slot / `/rename` / auto-title): the pushed host summary while this phone observes the
 * host (renames arrive on `omp.host`), else the polled host list, else the snapshot's title when no summary is known.
 * A stale observation's pushed summary is older than the list, so it never wins. Undefined while unnamed.
 */
export function sessionName(host: OmpHostSummary | null, observation: ObservationState | undefined): string | undefined {
  const summary = (observation && !observation.stale ? observation.host : null) ?? host ?? observation?.host;
  return (summary ? summary.sessionName?.trim() : observation?.title?.trim()) || undefined;
}

/**
 * Session title on Home and in the Conversation header: OMP's session name, else the last prompt this phone
 * observed (OMP's resume picker titles unnamed sessions by their prompt), else the project folder.
 */
export function hostTitle(host: OmpHostSummary, observation?: ObservationState): string {
  return sessionName(host, observation) ?? lastUserPrompt(host, observation) ?? basename(host.cwd);
}

const SPOKEN_TITLE_MAX = 120;

/**
 * A session title as given to the screen reader: titles can be whole prompts thousands of characters long, which
 * line limits hide on screen but VoiceOver would read in full. Cuts at the last word break within the limit (or
 * mid-word when the first word alone is longer) and ends with an ellipsis.
 */
export function spokenTitle(title: string): string {
  if (title.length <= SPOKEN_TITLE_MAX) return title;
  const head = title.slice(0, SPOKEN_TITLE_MAX + 1);
  const wordEnd = head.search(/\s+\S*$/);
  const cut = wordEnd > 0 ? head.slice(0, wordEnd) : head.slice(0, SPOKEN_TITLE_MAX);
  return `${cut.trimEnd()}…`;
}

/** `/Users/me/code/labs/app` → `~/code/labs/app` (the phone does not know `$HOME`; macOS homes only). */
export function shortenPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/\/+$/, "") || "/";
}

/**
 * Home row status word. Offline wins (nothing is live), then an OMP the companion marked as not responding (its run
 * stopped beating: it cannot take answers or prompts either), then a pending OMP prompt, then the run state: working
 * while the main agent runs or any subagent does (OMP keeps its working loader and agents badge up while a
 * background subagent runs after the main agent settled). While this phone holds a live subscription the observed
 * summary, pending prompts and run state are current (pushed); otherwise the host list's (polled): `awaitingInput` is
 * the companion's own view of the same pending prompts. A retained stale view is never trusted.
 */
export function hostActivity(host: OmpHostSummary, observation: ObservationState | undefined, live: boolean): Exclude<SessionActivity, "failed"> {
  if (!live) return "offline";
  const observed = observation && !observation.stale ? observation : undefined;
  const summary = observed?.host ?? host;
  if (summary.unresponsiveSince !== undefined) return "unresponsive";
  if (observed ? observed.pendingUi.length > 0 : host.awaitingInput === true) return "needs-input";
  return (observed?.runState ?? host.runState) === "running" || (summary.agentsRunning ?? 0) > 0 ? "working" : "idle";
}

export interface SubagentRun {
  /** `Running agents… SuiteTrials` (OMP's `task` verb and the running subagents' names), or a count without a roster. */
  readonly label: string;
  /** Longest run among the named subagents, from their latest progress frame; undefined when none reported one. */
  readonly elapsedMs?: number;
}

/**
 * What a session whose main agent is idle is still running: its subagents. The count is the summary's
 * `agentsRunning` (OMP's agents badge); names and elapsed time come from a live observation's roster, the running
 * agents of kind `sub` as the badge counts them. Undefined while the main agent runs (its own activity speaks) or no
 * subagent runs. A retained stale view is never trusted.
 */
export function subagentRun(host: OmpHostSummary, observation: ObservationState | undefined): SubagentRun | undefined {
  const observed = observation && !observation.stale ? observation : undefined;
  const count = (observed?.host ?? host).agentsRunning ?? 0;
  if (count === 0 || (observed?.runState ?? host.runState) === "running") return undefined;
  const running = (observed?.agents ?? []).filter((agent) => agent.kind === "sub" && agentStatus(agent) === "running");
  if (running.length === 0) return { label: `Running ${count} ${count === 1 ? "agent" : "agents"}…` };
  let elapsedMs: number | undefined;
  for (const agent of running) if (agent.elapsedMs !== undefined) elapsedMs = Math.max(elapsedMs ?? 0, agent.elapsedMs);
  const label = `${TOOL_VERBS.task} ${running.map((agent) => agent.label ?? agent.agentId).join(", ")}`;
  return elapsedMs === undefined ? { label } : { label, elapsedMs };
}

/**
 * Home row subtitle: the project folder, never the session name (that is the title). When the folder is
 * already the title (unnamed, no prompt observed), the shortened path says where it lives instead.
 */
export function hostSubtitle(host: OmpHostSummary, title: string): string {
  const folder = basename(host.cwd);
  return title === folder ? shortenPath(host.cwd) : folder;
}

/** OMP's persisted takeaway is plain historical context, not a generated mobile title. */
export function sessionRecapText(recap: OmpSessionRecap | null | undefined): string | undefined {
  return recap?.text.replace(/\s+/g, " ").trim() || undefined;
}

/** Use exactly Home's displayed title and status when adapting OMP facts to the neutral list model. */
export function hostListDescriptor(
  host: OmpHostSummary,
  observation: ObservationState | undefined,
  live: boolean,
): SessionListDescriptor {
  const summary = observation && !observation.stale ? observation.host ?? host : host;
  return {
    id: host.hostGeneration,
    title: hostTitle(host, observation),
    projectKey: summary.cwd,
    projectLabel: basename(summary.cwd),
    activity: hostActivity(host, observation, live),
    ...(summary.sessionUpdatedAt ? { updatedAt: summary.sessionUpdatedAt } : {}),
    openedAt: summary.startedAt,
  };
}

/** Session-file metadata is not completion or unread state; disclose the runtime-open fallback. */
export function hostRecency(host: OmpHostSummary, now: number): string {
  return host.sessionUpdatedAt
    ? `Updated ${relativeTime(host.sessionUpdatedAt, now)}`
    : `Opened ${relativeTime(host.startedAt, now)}`;
}

/** "Last seen 5m ago" for rows of a list fetched before the connection dropped. */
export function lastSeenLabel(loadedAt: number, now: number): string {
  return `Last seen ${relativeTime(new Date(loadedAt).toISOString(), now)}`;
}

export type OutcomeAction =
  | "prompt"
  | "steer"
  | "followUp"
  | "abort"
  | "session-new"
  | "session-switch"
  | "answer"
  | "answer-cancel"
  /** A listed host command (`/name …`) sent through `omp.prompt`. */
  | "command"
  | `command-${OmpTypedCommand["op"]}`;

const SENT_TEXT: Record<OutcomeAction, { sent: string; accepted: string }> = {
  prompt: { sent: "Sent", accepted: "Accepted by OMP" },
  steer: { sent: "Steer sent", accepted: "Steering OMP" },
  followUp: { sent: "Follow-up sent", accepted: "Queued as follow-up" },
  abort: { sent: "Stop sent", accepted: "Stopped" },
  "session-new": { sent: "New session requested", accepted: "New session started" },
  "session-switch": { sent: "Switch requested", accepted: "Switched session" },
  answer: { sent: "Answer sent", accepted: "Answered" },
  "answer-cancel": { sent: "Cancel sent", accepted: "Question cancelled — OMP stopped the turn" },
  command: { sent: "Command sent", accepted: "Command accepted by OMP" },
  "command-rename": { sent: "Rename sent", accepted: "Session renamed" },
  "command-thinking": { sent: "Thinking level sent", accepted: "Thinking level set" },
  "command-serviceTier": { sent: "Service tier sent", accepted: "Service tier set" },
  "command-compact": { sent: "Compact sent", accepted: "Compaction accepted by OMP" },
  "command-model": { sent: "Model change sent", accepted: "Model switched" },
  "command-followUpMode": { sent: "Follow-up mode sent", accepted: "Follow-up mode set" },
};

/** Companion/extension rejection codes the user can act on. */
const REJECTION_TEXT: Record<string, string> = {
  "host-busy": "OMP is busy — wait until it is idle",
  "cwd-mismatch": "That session belongs to a different folder",
  "not-found": "That session file no longer exists",
  "not-admitted": "OMP did not take the prompt",
  "slash-command-unsupported": "The phone can only send commands OMP lists for this session",
  "interaction-not-pending": "Already answered in the terminal",
  "answer-invalid": "OMP did not accept that answer",
  "command-unsupported": "This OMP cannot do that from the phone",
  "command-failed": "OMP could not do that",
  // The OMP this view acted on is gone (exited, or replaced by a resumed OMP on the same session file).
  "stale-generation": "That session has ended — open the new one",
};

/** Codes whose companion/extension `detail` says what went wrong (OMP's own error text). */
const DETAILED_CODES: Record<string, true> = { "answer-invalid": true, "command-failed": true };

/** Refusals that report a benign state rather than an error: shown without the "Rejected:" prefix. */
const INFORMATIONAL_CODES: Record<string, true> = { "interaction-not-pending": true };

/** One transient status line for a request outcome. */
export function describeOutcome(action: OutcomeAction, result: RequestResult): string {
  switch (result.outcome) {
    case "sent":
      return SENT_TEXT[action].sent;
    case "accepted":
      return SENT_TEXT[action].accepted;
    case "rejected": {
      const code = result.code;
      const text = (code && Object.hasOwn(REJECTION_TEXT, code) ? REJECTION_TEXT[code] : code) ?? "no reason given";
      const detail = code && DETAILED_CODES[code] && result.detail ? ` — ${result.detail}` : "";
      return code && INFORMATIONAL_CODES[code] ? `${text}${detail}` : `Rejected: ${text}${detail}`;
    }
    case "unknown":
      return "Unknown outcome — check the terminal";
  }
}

/** Rejected and unknown outcomes carry a reason worth reading: their status line stays longer. */
export function outcomeNeedsReading(result: RequestResult): boolean {
  return result.outcome === "rejected" || result.outcome === "unknown";
}

/** Longest a Send waits for the companion's answer before the composer is released. */
export const SEND_REPLY_TIMEOUT_MS = 20_000;

/** A Send whose request never settled within SEND_REPLY_TIMEOUT_MS: it may have reached OMP all the same. */
export const NO_REPLY_TEXT = "No reply — it may have been sent. Check before sending again";

/**
 * Why a Send tap did nothing: the view's blocker, else the previous send still awaiting its answer, else
 * OMP's session not known yet. A refused Send is never silent.
 */
export function refusedSendText(blocker: string | null, inFlight: boolean): string {
  return `Not sent: ${blocker ?? (inFlight ? "Still sending the previous message" : "OMP's session is not known yet")}`;
}

/**
 * The listed host command a composer prompt runs (`/name` or `/name args` where `name` is in `host.commands`), else
 * null. OMP echoes no user row for extension/custom commands, so such a send settles on its receipt.
 */
export function hostCommandPrompt(text: string, commands: readonly OmpHostCommand[]): string | null {
  const match = /^\/(\S+)(?:\s|$)/.exec(text.trim());
  if (!match) return null;
  const name = match[1]!;
  return commands.some((command) => command.name === name) ? name : null;
}

/** What to do when the OMP's bridge predates a phone lane (`omp.command`, `omp.answer-ui`). */
export const UPDATE_BRIDGE_TEXT = "Update the OMP Mobile extension and start a new OMP session to use this from the phone.";

/**
 * Reasons a bridge from before the command and answer lanes gives for them: an old bridge advertises `omp.command`
 * as "TUI builtins are not reachable from the bridge" and `omp.answer-ui` as "no host API"; an older one does not
 * advertise them at all.
 */
const LEGACY_BRIDGE_REASONS: Record<string, true> = {
  "TUI builtins are not reachable from the bridge": true,
  "no host API": true,
};

/** Whether an unsupported operation is unsupported only because OMP runs an older OMP Mobile extension. */
export function bridgeTooOld(support: OperationSupport): boolean {
  if (support.support === "supported") return false;
  const reason = support.reason;
  return reason === undefined || Object.hasOwn(LEGACY_BRIDGE_REASONS, reason) || reason.endsWith("is not advertised by this host");
}

/** Alert body for an operation this host cannot do: what to do about an old bridge (its reason under it), else the reason. */
export function unsupportedMessage(support: OperationSupport, fallback: string): string {
  if (bridgeTooOld(support)) return support.reason ? `${UPDATE_BRIDGE_TEXT}\n\n${support.reason}` : UPDATE_BRIDGE_TEXT;
  return support.reason ?? fallback;
}

/** One provider's models in the model picker. */
export interface ModelSection {
  readonly provider: string;
  readonly data: readonly OmpHostModel[];
}

/** A model's row title: OMP's display name, else its id without the `provider/` prefix. */
export function modelTitle(model: OmpHostModel): string {
  if (model.label) return model.label;
  const prefix = model.provider ? `${model.provider}/` : "";
  return prefix && model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id;
}

/**
 * The model picker's list: `models` matching every word of `query` (in id, name or provider), grouped by
 * provider in OMP's order, with the current model's provider first and the current model first in it, so it is in
 * view when the sheet opens.
 */
export function modelSections(models: readonly OmpHostModel[], current: string | undefined, query: string): ModelSection[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, OmpHostModel[]>();
  for (const model of models) {
    const haystack = `${model.id} ${model.label ?? ""} ${model.provider ?? ""}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const provider = model.provider ?? "Other";
    const group = groups.get(provider);
    if (group) group.push(model);
    else groups.set(provider, [model]);
  }
  const sections = [...groups].map(([provider, data]) => ({ provider, data }));
  const at = sections.findIndex((section) => section.data.some((model) => model.id === current));
  if (at < 0) return sections;
  const [section] = sections.splice(at, 1);
  const data = [...section!.data].sort((a, b) => Number(b.id === current) - Number(a.id === current));
  return [{ provider: section!.provider, data }, ...sections];
}

/** Saved session label (OMP's resume picker): its title, else its first message, else the short session id. */
export function savedSessionTitle(session: SavedSessionSummary): string {
  return session.title?.trim() || session.firstMessage?.trim() || `Session ${session.id.slice(0, 8)}`;
}

/** "just now", "5m ago", "3h ago", "2d ago", else a short date. */
export function relativeTime(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "Title · 3h ago · 12 turns" meta line for a saved session row. */
export function savedSessionMeta(session: SavedSessionSummary, now: number): string {
  const turns = session.turns === null ? null : `${session.turns} ${session.turns === 1 ? "turn" : "turns"}`;
  return [relativeTime(session.timestamp, now), turns].filter(Boolean).join(" · ");
}

/** The live OMP host running in this tmux session (companion terminal ids are tmux `$N` ids). */
export function hostInTerminal(terminal: TerminalSummary, hosts: readonly OmpHostSummary[]): OmpHostSummary | null {
  return hosts.find((host) => host.tmux?.sessionId === terminal.terminalId) ?? null;
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface LaunchErrorText {
  readonly title: string;
  readonly detail: string;
}

/** Launch failures with the companion's own detail, plus what to do about the ones the user can fix. */
export function describeLaunchError(cause: unknown): LaunchErrorText {
  const detail = errorMessage(cause);
  const code = cause instanceof ClientError ? cause.code : null;
  switch (code) {
    case "extension-not-installed":
      return {
        title: "OMP Mobile extension not installed",
        detail:
          `${detail}\n\nOn the Mac, run \`omp-mobile-companion install-extension\` (add \`--target <dir>\` when the launch's agent directory is not ~/.omp; docs/INSTALL.md, "1. Install the OMP bridge"), then try again.`,
      };
    case "already-live":
      return { title: "Already open", detail: `${detail}\n\nOpen it from the OMP sessions list instead.` };
    case "launch-timeout":
      return {
        title: "OMP did not start",
        detail: `OMP did not register with the companion in time. Last output from its tmux pane:\n\n${detail}`,
      };
    case "forbidden":
      return { title: "Project not allowed", detail };
    default:
      return { title: "Could not start OMP", detail };
  }
}

/** "820 bytes", "12.4 KB", "1 MB", "3.4 MB" for the reader's size lines. */
export function fileSizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  const [value, unit] = bytes < 1024 * 1024 ? [bytes / 1024, "KB"] : [bytes / (1024 * 1024), "MB"];
  return `${Number(value.toFixed(1))} ${unit}`;
}

export interface FileErrorText {
  readonly title: string;
  readonly detail: string;
  /** Whether "Try Again" can help: a refusal or a missing session file stays so however often it is asked. */
  readonly retry: boolean;
}

/** The companion predates `files.read` (its handshake does not advertise it); a newer one opens the file by itself. */
export const UPDATE_COMPANION_FILES: FileErrorText = {
  title: "Update the companion to open files",
  detail: "The companion on your Mac is older than the file reader. Update it and this file opens.",
  retry: false,
};

/** A `local://` path with no OMP session file to resolve it against (`--no-session`, or not known yet). */
export const LOCAL_FILE_WITHOUT_SESSION: FileErrorText = {
  title: "Session file unavailable",
  detail: "local:// files are kept with an OMP session, and this conversation has no session file on your Mac.",
  retry: false,
};

/**
 * A conversation without an OMP host summary has no folder for a relative path. Unreachable in practice (every
 * snapshot carries the host and its required `cwd`), but a tap still opens the reader and says so, never nothing.
 */
export const FILE_ROOT_UNKNOWN: FileErrorText = {
  title: "Session folder unknown",
  detail: "The phone doesn't know which folder on your Mac this conversation runs in.",
  retry: false,
};

/**
 * A `forbidden` read, by the companion's `reason` (`apps/companion/src/files.ts`): a credential location, a path
 * outside the readable area (home and workspace roots, or the session's `local://` folder), a `local://` file of a
 * session the companion does not know, macOS file permissions, or a root the companion no longer knows. An absent
 * reason, or one this app does not know, gets the generic sentence. The protocol detail is for logs, not for people.
 */
function describeRefusal(reason: string | null, path: string): FileErrorText {
  switch (reason) {
    case "sensitive":
      return {
        title: "This file is private on the Mac",
        detail: "It can hold passwords or keys, so the companion never sends it to the phone.",
        retry: false,
      };
    case "outside-roots":
      return {
        title: "Outside the folders the phone may read",
        detail: path.startsWith("local://")
          ? "local:// files are read from this session's own folder on your Mac, and this path leaves it."
          : "The phone can open files in your home folder and in your projects on the Mac.",
        retry: false,
      };
    case "local-without-session":
      return {
        title: "Session not known on the Mac",
        detail: "local:// files are read only for an OMP session that is running or saved in a project, and this one is neither.",
        retry: false,
      };
    case "permission-denied":
      return { title: "Can't open this file", detail: "macOS doesn't let the companion read it.", retry: false };
    case "unknown-root":
      return {
        title: "Can't open this file",
        detail: "This conversation's folder is no longer a project or a running session on your Mac.",
        retry: false,
      };
    default:
      return { title: "Can't open this file", detail: "The companion on your Mac won't send it to the phone.", retry: false };
  }
}

/** Why the reader cannot show `path`, per companion error code, in words the user can act on. */
export function describeFileError(cause: unknown, path: string): FileErrorText {
  const detail = errorMessage(cause);
  const code = cause instanceof ClientError ? cause.code : null;
  if (code !== null && isProtocolMismatch(code)) {
    return {
      title: "Can't read this file",
      detail: "The companion answered in a format this app version doesn't know. Update the app or the companion.",
      retry: false,
    };
  }
  switch (code) {
    case "not-found":
      // The agent may write it next: asking again can succeed.
      return path.startsWith("local://")
        ? {
            title: "Session file not found",
            detail: `${path} isn't in this session's files on your Mac. OMP may not have written it yet.`,
            retry: true,
          }
        : { title: "File not found", detail: `${path} isn't on your Mac. It may have been moved or deleted.`, retry: true };
    case "forbidden":
      return describeRefusal(cause instanceof ClientError ? cause.reason : null, path);
    case "invalid-request":
      return { title: "Can't open this path", detail, retry: false };
    case "unauthenticated":
    case "revoked":
      return {
        title: "Not paired",
        detail: "This phone is no longer paired with the companion. Pair again in Settings.",
        retry: false,
      };
    case "client.network":
      return { title: "Can't reach your Mac", detail: "Pull down to try again once the companion is reachable.", retry: true };
    default:
      return { title: "Couldn't load the file", detail, retry: true };
  }
}

function parentDir(path: string): string {
  const slash = path.replace(/\/+$/, "").lastIndexOf("/");
  return slash < 0 ? "" : slash === 0 ? "/" : path.slice(0, slash);
}

/**
 * The reader header's location line (T3 `fileHeaderSubtitle`): `project · parent/dir` for a file in a workspace root
 * ("omp-mobile · docs", or the project alone at its top), the folder alone (`~/notes`) for any other file, and
 * "Session file" for a `local://` artifact whatever it resolves to. The project is the companion's name for the root
 * when the phone has the project list, else the root's folder name. Before the read answers, an authored path that
 * plainly sits in `root` is placed the same way; one that climbs out (`../`) shows no line rather than a guess.
 */
export function fileLocation(
  path: string,
  root: string,
  file: { readonly path: string; readonly root: string | null } | null,
  projects: readonly { readonly name: string; readonly cwd: string }[],
): string | null {
  if (path.startsWith("local://")) return "Session file";
  const place = (workspace: string, relative: string): string => {
    const project = projects.find((p) => p.cwd === workspace)?.name ?? basename(workspace);
    return [project, parentDir(relative)].filter(Boolean).join(" · ");
  };
  if (file !== null) return file.root === null ? shortenPath(parentDir(file.path)) : place(file.root, file.path);
  const workspace = root.replace(/\/+$/, "");
  const authored = path.startsWith(`${workspace}/`) ? path.slice(workspace.length + 1) : path.replace(/^(\.\/)+/, "");
  if (authored.split("/").includes("..")) return null;
  if (authored.startsWith("/") || authored.startsWith("~/")) return shortenPath(parentDir(authored)) || null;
  return place(workspace, authored);
}

export interface AgentTreeRow {
  readonly agent: OmpAgentSnapshot;
  readonly depth: number;
}

/**
 * Depth-first agent tree in roster order: each agent followed by its children. Agents whose parent
 * is not in the roster (or that sit in a parent cycle) start at depth 0, so every agent is listed once.
 */
export function agentTree(agents: readonly OmpAgentSnapshot[]): AgentTreeRow[] {
  const ids = new Set(agents.map((agent) => agent.agentId));
  const children = new Map<string, OmpAgentSnapshot[]>();
  for (const agent of agents) {
    if (agent.parentAgentId && ids.has(agent.parentAgentId)) {
      const list = children.get(agent.parentAgentId) ?? [];
      list.push(agent);
      children.set(agent.parentAgentId, list);
    }
  }
  const rows: AgentTreeRow[] = [];
  const seen = new Set<string>();
  const visit = (agent: OmpAgentSnapshot, depth: number) => {
    if (seen.has(agent.agentId)) return;
    seen.add(agent.agentId);
    rows.push({ agent, depth });
    for (const child of children.get(agent.agentId) ?? []) visit(child, depth + 1);
  };
  for (const agent of agents) {
    if (!agent.parentAgentId || !ids.has(agent.parentAgentId)) visit(agent, 0);
  }
  // Whatever is left hangs off a parent cycle; list it flat rather than drop it.
  for (const agent of agents) visit(agent, 0);
  return rows;
}

/** Capture a durable subject, never substitute a newly switched session for a retained transcript. */
export function subagentTranscriptRoot(host: OmpHostSummary | null, logicalSessionId: string | null): OmpSubagentTranscriptRoot | null {
  return host?.sessionFile && logicalSessionId && host.logicalSessionId === logicalSessionId
    ? { cwd: host.cwd, rootSessionFile: host.sessionFile, rootLogicalSessionId: logicalSessionId }
    : null;
}

export function rootOwnsRoster(root: OmpSubagentTranscriptRoot | null, host: OmpHostSummary | null): boolean {
  return root !== null && host?.logicalSessionId === root.rootLogicalSessionId &&
    host.sessionFile === root.rootSessionFile && host.cwd === root.cwd;
}

export interface AgentTranscriptRow {
  readonly agent: OmpAgentSnapshot | null;
  readonly descriptor: OmpSubagentTranscriptDescriptor | null;
  readonly depth: number;
  readonly key: string;
}

/** Parent references define ancestry; dotted ids are opaque filename stems, not separators. */
export function rosterAgentPath(agent: OmpAgentSnapshot, agents: readonly OmpAgentSnapshot[]): string[] | null {
  const path: string[] = [];
  const seen = new Set<string>();
  let current: OmpAgentSnapshot | undefined = agent;
  while (current && current.role !== "root" && current.kind !== "main") {
    if (current.kind === "advisor" || seen.has(current.agentId)) return null;
    seen.add(current.agentId);
    path.unshift(current.agentId);
    current = agents.find((candidate) => candidate.agentId === current!.parentAgentId);
  }
  return path.length > 0 ? path : null;
}

export function agentTranscriptRows(
  agents: readonly OmpAgentSnapshot[],
  descriptors: readonly OmpSubagentTranscriptDescriptor[],
  parentPath?: readonly string[],
): AgentTranscriptRow[] {
  const keyed = new Map<string, AgentTranscriptRow>();
  for (const descriptor of descriptors) {
    const path = descriptor.target.agentPath;
    const key = JSON.stringify(path);
    keyed.set(key, { key, descriptor, agent: null, depth: path.length });
  }
  const other: AgentTranscriptRow[] = [];
  for (const agent of agents) {
    const path = rosterAgentPath(agent, agents);
    if (path === null) {
      other.push({ key: `roster:${agent.agentId}`, agent, descriptor: null, depth: 0 });
      continue;
    }
    const key = JSON.stringify(path);
    keyed.set(key, { key, descriptor: keyed.get(key)?.descriptor ?? null, agent, depth: path.length });
  }
  const rows = [...keyed.values()];
  const result: AgentTranscriptRow[] = parentPath ? [] : other.filter((row) => row.agent?.kind !== "advisor");
  const seen = new Set<string>();
  const visit = (path: readonly string[]) => {
    for (const row of rows) {
      const candidate = row.descriptor?.target.agentPath ?? rosterAgentPath(row.agent!, agents)!;
      if (seen.has(row.key) || candidate.length !== path.length + 1 ||
          !path.every((part, index) => candidate[index] === part)) continue;
      seen.add(row.key);
      result.push({ ...row, depth: candidate.length - (parentPath?.length ?? 0) });
      visit(candidate);
    }
  };
  visit(parentPath ?? []);
  if (!parentPath) {
    // An orphaned persisted descendant remains visible even if its parent's file was removed.
    for (const row of rows) if (!seen.has(row.key)) result.push(row);
    result.push(...other.filter((row) => row.agent?.kind === "advisor"));
  }
  return result;
}

/** Source readiness is independent of execution status: a saved file never implies completion. */
export function subagentSourceNotice(
  snapshot: { availability: "ready" | "pending" | "unavailable"; truncatedBefore: number } | null,
  stale: boolean,
  status: { state: "unavailable" | "incomplete"; code: string; detail?: string } | null,
): string {
  if (status) return `${status.state === "incomplete" ? "Incomplete transcript" : "Transcript unavailable"} · ${status.code}${status.detail ? ` · ${status.detail}` : ""}${stale && snapshot ? " · Last saved view" : ""}`;
  if (!snapshot) return "Loading saved conversation…";
  if (stale) return "Last saved view · Waiting for a fresh snapshot";
  if (snapshot.availability === "pending") return "Waiting for the agent's first saved message";
  if (snapshot.availability === "unavailable") return "Saved conversation unavailable";
  return "Read-only · Saved conversation";
}

/** The bounded file window remains incomplete even when its last saved view is stale or unavailable. */
export function subagentHistoryNotice(truncatedBefore: number): string | null {
  return truncatedBefore > 0 ? `${truncatedBefore} earlier entries not loaded` : null;
}

/**
 * A replacement snapshot may be an append (including a sliding history window), or a rewritten branch.
 * Positional ids alone are insufficient. Tool identity/args stay stable as persisted results enrich the call.
 */
export function isPersistedTranscriptAppend(previous: readonly TranscriptEntry[], next: readonly TranscriptEntry[]): boolean {
  if (previous.length === 0) return true;
  if (next.length === 0) return false;
  const first = previous.findIndex((entry) => entry.id === next[0]!.id);
  if (first < 0 || previous.length - first > next.length) return false;
  for (let index = first; index < previous.length; index += 1) {
    const before = previous[index]!;
    const after = next[index - first]!;
    if (before.id !== after.id || before.kind !== after.kind) return false;
    if (before.kind === "tool" && after.kind === "tool") {
      // Result persistence changes phase, partial, output, diffs and other typed result fields in place.
      // Only authored call identity/arguments distinguish this lifecycle enrichment from another call.
      if (before.call.toolCallId !== after.call.toolCallId ||
          before.call.toolName !== after.call.toolName ||
          JSON.stringify(before.call.args) !== JSON.stringify(after.call.args)) return false;
    } else if (JSON.stringify(before) !== JSON.stringify(after)) return false;
  }
  return true;
}

const NO_TRANSCRIPT_AGENTS: readonly OmpAgentSnapshot[] = [];

/** Live roster support does not require the newer saved-transcript root metadata. */
export function transcriptRoster(
  root: OmpSubagentTranscriptRoot | null,
  observation: Pick<ObservationState, "host" | "agents" | "stale"> | undefined,
): readonly OmpAgentSnapshot[] {
  if (!observation || observation.stale || (root !== null && !rootOwnsRoster(root, observation.host))) return NO_TRANSCRIPT_AGENTS;
  return observation.agents;
}

/** Activity, elapsed time, labels and roster ordering do not change the saved directory's ancestry. */
export function subagentDirectoryRosterKey(agents: readonly OmpAgentSnapshot[]): string {
  return JSON.stringify(agents.map((agent) => JSON.stringify([
    agent.agentId, agent.parentAgentId, agent.role, agent.kind, agent.logicalSessionId,
  ])).sort());
}

export function subagentEmptyTitle(
  snapshot: { availability: "ready" | "pending" | "unavailable" } | null,
  status: { state: "unavailable" | "incomplete" } | null,
): string {
  if (status) return status.state === "incomplete" ? "Saved conversation incomplete" : "Saved conversation unavailable";
  if (snapshot?.availability === "unavailable") return "Saved conversation unavailable";
  if (snapshot?.availability === "pending") return "Waiting for saved messages";
  return snapshot ? "No saved messages" : "Loading saved conversation";
}
