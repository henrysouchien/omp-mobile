import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import {
  KnownCapabilityIds,
  OmpThinkingLevel,
  IpcProtocolVersion,
  ManifestSchemaVersion,
  RAW_COALESCE_PER_SECOND,
  RawProtocolVersion,
  parseIpcMessage,
  type BlockedSince,
  type CapabilitiesManifest,
  type HostRegistration,
  type IpcAnswer,
  type IpcCommand,
  type IpcDrain,
  type IpcExtensionMessage,
  type IpcPrompt,
  type IpcQueueClear,
  type IpcRawEvent,
  type IpcRawSnapshotOk,
  type IpcRetire,
  type IpcReplace,
  type IpcSessionSwitch,
  type OmpAgentSnapshot,
  type OmpHostCommand,
  type OmpHostModel,
  OmpHostSummary,
  type OmpRunState,
  type OmpTmuxLocation,
  type OmpTypedCommand,
  type QueuedPrompt,
  type RawEventBody,
  type RawMessage,
  type RawSessionEvent,
  type RawToolApproval,
} from "@omp-mobile/contracts";
import type { AskOverride } from "./ask-tool";
import { blockedKind, type BlockedKind } from "./blocked-turn";
import { isRecord } from "./guards";
import type {
  OmpAgentRef,
  OmpAgentRegistry,
  OmpAgentSession,
  OmpCommandContext,
  OmpExtensionApi,
  OmpExtensionContext,
  OmpMessage,
  OmpModel,
  OmpServiceTierFamily,
  OmpSessionEvent,
  Unsubscribe,
} from "./omp-api";
import { laneSupport, type LaneSupport, type SelfCheck } from "./omp-api";
import type { HostLogger } from "./log";
import { LineDecoder } from "./ndjson";
import { BRIDGE_VERSION, Coalescer, rawClone } from "./raw";
import { SharedGitStatus } from "./shared-git-status";

/**
 * AgentSession events forwarded as raw `session` bodies. `agent_end` goes without its `messages` (they are
 * already in `session.messages`), `message_update` without `assistantMessageEvent` (the delta that `message`
 * already contains). `notice`, `todo_reminder`, `retry_fallback_*` and `irc_message` (its `message` is a
 * `CustomMessage`) go as OMP emits them (agent-session-events.ts:61-71).
 */
const FORWARDED_SESSION_EVENTS = new Set([
  "agent_start",
  "agent_end",
  "turn_start",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "model_changed",
  "auto_compaction_start",
  "auto_compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "retry_fallback_applied",
  "retry_fallback_succeeded",
  "notice",
  "todo_reminder",
  "irc_message",
]);
/** Session events after which the cached host status (thinking level, context, cost) is re-read. */
const STATUS_EVENTS = new Set(["agent_start", "agent_end", "message_end", "model_changed", "thinking_level_changed", "auto_compaction_end"]);
/** Thinking levels the contract accepts (OMP's `inherit` is not one: it is omitted). */
const THINKING_LEVELS: ReadonlySet<string> = new Set(OmpHostSummary.shape.thinkingLevel.unwrap().options);
/** Minimum interval between shared `git status` runs for one checkout. */
export const GIT_POLL_MS = 5000;
/** Longest subagent task / tool-args text a roster row carries. */
const ROSTER_TEXT_MAX = 240;
/** Newest messages an `ipc.raw.snapshot.ok` carries; halved while the frame exceeds the byte bound. */
export const SNAPSHOT_MESSAGES_MAX = 400;
export const SNAPSHOT_MESSAGES_MIN = 20;
export const SNAPSHOT_BYTES_MAX = 8 * 1024 * 1024;
/** Latest subagent bus frames kept for snapshots (oldest dropped first). */
export const BUS_FRAMES_MAX = 500;
/**
 * Registry poll interval. `AgentRegistry.attachSession` emits no change event (agent-registry.ts:290), so a
 * child that goes live after `registered` is only seen by re-listing the registry.
 */
export const ROSTER_POLL_MS = 1000;
/** Queue poll while a run streams: OMP emits no event when a steer/follow-up is queued or drained. */
export const QUEUE_POLL_MS = 500;
/**
 * While a run is live the bridge re-sends `ipc.host` this often even when nothing changed (advertised as
 * `heartbeatMs` in `ipc.hello.ok`), so the companion can tell a suspended or wedged OMP from a quiet one.
 */
export const HEARTBEAT_MS = 5_000;
/**
 * How long an idle prompt may go without a receipt before the bridge answers `unknown`/`sent`: OMP's pre-run work
 * (usage preflight, API key refresh, `before_agent_start` hooks) can take seconds on a real provider before
 * `agent_start`, and the companion should not wait that long to tell the phone the prompt reached OMP.
 */
export const PROMPT_RECEIPT_WINDOW_MS = 750;
/** How long `ipc.abort` waits for OMP to reach idle before answering `unknown`; below the companion's abort timeout. */
export const ABORT_RECEIPT_WINDOW_MS = 4_000;
/**
 * How long `ipc.answer` waits for the answered ask call's `tool_execution_end` before answering `unknown`; below the
 * companion's answer timeout.
 */
export const ANSWER_RECEIPT_WINDOW_MS = 4_000;
/**
 * How long `ipc.command` waits for OMP before answering `unknown`: `compact` resolves only once the LLM summary is
 * written. Below the companion's command timeout.
 */
export const COMMAND_RECEIPT_WINDOW_MS = 45_000;
/** Pending-UI id prefix of an ask (`ask:<toolCallId>`); approvals use the bare tool call id. */
const ASK_INTERACTION_PREFIX = "ask:";
/** Header search window for `ipc.session.switch` pre-checks (OMP's own listing reads 4 KiB). */
const SESSION_HEADER_BYTES = 64 * 1024;
/**
 * A companion that stops reading is dropped rather than buffering without bound; it resnapshots on reconnect.
 * Room for one maximal snapshot plus the stream behind it.
 */
const MAX_PENDING_OUTBOUND = 4 * SNAPSHOT_BYTES_MAX;
const MAX_INBOUND_LINE = 1024 * 1024;
/** `<pid>-<8 hex>` plus the suffixes this extension writes; used to find its own stale files. */
const OWN_FILE = /^(\d+)-[0-9a-f]{8}\.(?:json|sock)(?:\.tmp-[0-9a-f]+)?$/;
/** `bridge-<pid>.log` (src/log.ts); kept for post-mortems until its process is gone and it aged out. */
const OWN_LOG = /^bridge-(\d+)\.log$/;
export const STALE_LOG_MS = 7 * 24 * 60 * 60 * 1000;
/** Host commands, switchable models and accepted thinking levels (snapshot, summary and `commands` bodies). */
type CommandSet = Pick<IpcRawSnapshotOk, "commands" | "models" | "thinkingLevels">;

/** AgentSession.agent queue API; checked per operation because installed OMP versions can drift. */
interface AgentQueues {
  peekSteeringQueue(): readonly OmpMessage[];
  peekFollowUpQueue(): readonly OmpMessage[];
  replaceQueues(steering: OmpMessage[], followUp: OmpMessage[]): void;
}

/** OMP's run bracket where the session has it: a run paused on background work is active without streaming. */
function runActive(session: OmpAgentSession): boolean {
  return session.isRunActive ?? session.isStreaming;
}

/** Mirrors queued-messages.ts isHiddenUserCompanion, used by AgentSession.popLastQueuedMessage. */
function isHiddenUserCompanion(message: OmpMessage): boolean {
  return message.role === "custom" && message.display === false &&
    (message.customType === "session-agent-notice" || (message.attribution === "user" &&
      (message.customType === "ultrathink-notice" || message.customType === "orchestrate-notice" ||
        message.customType === "workflow-notice" || message.customType === "image-attachment-description" ||
        message.customType === "image-attachment" || message.customType === "video-attachment")));
}

function agentQueues(session: OmpAgentSession): AgentQueues | string {
  const agent = (session as OmpAgentSession & { readonly agent?: Partial<AgentQueues> }).agent;
  const missing = (["peekSteeringQueue", "peekFollowUpQueue", "replaceQueues"] as const)
    .filter((method) => typeof agent?.[method] !== "function")
    .map((method) => `session.agent.${method}`);
  return missing.length ? `Missing OMP API: ${missing.join(", ")}` : agent as AgentQueues;
}

function isUserPrompt(item: OmpMessage): boolean {
  return item.role === "user" || (item.role === "custom" && item.attribution === "user" && item.display !== false);
}

function textParts(item: OmpMessage): string[] {
  if (typeof item.content === "string") return [item.content];
  if (!Array.isArray(item.content)) return [];
  return item.content.filter((part: unknown) => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part: { text: string }) => part.text);
}

function matchesMessage(item: OmpMessage, messageId: string): boolean {
  return isUserPrompt(item) && textParts(item).some((text) => text.includes(`[msg ${messageId}]`));
}

function replacePromptText(item: OmpMessage, text: string): OmpMessage {
  if (typeof item.content === "string") return { ...item, content: text };
  let written = false;
  const content: unknown[] = [];
  for (const part of item.content as unknown[]) {
    if (isRecord(part) && part.type === "text") {
      if (!written) content.push({ ...part, text });
      written = true;
    } else content.push(part);
  }
  return { ...item, content };
}

interface QueueEdit {
  kept: OmpMessage[];
  removed: { index: number; message: OmpMessage }[];
  matched: number;
}

/** Retire, replace and drain share the same user/hidden-companion ownership boundary. */
function editQueue(queue: readonly OmpMessage[], edit: (item: OmpMessage) => OmpMessage | null | undefined): QueueEdit {
  const kept: OmpMessage[] = [];
  const positions: number[] = [];
  const removed: QueueEdit["removed"] = [];
  let matched = 0;
  for (const [index, item] of queue.entries()) {
    const replacement = edit(item);
    if (replacement === undefined) {
      kept.push(item);
      positions.push(index);
      continue;
    }
    while (kept.length && isHiddenUserCompanion(kept[kept.length - 1]!)) {
      removed.push({ index: positions.pop()!, message: kept.pop()! });
    }
    matched++;
    if (replacement === null) removed.push({ index, message: item });
    else {
      kept.push(replacement);
      positions.push(index);
    }
  }
  removed.sort((a, b) => a.index - b.index);
  return { kept, removed, matched };
}

/** Restore by original index into the live queue, retaining entries added while prompt admission was pending. */
function restoreQueue(current: readonly OmpMessage[], edit: QueueEdit): OmpMessage[] {
  const restored = [...current];
  for (const { index, message } of edit.removed) restored.splice(Math.min(index, restored.length), 0, message);
  return restored;
}

/** A failed queue replacement must not expose a partially applied edit. */
function replaceQueues(queues: AgentQueues, steering: OmpMessage[], followUp: OmpMessage[]): void {
  const beforeSteering = [...queues.peekSteeringQueue()];
  const beforeFollowUp = [...queues.peekFollowUpQueue()];
  try {
    queues.replaceQueues(steering, followUp);
  } catch (error) {
    const same = (a: readonly OmpMessage[], b: readonly OmpMessage[]) => a.length === b.length && a.every((item, index) => item === b[index]);
    if (!same(queues.peekSteeringQueue(), beforeSteering) || !same(queues.peekFollowUpQueue(), beforeFollowUp)) {
      queues.replaceQueues(beforeSteering, beforeFollowUp);
    }
    throw error;
  }
}

export interface BridgeHostOptions {
  session: OmpAgentSession;
  registry: OmpAgentRegistry;
  /** OMP registry id of the main agent (`ctx.agent.id`). */
  agentId: string;
  /** `$OMP_MOBILE_HOME` (default `~/.omp-mobile`). */
  home: string;
  ompVersion: string;
  fallbackCwd: string;
  logger: HostLogger;
  /** tmux pane hosting this OMP (`resolveTmuxLocation()` at `session_start`); null outside tmux. */
  tmux: OmpTmuxLocation | null;
  /** OMP's extension API: host commands and the typed command route. Absent → `omp.command` unsupported. */
  api?: OmpExtensionApi;
  /** The bridge's `ask` override (ask-tool.ts); absent when OMP would not take it. */
  ask?: AskOverride;
  /** The activation self-check of this session (index.ts); later sessions: {@link BridgeHost.setSelfCheck}. */
  selfCheck: SelfCheck;
  /** Wall clock for tool-start age; injected by deterministic host tests. */
  now?: () => number;
}

interface Connection {
  socket: Socket<undefined>;
  inbound: LineDecoder;
  outbound: Buffer | null;
  subscribed: boolean;
}

/** A coalesced AgentSession event (`message_update` / `tool_execution_update`); cloned only when sent. */
interface SessionEventItem {
  event: OmpSessionEvent;
  /** Absolute position of `event.message` (`message_update` / `message_end`). */
  index?: number;
}

/** Raw `session` body of an AgentSession event, without the fields that only duplicate other data. */
function sessionBody({ event, index }: SessionEventItem): Extract<RawEventBody, { kind: "session" }> {
  let forwarded: Record<string, unknown> = event;
  if (event.type === "message_update") {
    const { assistantMessageEvent: _delta, ...rest } = event;
    forwarded = rest;
  } else if (event.type === "agent_end") {
    const { messages: _messages, ...rest } = event;
    forwarded = rest;
  }
  // The clone of an object with a string `type` keeps that `type`.
  const cloned = rawClone(forwarded) as RawSessionEvent;
  return { kind: "session", event: cloned, ...(index === undefined ? {} : { index }) };
}

/** Raw clone of an OMP message (every `AgentMessage` has a string `role`, which the clone keeps). */
function cloneMessage(message: OmpMessage): RawMessage {
  const cloned = rawClone(message) as RawMessage;
  return cloned;
}

/** Raw clone of a stored `tool_approval_requested` event (stored only with a string `toolCallId`). */
function cloneApproval(event: Record<string, unknown>): RawToolApproval {
  const cloned = rawClone(event) as RawToolApproval;
  return cloned;
}

export function randomHex(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return isRecord(error) && error.code === "EPERM";
  }
}

/**
 * Deletes registrations/sockets left by bridge incarnations whose OMP process is gone, and their logs once
 * older than {@link STALE_LOG_MS}.
 */
export function removeStaleHostFiles(hostsDir: string, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(hostsDir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const path = join(hostsDir, name);
    try {
      const own = OWN_FILE.exec(name);
      const log = own ? null : OWN_LOG.exec(name);
      const pid = own?.[1] ?? log?.[1];
      if (pid === undefined || isPidAlive(Number(pid))) continue;
      if (log && now - statSync(path).mtimeMs < STALE_LOG_MS) continue;
      unlinkSync(path);
      removed.push(name);
    } catch {
      // Raced with another cleaner; nothing to do.
    }
  }
  return removed;
}

/**
 * Non-blocking counterpart to {@link removeStaleHostFiles} used on bridge startup so large host directories
 * never stall OMP's UI event loop.
 */
export async function removeStaleHostFilesAsync(hostsDir: string, now = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(hostsDir);
  } catch {
    return removed;
  }
  const YIELD_BATCH = 32;
  for (let i = 0; i < names.length; i++) {
    if (i > 0 && i % YIELD_BATCH === 0) {
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    const name = names[i]!;
    const path = join(hostsDir, name);
    try {
      const own = OWN_FILE.exec(name);
      const log = own ? null : OWN_LOG.exec(name);
      const pid = own?.[1] ?? log?.[1];
      if (pid === undefined || isPidAlive(Number(pid))) continue;
      if (log && now - (await stat(path)).mtimeMs < STALE_LOG_MS) continue;
      await unlink(path);
      removed.push(name);
    } catch {
      // Raced with another cleaner; nothing to do.
    }
  }
  return removed;
}

/** Which phone routes this host serves; drives the capability manifest. */
interface Routes {
  /** The session exposes an extension runner, so `newSession`/`switchSession` run through a command context (always in the TUI). */
  sessionControl: boolean;
  /** `true` when the bridge owns `ask` on this session (answers go through `ipc.answer`), else why not. */
  answerRoute: true | string;
  /** `true` when `ipc.command` is served (each op still answers `command-unsupported` if OMP lacks its API), else why not. */
  commandRoute: true | string;
}

function capabilities(hostGeneration: string, { sessionControl, answerRoute, commandRoute }: Routes): CapabilitiesManifest {
  const noRunner = { support: "unsupported" as const, reason: "no extension runner on this session" };
  return {
    schema: "omp-mobile.capabilities",
    schemaVersion: ManifestSchemaVersion,
    product: "omp",
    hostGeneration,
    protocol: { companion: IpcProtocolVersion },
    operations: [
      { id: KnownCapabilityIds.ompObserveConversation, support: "supported" },
      {
        id: KnownCapabilityIds.ompObserveAgents,
        support: "supported",
        reason:
          "roster completeness unverified: OMP emits no child attach notification, so live children are found by a 1s registry poll",
      },
      { id: KnownCapabilityIds.ompPrompt, support: "supported" },
      { id: KnownCapabilityIds.ompPromptSteer, support: "supported" },
      { id: KnownCapabilityIds.ompPromptFollowUp, support: "supported", reason: "queued until turn yields" },
      { id: KnownCapabilityIds.ompAbort, support: "supported", reason: "admitted once the run has stopped" },
      sessionControl
        ? { id: KnownCapabilityIds.ompSessionNew, support: "supported" }
        : { id: KnownCapabilityIds.ompSessionNew, ...noRunner },
      sessionControl
        ? { id: KnownCapabilityIds.ompSessionSwitch, support: "supported", reason: "same cwd only" }
        : { id: KnownCapabilityIds.ompSessionSwitch, ...noRunner },
      answerRoute === true
        ? { id: KnownCapabilityIds.ompAnswerUi, support: "supported", reason: "ask questions only; tool approvals are answered in the terminal" }
        : { id: KnownCapabilityIds.ompAnswerUi, support: "unsupported", reason: answerRoute },
      commandRoute === true
        ? { id: KnownCapabilityIds.ompCommand, support: "supported", reason: "rename, thinking, service tier, compact, model" }
        : { id: KnownCapabilityIds.ompCommand, support: "unsupported", reason: commandRoute },
    ],
    authRequirements: ["paired-device"],
    historyScope: "live-host-session",
    replay: { scope: "join-snapshot", retention: "in-memory-host" },
    disconnect: "host-continues",
    concurrentClients: "unverified",
    // A pending ask the bridge owns survives a companion reconnect: the snapshot's running tools carry it.
    interactionRecovery: answerRoute === true ? "unverified" : "none",
    submissionGuarantees: "none",
    rendererAvailable: false,
  };
}

/**
 * The tmux pane this process runs in. `$TMUX` is `<socketPath>,<serverPid>,<sessionIndex>` and
 * `$TMUX_PANE` is `%N`; the `$N` session id is asked from that tmux server once (null on any failure).
 */
export function resolveTmuxLocation(env: Record<string, string | undefined> = process.env): OmpTmuxLocation | null {
  const tmux = env.TMUX;
  const paneId = env.TMUX_PANE;
  if (!tmux || !paneId || !/^%\d+$/.test(paneId)) return null;
  const pidComma = tmux.lastIndexOf(",", tmux.lastIndexOf(",") - 1);
  if (pidComma <= 0) return null;
  const socketPath = tmux.slice(0, pidComma);
  const bin = Bun.which("tmux");
  if (!bin) return null;
  try {
    const result = Bun.spawnSync([bin, "-S", socketPath, "display-message", "-p", "-t", paneId, "#{session_id}"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2000,
    });
    const sessionId = result.stdout.toString().trim();
    if (result.exitCode !== 0 || !/^\$\d+$/.test(sessionId)) return null;
    return { socketPath, sessionId, paneId };
  } catch {
    return null;
  }
}

/**
 * Finished subagents of the session in `sessionFile`: OMP keeps each child's transcript as
 * `<session>/<id>.jsonl` next to the session file, but registers them only when its agent hub opens
 * (`registerPersistedSubagents`), so after a restart the registry lists live agents only. Direct children
 * only; advisor transcripts (`__advisor*.jsonl`) and backups are skipped, as OMP does. Sorted by id.
 */
export function persistedChildIds(sessionFile: string | null | undefined): string[] {
  if (!sessionFile?.endsWith(".jsonl")) return [];
  let names: string[];
  try {
    names = readdirSync(sessionFile.slice(0, -".jsonl".length));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".jsonl") && !name.startsWith("__advisor") && !name.includes(".bak"))
    .map((name) => name.slice(0, -".jsonl".length))
    .sort();
}

/**
 * Recorded `cwd` of an OMP session JSONL (256-byte title slot, then the `type:"session"` header line).
 * Opened non-blocking so a FIFO cannot stall OMP's event loop; throws for anything but a regular file.
 */
export function readSessionHeaderCwd(sessionFile: string): string | undefined {
  const fd = openSync(sessionFile, constants.O_RDONLY | constants.O_NONBLOCK);
  let head: string;
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a regular file: ${sessionFile}`);
    const buffer = Buffer.alloc(SESSION_HEADER_BYTES);
    head = buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
  } finally {
    closeSync(fd);
  }
  for (const line of head.split("\n")) {
    try {
      const entry: unknown = JSON.parse(line);
      if (isRecord(entry) && entry.type === "session") return typeof entry.cwd === "string" ? entry.cwd : undefined;
    } catch {
      // Title slot padding or a truncated tail line.
    }
  }
  return undefined;
}

/**
 * Pre-check for `ipc.session.switch`. Fails closed: the target must sit directly in the live session's
 * sessions directory (OMP keeps one per cwd, so same-cwd sessions share it) and be a regular file whose header
 * records `cwd`. Both sides are compared after realpath, so a symlinked sessions root (e.g. a symlinked
 * `~/.omp`) still matches. `not-found` for a missing/unreadable/non-regular file there.
 */
export function checkSessionSwitchTarget(
  sessionFile: string,
  liveSessionFile: string | undefined,
  cwd: string,
): "ok" | "not-found" | "cwd-mismatch" {
  if (!liveSessionFile) return "cwd-mismatch";
  let recordedCwd: string | undefined;
  try {
    const real = realpathSync(sessionFile);
    if (dirname(real) !== dirname(realpathSync(liveSessionFile))) return "cwd-mismatch";
    recordedCwd = readSessionHeaderCwd(real);
  } catch {
    return "not-found";
  }
  return recordedCwd !== undefined && realpathOr(recordedCwd) === realpathOr(cwd) ? "ok" : "cwd-mismatch";
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function agentRunState(status: string): OmpRunState {
  if (status === "running") return "running";
  if (status === "idle" || status === "parked" || status === "aborted") return "idle";
  return "unknown";
}

type HostStatus = Pick<OmpHostSummary, "thinkingLevel" | "context" | "costUsd">;
type HostGit = NonNullable<OmpHostSummary["git"]>;
type HostActivity = NonNullable<OmpHostSummary["activity"]>;

function agentKind(kind: string): OmpAgentSnapshot["kind"] {
  return kind === "main" || kind === "sub" || kind === "advisor" ? kind : undefined;
}

function agentStatus(status: string): OmpAgentSnapshot["status"] {
  return status === "running" || status === "idle" || status === "parked" || status === "aborted" ? status : undefined;
}

function isThinkingLevel(value: unknown): value is NonNullable<HostStatus["thinkingLevel"]> {
  return typeof value === "string" && THINKING_LEVELS.has(value);
}

function isNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Reads an optional OMP status value; a throwing getter only omits its field, so it is not logged every tick. */
function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * Service-tier family of a model: OMP's `serviceTierFamily` (packages/ai/src/types.ts:194-207), which the extension
 * API does not export. Undefined when the model has no serving-priority control (`/fast` says so too).
 */
export function serviceTierFamily(model: OmpModel | undefined): OmpServiceTierFamily | undefined {
  if (!model) return undefined;
  const { provider, api } = model;
  const identity = model.identity?.class;
  if (provider === "openrouter") {
    return identity === "anthropic" ? "anthropic" : identity === "gemini" ? "google" : identity === "openai" ? "openai" : undefined;
  }
  if (provider === "openai" || provider === "openai-codex") return "openai";
  if (api === "anthropic-messages") return "anthropic";
  if (provider === "google" || provider === "google-vertex") return "google";
  const openAiApi = api === "openai-completions" || api === "openai-responses" || api === "openai-codex-responses";
  // Fireworks owns its own priority control; GitHub Copilot rejects OpenAI's service-tier field.
  if (openAiApi && identity === "openai" && provider !== "fireworks" && provider !== "github-copilot") return "openai";
  return undefined;
}

/** A model as OMP's `/model` and `ctx.models.resolve` spell it: `provider/id`. */
function modelSpec(model: OmpModel): string {
  return model.provider ? `${model.provider}/${model.id}` : model.id;
}

/** OMP's error text for an `ipc.result` detail. */
function errorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 500) || "failed";
}

/** An `ipc.result` without its operation id. */
interface Reply {
  outcome: "admitted" | "rejected" | "unknown";
  code?: string;
  detail?: string;
}

/**
 * A non-empty string field of a subagent progress record on one line (line breaks become spaces, as OMP's agent hub
 * draws it), cut to {@link ROSTER_TEXT_MAX}.
 */
function clip(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\r\n]+/g, " ").trim();
  return text ? text.slice(0, ROSTER_TEXT_MAX) : undefined;
}

/**
 * Branch and dirtiness from `git status --porcelain=v1 --branch`: the `## <branch>...<upstream> [ahead n]` header
 * (`## No commits yet on <branch>` before the first commit), then one line per change. Undefined on a detached HEAD.
 */
export function parseGitStatus(output: string): HostGit | undefined {
  const lines = output.split("\n").filter(Boolean);
  const header = lines[0];
  if (!header?.startsWith("## ")) return undefined;
  const head = header.slice(3);
  const unborn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(head);
  const branch = (unborn?.[1] ?? head).split("...", 1)[0]!.split(" ", 1)[0]!;
  if (!branch || branch === "HEAD") return undefined;
  return { branch, dirty: lines.length > 1 };
}

/**
 * One live OMP host exposed over `$OMP_MOBILE_HOME/hosts/<hostGeneration>.sock`. Created at `session_start`
 * and torn down in `session_shutdown`; survives logical session switches (same AgentSession).
 *
 * A raw data pump (contracts ipc-raw.ts): it forwards OMP's own session messages, AgentSession events, bus
 * frames and hook events as JSON-safe clones and keeps just enough state (running tools, latest bus frames,
 * open approvals, roster, queue) to answer `ipc.raw.snapshot`. The companion projects all of it.
 */
export class BridgeHost {
  readonly #now: () => number;
  readonly hostGeneration: string;
  readonly hostId = hostname();
  readonly pid = process.pid;
  readonly startedAt = new Date().toISOString();
  readonly hostsDir: string;
  readonly socketPath: string;
  readonly registrationPath: string;

  #session: OmpAgentSession;
  readonly #options: BridgeHostOptions;
  readonly #connections = new Map<Socket<undefined>, Connection>();
  #listener: UnixSocketListener<undefined> | undefined;
  /** Last raw event number; one contiguous sequence for the whole host. */
  #seq = 0;
  #runState: OmpRunState;
  #logicalSessionId: string;
  #offSession: Unsubscribe | undefined;
  #offRunState: Unsubscribe | undefined;
  #offRegistry: Unsubscribe | undefined;
  readonly #children = new Map<string, { session: OmpAgentSession; off: Unsubscribe; runState: OmpRunState }>();
  #ticker: Timer | undefined;
  #rosterKey = "";
  #hostKey = "";
  /** `message_update` per message index and `tool_execution_update` per tool call, latest wins. */
  readonly #coalescer = new Coalescer<SessionEventItem>(RAW_COALESCE_PER_SECOND, (item) =>
    this.#guard("coalesced event", () => this.#publish(() => sessionBody(item))),
  );
  /** Latest `tool_execution_start`/`update` of each tool call still reporting. */
  readonly #tools = new Map<string, OmpSessionEvent>();
  /**
   * Tool calls between `tool_execution_start` and `tool_execution_end` (or their toolResult). Separate from
   * {@link #tools}, which keeps a background `task` reporting after it ended.
   */
  readonly #active = new Map<string, { tool: string; kind: BlockedKind | null; startedAt: string }>();
  /** Latest subagent bus frame per (parent tool call, child, channel), least recently updated first. */
  readonly #bus = new Map<string, { channel: string; data: unknown }>();
  /** Open `tool_approval_requested` events by tool call. */
  readonly #approvals = new Map<string, Record<string, unknown>>();
  /** Positions whose `message_end` was forwarded since the last reconcile (reset whenever positions are invalidated). */
  readonly #finalized = new Set<number>();
  /** `session.messages.length` at the last reconcile: positions below it were reported. */
  #knownLength: number;
  /** Last queue sent as a `queue` body (and reported in summaries/snapshots). */
  #queued: QueuedPrompt[];
  /** Native object identity survives queue reordering and identical-text arrivals. */
  readonly #queueIds = new WeakMap<OmpMessage, { id: string; companions: readonly OmpMessage[] }>();
  readonly #queueItems = new Map<string, { message: OmpMessage; prompt: QueuedPrompt; companions: readonly OmpMessage[] }>();
  #queueKey: string;
  #queueTimer: Timer | undefined;
  /** Re-sends `ipc.host` every {@link HEARTBEAT_MS} while running. */
  #heartbeat: Timer | undefined;
  /** A session change is applying; positions and messages are not settled until the transition ends. */
  #sessionChangePending = false;
  #stopped = false;
  /** Thinking level, context usage and cost, re-read on ticks and status events so `summary()` stays cheap. */
  #status: HostStatus = {};
  /** OMP's working-loader text; undefined while idle. */
  #activity: HostActivity | undefined;
  #turnStartedAt: string | undefined;
  /** Last tool intent of the current run, restored when a compaction ends. */
  #lastIntent: string | undefined;
  /** The loader was started by the run's opening, ahead of that run's first `agent_start`. */
  #loaderFromOpen = false;
  /** `session_compact` events seen so far: a compaction committed during `ipc.command compact` is its receipt. */
  #compactions = 0;
  /** Last `git status` result for {@link #gitCwd}, when it ran, whether one is in flight, and whether that cwd is no repository. */
  #git: HostGit | undefined;
  #gitCwd: string | undefined;
  #gitAt = -Infinity;
  #gitRunning = false;
  #gitNonRepo = false;
  readonly #sharedGit: SharedGitStatus;
  /** Latest `task:subagent:progress` record per subagent id, least recently updated first (cleared with {@link #bus}). */
  readonly #progress = new Map<string, Record<string, unknown>>();
  /** `description` of each subagent's latest `task:subagent:lifecycle` frame that had one (cleared with {@link #bus}). */
  readonly #descriptions = new Map<string, string>();
  /** `omp.answer-ui` / `omp.command` as the latest self-check implies ({@link setSelfCheck}, from `session_start`). */
  #lanes: LaneSupport;
  /** Last command set sent as a `commands` body (and reported in snapshots; summaries carry all but `models`). */
  #commandSet: CommandSet = { commands: [], models: [], thinkingLevels: [] };
  #commandKey = "";
  /** `ipc.answer` receipts waiting for their ask call's `tool_execution_end`, by tool call id. */
  readonly #toolEndWaiters = new Map<string, Set<() => void>>();
  readonly #onProcessExit = () => this.#removeFiles();

  constructor(options: BridgeHostOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#sharedGit = new SharedGitStatus(options.home, GIT_POLL_MS, options.logger);
    this.#lanes = laneSupport(options.selfCheck);
    this.#session = options.session;
    this.hostGeneration = `${process.pid}-${randomHex(4)}`;
    this.hostsDir = join(options.home, "hosts");
    this.socketPath = join(this.hostsDir, `${this.hostGeneration}.sock`);
    this.registrationPath = join(this.hostsDir, `${this.hostGeneration}.json`);
    this.#logicalSessionId = options.session.sessionManager.getSessionId();
    const running = runActive(options.session);
    this.#runState = running ? "running" : "idle";
    // Attached mid-run: the turn's start time is unknown.
    if (running) this.#activity = { verb: "Working…" };
    this.#knownLength = options.session.messages.length;
    this.#queued = this.#readQueue();
    this.#queueKey = JSON.stringify(this.#queued);
  }

  /** Binds the socket and publishes the registration. Throws if the socket cannot be created. */
  start(): void {
    if (Buffer.byteLength(this.socketPath) > 103) {
      throw new Error(`socket path exceeds sun_path limit (103 bytes): ${this.socketPath}`);
    }
    mkdirSync(this.hostsDir, { recursive: true, mode: 0o700 });
    chmodSync(this.hostsDir, 0o700);
    void removeStaleHostFilesAsync(this.hostsDir).catch(() => {});

    // umask narrows the window where the socket exists with default permissions; chmod makes it exact.
    const previousUmask = process.umask(0o177);
    try {
      this.#listener = Bun.listen<undefined>({
        unix: this.socketPath,
        socket: {
          open: (socket) =>
            this.#guard("socket open", () => {
              this.#connections.set(socket, { socket, inbound: new LineDecoder(), outbound: null, subscribed: false });
            }),
          data: (socket, chunk) => this.#guard("socket data", () => this.#onData(socket, chunk)),
          drain: (socket) => this.#guard("socket drain", () => this.#flush(socket)),
          close: (socket) => this.#guard("socket close", () => this.#onClose(socket)),
          error: (socket) => this.#guard("socket error", () => this.#onClose(socket)),
        },
      });
    } finally {
      process.umask(previousUmask);
    }
    chmodSync(this.socketPath, 0o600);

    this.#subscribeSession();
    this.#offRegistry = this.#options.registry.onChange(() => this.#guard("registry change", () => this.#refreshRoster()));
    this.#ticker = setInterval(() => this.#guard("periodic refresh", () => this.#tick()), ROSTER_POLL_MS);
    this.#ticker.unref?.();
    this.#syncHeartbeat();
    this.#rosterKey = JSON.stringify(this.#roster());
    this.#commandSet = this.#readCommandSet();
    this.#commandKey = JSON.stringify(this.#commandSet);
    this.#refreshStatus();
    this.#hostKey = JSON.stringify(this.summary());
    process.on("exit", this.#onProcessExit);

    const registration: HostRegistration = {
      hostId: this.hostId,
      hostGeneration: this.hostGeneration,
      pid: this.pid,
      socketPath: this.socketPath,
      ompVersion: this.#options.ompVersion,
      cwd: this.#cwd(),
      startedAt: this.startedAt,
    };
    const temp = `${this.registrationPath}.tmp-${randomHex(4)}`;
    try {
      writeFileSync(temp, `${JSON.stringify(registration)}\n`, { mode: 0o600 });
      renameSync(temp, this.registrationPath);
    } catch (error) {
      this.#guard("registration temp cleanup", () => unlinkSync(temp));
      throw error;
    }
  }

  /**
   * Closes the socket and removes both files. Synchronous, well inside the 2s `session_shutdown` budget.
   * Every step runs even if an earlier one throws, so a failing unsubscribe cannot leave the socket behind.
   */
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    process.off("exit", this.#onProcessExit);
    clearInterval(this.#ticker);
    clearInterval(this.#queueTimer);
    clearInterval(this.#heartbeat);
    this.#coalescer.clear();
    this.#guard("stop: session unsubscribe", () => this.#offSession?.());
    this.#guard("stop: run state unsubscribe", () => this.#offRunState?.());
    this.#guard("stop: registry unsubscribe", () => this.#offRegistry?.());
    for (const child of this.#children.values()) this.#guard("stop: child unsubscribe", () => child.off());
    this.#children.clear();
    for (const connection of this.#connections.values()) this.#guard("stop: socket end", () => connection.socket.end());
    this.#connections.clear();
    this.#guard("stop: listener", () => this.#listener?.stop(true));
    this.#guard("stop: ask withdraw", () => this.#options.ask?.withdrawAll());
    this.#removeFiles();
  }

  /** Runs `fn`, logging instead of propagating: nothing the bridge does may throw into OMP's event loop. */
  #guard(label: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.#warn(`omp-mobile-bridge: ${label} failed`, error);
    }
  }

  /** Settles a detached async operation: a rejection is logged, never left unhandled. */
  #detach(label: string, operation: Promise<void>): void {
    operation.catch((error: unknown) => this.#warn(`omp-mobile-bridge: ${label} failed`, error));
  }

  #warn(message: string, error: unknown): void {
    try {
      this.#options.logger.warn(message, error);
    } catch {
      // The logger itself failed; there is nowhere left to report.
    }
  }

  get runState(): OmpRunState {
    return this.#runState;
  }

  summary(): OmpHostSummary {
    const session = this.#session;
    const model = session.model ? modelSpec(session.model) : undefined;
    const sessionName = session.sessionName;
    return {
      ns: "omp.host",
      hostId: this.hostId,
      hostGeneration: this.hostGeneration,
      pid: this.pid,
      ompVersion: this.#options.ompVersion,
      cwd: this.#cwd(),
      startedAt: this.startedAt,
      attached: [...this.#connections.values()].some((c) => c.subscribed),
      logicalSessionId: this.#logicalSessionId,
      ...(sessionName ? { sessionName } : {}),
      ...(model ? { model } : {}),
      runState: this.#runState,
      ...(this.#turnStartedAt ? { turnStartedAt: this.#turnStartedAt } : {}),
      agentsRunning: this.#agentsRunning(),
      ...this.#status,
      ...(this.#git ? { git: this.#git } : {}),
      ...(this.#activity ? { activity: this.#activity } : {}),
      capabilities: capabilities(this.hostGeneration, {
        sessionControl: typeof session.extensionRunner?.createCommandContext === "function",
        answerRoute: this.#lanes.answer,
        commandRoute: this.#commandRoute(),
      }),
      tmux: this.#options.tmux,
      sessionFile: session.sessionFile ?? null,
      blocked_since: this.#blockedSince(),
      queued: this.#queued,
      queueClearSupported: this.#queueClearSupported(),
      // The model catalog rides the raw snapshot and `commands` bodies only: the companion serves it on demand.
      commands: this.#commandSet.commands,
      thinkingLevels: this.#commandSet.thinkingLevels,
    };
  }

  /**
   * The activation self-check of the current session (at every `session_start`: surfaces, `ask` ownership). A changed
   * verdict re-sends the summary, so the companion re-derives which pending questions are answerable.
   */
  setSelfCheck(check: SelfCheck): void {
    const lanes = laneSupport(check);
    if (lanes.answer === this.#lanes.answer && lanes.command === this.#lanes.command) return;
    this.#lanes = lanes;
    this.#refreshHost();
  }

  #commandRoute(): true | string {
    if (this.#lanes.command !== true) return this.#lanes.command;
    if (!this.#options.api) return "no extension API on this bridge";
    return true;
  }

  /** `session_start` fired again (e.g. extension reload) with a possibly different AgentSession. */
  rebind(session: OmpAgentSession): void {
    if (session === this.#session) {
      this.onSessionChanged();
      return;
    }
    this.#offSession?.();
    this.#offRunState?.();
    this.#offRunState = undefined;
    // The previous session's run is no longer observed; the new one's is read as at a first bind.
    this.#closeRun();
    this.#session = session;
    this.#subscribeSession();
    if (runActive(session)) {
      this.#activity = { verb: "Working…" };
      this.#setRunState("running");
    }
    this.onSessionChanged();
  }

  /**
   * `session_switch` / `session_branch` / `session_tree`: logical session or history may have changed.
   * OMP fires these mid-transition (switchSession replaces the messages only after the hook returns), so
   * once the transition settles a changed message array is reported as a further `transcript-rewritten` reset.
   */
  onSessionChanged(): void {
    const next = this.#session.sessionManager.getSessionId();
    const previous = this.#logicalSessionId;
    if (next !== previous) {
      this.#logicalSessionId = next;
      this.#turnStartedAt = undefined;
      this.#approvals.clear();
      this.#guard("ask withdraw", () => this.#options.ask?.withdrawAll());
      this.#reset("session-switched", previous);
    } else {
      this.#reset("transcript-rewritten");
    }
    this.#refreshQueue();
    this.#refreshStatus();
    this.#refreshCommands();
    this.#refreshHost();

    const settle = this.#session.waitForSessionTransition?.();
    if (!settle) return;
    const session = this.#session;
    const messages = session.messages;
    this.#sessionChangePending = true;
    const settled = () => {
      this.#sessionChangePending = false;
      if (this.#stopped || session !== this.#session) return;
      if (session.messages !== messages || session.messages.length !== this.#knownLength) this.#reset("transcript-rewritten");
      this.#refreshQueue();
      this.#refreshStatus();
      this.#refreshHost();
    };
    settle.then(
      () => this.#guard("session transition settle", settled),
      (error: unknown) => {
        this.#warn("omp-mobile-bridge: session transition wait failed", error);
        this.#guard("session transition settle", settled);
      },
    );
  }

  /** `session_compact`: message positions changed; clients must resnapshot. */
  onCompacted(): void {
    this.#compactions += 1;
    this.#reset("compacted");
  }

  /** Extension hook events forwarded raw (`tool_approval_requested` / `tool_approval_resolved`). */
  onHook(name: string, event: unknown): void {
    if (isRecord(event) && typeof event.toolCallId === "string") {
      if (name === "tool_approval_requested") this.#approvals.set(event.toolCallId, event);
      else if (name === "tool_approval_resolved") this.#approvals.delete(event.toolCallId);
    }
    this.#emitRaw(() => ({ kind: "hook", name, event: rawClone(event) }));
  }

  /**
   * OMP bus frames `task:subagent:progress` / `task:subagent:lifecycle`: subagent progress keeps flowing there
   * after a background `task` call returned, when no `tool_execution_update` reaches session subscribers anymore.
   */
  onBusFrame(channel: string, data: unknown): void {
    let parent = "";
    let child = "";
    if (isRecord(data)) {
      if (typeof data.parentToolCallId === "string") parent = data.parentToolCallId;
      if (isRecord(data.progress) && typeof data.progress.id === "string") child = data.progress.id;
      else if (typeof data.id === "string") child = data.id;
    }
    const key = JSON.stringify([parent, child, channel]);
    this.#bus.delete(key);
    this.#bus.set(key, { channel, data });
    if (this.#bus.size > BUS_FRAMES_MAX) {
      const oldest = this.#bus.keys().next();
      if (!oldest.done) this.#bus.delete(oldest.value);
    }
    if (channel === "task:subagent:progress" && child && isRecord(data) && isRecord(data.progress) && data.progress.id === child) {
      this.#progress.delete(child);
      this.#progress.set(child, data.progress);
      if (this.#progress.size > BUS_FRAMES_MAX) {
        const oldest = this.#progress.keys().next();
        if (!oldest.done) this.#progress.delete(oldest.value);
      }
    }
    if (channel === "task:subagent:lifecycle" && child && isRecord(data) && typeof data.description === "string" && data.description.trim()) {
      this.#descriptions.delete(child);
      this.#descriptions.set(child, data.description);
      if (this.#descriptions.size > BUS_FRAMES_MAX) {
        const oldest = this.#descriptions.keys().next();
        if (!oldest.done) this.#descriptions.delete(oldest.value);
      }
    }
    this.#emitRaw(() => ({ kind: "bus", channel, data: rawClone(data) }));
  }

  // ── Session observation ────────────────────────────────────────────────────

  #subscribeSession(): void {
    const session = this.#session;
    this.#offSession = session.subscribe((event) => this.#guard(`session event ${String(event?.type)}`, () => this.#onSessionEvent(event)));
    this.#offRunState = session.subscribeRunState?.((state) =>
      this.#guard(`run state ${state}`, () => {
        if (state === "running") this.#openRun();
        else this.#closeRun();
      }),
    );
  }

  /**
   * A run opened. OMP keeps one run open across pauses on background work, retries and continuations, and reports it
   * before the loop's first `agent_start`, so the loader starts here.
   */
  #openRun(): void {
    this.#turnStartedAt ??= new Date(this.#now()).toISOString();
    if (!this.#activity) {
      this.#activity = { verb: "Working…", startedAt: new Date().toISOString() };
      this.#loaderFromOpen = true;
    }
    this.#setRunState("running");
  }

  /**
   * A run closed: it ended, or `/clear` or `/new` abandoned it (OMP sends no `agent_end` for those). The one place
   * per-run state is dropped.
   */
  #closeRun(): void {
    this.#turnStartedAt = undefined;
    this.#lastIntent = undefined;
    this.#activity = undefined;
    this.#loaderFromOpen = false;
    this.#active.clear();
    this.#setRunState("idle");
    this.#refreshHost();
  }

  #onSessionEvent(event: OmpSessionEvent): void {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    switch (event.type) {
      case "tool_execution_start": {
        if (toolCallId === undefined) break;
        this.#tools.set(toolCallId, event);
        const tool = typeof event.toolName === "string" ? event.toolName : "";
        this.#active.set(toolCallId, { tool, kind: blockedKind(tool, event.args), startedAt: new Date(this.#now()).toISOString() });
        break;
      }
      case "tool_execution_update":
        if (toolCallId !== undefined) this.#tools.set(toolCallId, event);
        break;
      case "tool_execution_end":
        if (toolCallId !== undefined) {
          this.#tools.delete(toolCallId);
          this.#active.delete(toolCallId);
        }
        break;
      case "message_end":
        if (typeof event.message === "object" && event.message?.role === "toolResult" && typeof event.message.toolCallId === "string") {
          this.#tools.delete(event.message.toolCallId);
          this.#active.delete(event.message.toolCallId);
        }
        break;
      case "agent_end":
        this.#active.clear();
        break;
    }
    this.#forward(event, toolCallId);
    // After the forward: the companion sees the call end before the answer's receipt.
    if (event.type === "tool_execution_end" && toolCallId !== undefined) {
      for (const wake of this.#toolEndWaiters.get(toolCallId) ?? []) wake();
    }
    // A model change moves the accepted thinking levels; a finished run may have loaded new commands (MCP prompts).
    if (event.type === "model_changed" || event.type === "agent_end") this.#refreshCommands();
    const activityChanged = this.#trackActivity(event);
    const statusEvent = STATUS_EVENTS.has(event.type);
    if (statusEvent) this.#refreshStatus();
    // An OMP without the run-state listener: the agent loop's own events bracket the run.
    if (!this.#offRunState) {
      if (event.type === "agent_start") this.#openRun();
      else if (event.type === "agent_end") {
        if (event.isTerminal === false) this.#setRunState("idle");
        else this.#closeRun();
      }
    }
    if (activityChanged || statusEvent || event.type === "tool_execution_start" || event.type === "tool_execution_end") this.#refreshHost();
    this.#refreshQueue();
  }

  /**
   * The one tool call a running turn is waiting on, when it is a barrier. Concurrent calls (an edit beside a `wait`)
   * mean the turn is working, not blocked, so there is none.
   */
  #blockedSince(): BlockedSince | null {
    if (this.#runState !== "running" || this.#active.size !== 1) return null;
    const [toolCallId, call] = this.#active.entries().next().value!;
    if (call.kind === null) return null;
    return { toolCallId, tool: call.tool, kind: call.kind, startedAt: call.startedAt };
  }

  /** Mirrors OMP's working-loader text (event-controller.ts:615-626); true when it changed. */
  #trackActivity(event: OmpSessionEvent): boolean {
    const previous = this.#activity;
    switch (event.type) {
      case "agent_start":
        this.#lastIntent = undefined;
        if (!this.#loaderFromOpen) this.#activity = { verb: "Working…", startedAt: new Date().toISOString() };
        this.#loaderFromOpen = false;
        break;
      case "tool_execution_start": {
        if (typeof event.intent !== "string") return false;
        const intent = event.intent.trim().replace(/\s*\.+$/, "").trim();
        if (!intent) return false;
        this.#lastIntent = intent;
        this.#setVerb(intent);
        break;
      }
      case "auto_retry_start":
        if (typeof event.attempt !== "number" || typeof event.maxAttempts !== "number") return false;
        this.#setVerb(`Retrying (${event.attempt}/${event.maxAttempts})`);
        break;
      case "auto_compaction_start":
        this.#setVerb("Compacting…");
        break;
      case "auto_compaction_end":
        this.#setVerb(this.#lastIntent ?? "Working…");
        break;
      case "agent_end":
        this.#lastIntent = undefined;
        this.#activity = undefined;
        break;
      default:
        return false;
    }
    return JSON.stringify(this.#activity) !== JSON.stringify(previous);
  }

  /** New loader text, keeping the start of the current turn. */
  #setVerb(verb: string): void {
    const startedAt = this.#activity?.startedAt;
    this.#activity = { verb, ...(startedAt ? { startedAt } : {}) };
  }

  /** Re-reads thinking level, context usage and cost (each omitted when OMP lacks or throws on it), and polls git. */
  #refreshStatus(): void {
    const session = this.#session;
    const status: HostStatus = {};
    const thinkingLevel = attempt(() => session.configuredThinkingLevel?.() === "auto" ? "auto" : session.thinkingLevel);
    if (isThinkingLevel(thinkingLevel)) status.thinkingLevel = thinkingLevel;
    const context = attempt((): HostStatus["context"] => {
      const usage = session.getContextUsage?.();
      if (!usage) return undefined;
      const { tokens, contextWindow, percent } = usage;
      if (!isNonNegative(tokens)) return undefined;
      return {
        tokens,
        ...(isNonNegative(contextWindow) && contextWindow > 0 ? { window: contextWindow } : {}),
        // OMP reports more than 100% once the context overflows.
        ...(typeof percent === "number" && Number.isFinite(percent) ? { percent: Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10 } : {}),
      };
    });
    if (context) status.context = context;
    const cost = attempt(() => session.getSessionStats?.().cost);
    if (isNonNegative(cost)) status.costUsd = cost;
    this.#status = status;
    this.#refreshGit();
  }

  /**
   * Reads the checkout's shared `git status` at most every {@link GIT_POLL_MS}, off OMP's event loop. A cwd where git fails
   * (no repository, no git binary) is not asked again until the cwd changes.
   */
  #refreshGit(): void {
    const cwd = this.#cwd();
    if (cwd !== this.#gitCwd) {
      this.#gitCwd = cwd;
      this.#git = undefined;
      this.#gitNonRepo = false;
      this.#gitAt = -Infinity;
    }
    if (this.#stopped || this.#gitNonRepo || this.#gitRunning || Date.now() - this.#gitAt < GIT_POLL_MS) return;
    this.#gitRunning = true;
    this.#gitAt = Date.now();
    this.#detach(
      "git status",
      this.#readGit(cwd).finally(() => {
        this.#gitRunning = false;
      }),
    );
  }

  async #readGit(cwd: string): Promise<void> {
    const { ok, output } = await this.#sharedGit.read(cwd);
    if (this.#stopped || cwd !== this.#gitCwd) return;
    if (!ok) this.#gitNonRepo = true;
    const git = ok ? parseGitStatus(output) : undefined;
    if (JSON.stringify(git) === JSON.stringify(this.#git)) return;
    this.#git = git;
    this.#refreshHost();
  }

  /** Sends an allowlisted AgentSession event: updates through the coalescer, everything else at once. */
  #forward(event: OmpSessionEvent, toolCallId: string | undefined): void {
    if (!FORWARDED_SESSION_EVENTS.has(event.type)) return;
    const messages = this.#session.messages;
    if (event.type === "message_update") {
      const index = messages.length;
      this.#coalescer.push(`m${index}`, { event, index });
      return;
    }
    if (event.type === "tool_execution_update" && toolCallId !== undefined) {
      this.#coalescer.push(`t${toolCallId}`, { event });
      return;
    }
    let index: number | undefined;
    if (event.type === "message_end" && typeof event.message === "object" && event.message) {
      index = messages.lastIndexOf(event.message);
      if (index < 0) index = messages.length;
      this.#finalized.add(index);
    }
    this.#emitRaw(() => sessionBody({ event, index }));
  }

  /** Pending native objects, including agent-authored input; hidden custom companions stay hidden. */
  #readQueue(): QueuedPrompt[] {
    const agent = this.#session.agent;
    const queued: QueuedPrompt[] = [];
    this.#queueItems.clear();
    for (const [kind, items] of [
      ["steer", agent?.peekSteeringQueue?.() ?? []],
      ["followUp", agent?.peekFollowUpQueue?.() ?? []],
    ] as const) {
      let companions: OmpMessage[] = [];
      for (const message of items) {
        if (message.role === "custom" && message.display === false) {
          if (isHiddenUserCompanion(message)) companions.push(message);
          else companions = [];
          continue;
        }
        let identity = this.#queueIds.get(message);
        if (!identity) {
          // Freeze the group with its ID: later snapshots must not attach newly arrived hidden context.
          identity = { id: `q-${randomHex(16)}`, companions };
          this.#queueIds.set(message, identity);
        }
        companions = [];
        const { id } = identity;
        const chip = message.role === "custom" && isRecord(message.details) ? message.details.__queueChipText : undefined;
        const text = typeof chip === "string" ? chip : textParts(message)[0] ||
          (Array.isArray(message.content) && message.content.some((part) => isRecord(part) && part.type === "image") ? "[Image]" : "");
        const timestamp = typeof message.timestamp === "number" ? new Date(message.timestamp) : undefined;
        const queuedAt = timestamp && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : undefined;
        const prompt: QueuedPrompt = { id, kind, text, ...(queuedAt ? { queuedAt } : {}) };
        queued.push(prompt);
        this.#queueItems.set(id, { message, prompt, companions: identity.companions });
      }
    }
    return queued;
  }

  #queueClearSupported(): boolean {
    const agent = this.#session.agent;
    return typeof agent?.replaceQueue === "function" && typeof agent.peekFollowUpQueue === "function";
  }

  /** Emits a `queue` body (and a host summary) when the queue differs from the last one sent. */
  #refreshQueue(): void {
    const queued = this.#readQueue();
    const key = JSON.stringify(queued);
    if (key === this.#queueKey) return;
    this.#queueKey = key;
    this.#queued = queued;
    this.#emitRaw(() => ({ kind: "queue", queued }));
    this.#refreshHost();
  }

  /**
   * Slash commands `session.prompt` runs, in its order (agent-session.ts:6856-6878): extension commands, then custom
   * TypeScript and MCP prompt commands (`pi.getCommands()`, builtins excluded), then file commands. Skill commands
   * (`/skill:x`) are left out: the TUI's input controller expands them, `session.prompt` does not. First name wins.
   */
  #readCommands(): OmpHostCommand[] {
    const session = this.#session;
    const commands: OmpHostCommand[] = [];
    const seen = new Set<string>();
    const add = (entry: unknown, source: OmpHostCommand["source"] | undefined) => {
      if (!source || !isRecord(entry) || typeof entry.name !== "string" || !entry.name || seen.has(entry.name)) return;
      seen.add(entry.name);
      const description = typeof entry.description === "string" && entry.description.trim() ? entry.description : undefined;
      commands.push({ name: entry.name, ...(description ? { description } : {}), source });
    };
    const mcp = new Set<string>();
    const mcpCommands = attempt(() => session.mcpPromptCommands);
    if (Array.isArray(mcpCommands)) {
      for (const entry of mcpCommands) if (isRecord(entry?.command) && typeof entry.command.name === "string") mcp.add(entry.command.name);
    }
    const infos = attempt(() => this.#options.api?.getCommands?.());
    if (Array.isArray(infos)) {
      for (const info of infos) {
        if (!isRecord(info)) continue;
        if (info.source === "extension") add(info, "extension");
        else if (info.source === "prompt") add(info, typeof info.name === "string" && mcp.has(info.name) ? "mcp" : "custom");
      }
    }
    const files = attempt(() => session.slashCommands);
    if (Array.isArray(files)) for (const file of files) add(file, "file");
    return commands;
  }

  /** `ctx.models.list()` on a fresh command context: the authenticated models, as `provider/id` specs. */
  #readModels(): OmpHostModel[] {
    const list = attempt(() => this.#session.extensionRunner?.createCommandContext().models?.list());
    if (!Array.isArray(list)) return [];
    const models: OmpHostModel[] = [];
    const seen = new Set<string>();
    for (const model of list) {
      if (!isRecord(model) || typeof model.id !== "string" || !model.id) continue;
      const provider = typeof model.provider === "string" && model.provider ? model.provider : undefined;
      const id = modelSpec({ id: model.id, provider });
      if (seen.has(id)) continue;
      seen.add(id);
      const label = typeof model.name === "string" && model.name.trim() ? model.name : undefined;
      models.push({ id, ...(label ? { label } : {}), ...(provider ? { provider } : {}) });
    }
    return models;
  }

  /**
   * `off` plus the efforts the current model supports (what RPC's `get_available_thinking_levels` reports), in the
   * contract's order; OMP's `max` has no contract level. Every contract level when this OMP does not say.
   */
  #readThinkingLevels(): OmpThinkingLevel[] {
    const available = attempt(() => this.#session.getAvailableThinkingLevels?.());
    if (!Array.isArray(available)) return [...OmpThinkingLevel.options];
    return OmpThinkingLevel.options.filter((level) => level === "off" || available.includes(level));
  }

  #readCommandSet(): CommandSet {
    return { commands: this.#readCommands(), models: this.#readModels(), thinkingLevels: this.#readThinkingLevels() };
  }

  /** Emits a `commands` body (and a host summary) when commands, models or thinking levels changed. */
  #refreshCommands(): void {
    const set = this.#readCommandSet();
    const key = JSON.stringify(set);
    if (key === this.#commandKey) return;
    this.#commandKey = key;
    this.#commandSet = set;
    this.#emitRaw(() => ({ kind: "commands", ...set }));
    this.#refreshHost();
  }

  #setRunState(runState: OmpRunState): void {
    if (runState === this.#runState) return;
    this.#runState = runState;
    clearInterval(this.#queueTimer);
    this.#queueTimer = undefined;
    if (runState === "running") {
      this.#queueTimer = setInterval(() => this.#guard("queue refresh", () => this.#refreshQueue()), QUEUE_POLL_MS);
      this.#queueTimer.unref?.();
    }
    this.#syncHeartbeat();
    this.#refreshHost();
  }

  /** Beats while the run is live, stops otherwise; the companion watches beats only while the summary says running. */
  #syncHeartbeat(): void {
    const beating = this.#runState === "running" && !this.#stopped;
    if (beating === (this.#heartbeat !== undefined)) return;
    clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    if (!beating) return;
    this.#heartbeat = setInterval(() => this.#guard("heartbeat", () => this.#beat()), HEARTBEAT_MS);
    this.#heartbeat.unref?.();
  }

  /**
   * Positions are no longer valid: forget per-position and per-tool state and tell clients to resnapshot.
   * `logicalSessionId` must already be the session after the change.
   */
  #reset(reason: "session-switched" | "transcript-rewritten" | "compacted", previousLogicalSessionId?: string): void {
    this.#tools.clear();
    this.#active.clear();
    this.#bus.clear();
    this.#progress.clear();
    this.#descriptions.clear();
    this.#finalized.clear();
    this.#knownLength = this.#session.messages.length;
    const logicalSessionId = this.#logicalSessionId;
    this.#emitRaw(() => ({ kind: "reset", reason, logicalSessionId, ...(previousLogicalSessionId ? { previousLogicalSessionId } : {}) }));
  }

  /**
   * Messages OMP appends without a `message_end` (e.g. `!cmd` shell runs recorded directly) are sent here as
   * `messages` bodies; a shrinking history means positions moved and clients must resnapshot.
   */
  #reconcileMessages(): void {
    const messages = this.#session.messages;
    if (messages.length < this.#knownLength) {
      this.#reset("transcript-rewritten");
      return;
    }
    let start = -1;
    for (let index = this.#knownLength; index <= messages.length; index++) {
      const unreported = index < messages.length && !this.#finalized.has(index);
      if (unreported && start < 0) start = index;
      if (unreported || start < 0) continue;
      const from = start;
      this.#emitRaw(() => ({ kind: "messages", start: from, messages: messages.slice(from, index).map(cloneMessage) }));
      start = -1;
    }
    this.#knownLength = messages.length;
    for (const index of this.#finalized) if (index < messages.length) this.#finalized.delete(index);
  }

  #tick(): void {
    if (!this.#session.isStreaming && !this.#sessionChangePending) this.#reconcileMessages();
    this.#refreshQueue();
    this.#refreshRoster();
    this.#refreshStatus();
    this.#refreshHost();
  }

  // ── Agents ─────────────────────────────────────────────────────────────────

  #roster(): OmpAgentSnapshot[] {
    const agents: OmpAgentSnapshot[] = [];
    const refs = this.#options.registry.list();
    for (const ref of refs) {
      const child = this.#children.get(ref.id);
      const parentAgentId = ref.parentId && ref.parentId !== ref.id ? ref.parentId : null;
      // A task subagent's id is its task name (e.g. `SleepCheck`); its displayName is the agent type.
      const label = ref.kind === "sub" ? ref.id : ref.displayName;
      const agentType = ref.history?.agent ?? (ref.kind === "sub" && ref.displayName !== ref.id ? ref.displayName : undefined);
      const isMain = ref.id === this.#options.agentId;
      const kind = agentKind(ref.kind);
      const status = isMain ? (this.#runState === "unknown" ? undefined : this.#runState) : agentStatus(ref.status);
      // Hub fields of a subagent come from its latest progress frame; tool and timing only while it runs. Its task
      // reads as OMP's agent hub shows it: the lifecycle description, else the progress task, else the ref's activity.
      const sub = kind === "sub" || kind === "advisor";
      const progress = sub ? this.#progress.get(ref.id) : undefined;
      const task = sub ? (clip(this.#descriptions.get(ref.id)) ?? clip(progress?.description) ?? clip(progress?.task) ?? clip(ref.activity)) : undefined;
      let current: Pick<OmpAgentSnapshot, "currentTool" | "currentToolArgs" | "elapsedMs"> = {};
      if (progress && status === "running") {
        const currentTool = typeof progress.currentTool === "string" ? progress.currentTool : undefined;
        const currentToolArgs = clip(progress.currentToolArgs ?? progress.lastIntent);
        const elapsedMs = progress.durationMs;
        const active = progress.status === "running" || progress.status === "pending";
        current = {
          ...(currentTool ? { currentTool } : {}),
          ...(currentToolArgs ? { currentToolArgs } : {}),
          ...(active && isNonNegative(elapsedMs) ? { elapsedMs } : {}),
        };
      }
      agents.push({
        ns: "omp.agent",
        agentId: ref.id,
        parentAgentId,
        logicalSessionId: this.#refSessionId(ref),
        role: ref.kind === "main" ? "root" : ref.kind === "sub" || ref.kind === "advisor" ? "child" : "unknown",
        ...(label ? { label } : {}),
        ...(agentType ? { agentType } : {}),
        ...(ref.history?.resolvedModel ? { model: ref.history.resolvedModel } : {}),
        runState: isMain ? this.#runState : (child?.runState ?? agentRunState(ref.status)),
        ...(kind ? { kind } : {}),
        ...(status ? { status } : {}),
        ...current,
        ...(task ? { task } : {}),
      });
    }
    // Finished children the registry has not loaded (see persistedChildIds): listed idle under the main agent.
    const listed = new Set(refs.map((ref) => ref.id));
    for (const id of persistedChildIds(this.#session.sessionFile)) {
      if (listed.has(id)) continue;
      agents.push({
        ns: "omp.agent",
        agentId: id,
        parentAgentId: this.#options.agentId,
        logicalSessionId: "unknown",
        role: "child",
        label: id,
        runState: "idle",
        kind: "sub",
      });
    }
    return agents;
  }

  /**
   * OMP's running-subagent count: registry agents of kind `sub` whose status is `running`, the set the TUI status
   * line's agents badge shows (interactive-mode.ts `syncRunningSubagentBadge` → running-subagent-badge.ts
   * `getRunningSubagentBadgeAgentIds`). A background subagent keeps OMP's working loader up after the main agent
   * settles (event-controller.ts `#finishWhenAsyncWorkDrains`), so this is reported beside the main `runState`.
   */
  #agentsRunning(): number {
    let running = 0;
    for (const ref of this.#options.registry.list()) if (ref.kind === "sub" && ref.status === "running") running += 1;
    return running;
  }

  #refSessionId(ref: OmpAgentRef): string {
    if (ref.id === this.#options.agentId) return this.#logicalSessionId;
    try {
      return ref.session?.sessionManager.getSessionId() || "unknown";
    } catch {
      return "unknown";
    }
  }

  /** Subscribes to every live child session visible in the registry, then emits the roster if it changed. */
  #refreshRoster(): void {
    const refs = this.#options.registry.list();
    const live = new Set<string>();
    for (const ref of refs) {
      if (ref.id === this.#options.agentId || !ref.session || ref.session.isDisposed) continue;
      live.add(ref.id);
      const existing = this.#children.get(ref.id);
      if (existing?.session === ref.session) continue;
      existing?.off();
      const id = ref.id;
      const off = ref.session.subscribe((event) =>
        this.#guard("child session event", () => {
          const child = this.#children.get(id);
          if (!child || (event.type !== "agent_start" && event.type !== "agent_end")) return;
          child.runState = event.type === "agent_start" ? "running" : "idle";
          this.#refreshRoster();
        }),
      );
      this.#children.set(id, { session: ref.session, off, runState: ref.session.isStreaming ? "running" : "idle" });
    }
    for (const [id, child] of this.#children) {
      if (live.has(id)) continue;
      this.#guard("child unsubscribe", () => child.off());
      this.#children.delete(id);
    }
    const agents = this.#roster();
    const key = JSON.stringify(agents);
    if (key === this.#rosterKey) return;
    this.#rosterKey = key;
    this.#emitRaw(() => ({ kind: "roster", agents }));
    // A subagent starting or stopping changes the summary's `agentsRunning`.
    this.#refreshHost();
  }

  // ── Wire ───────────────────────────────────────────────────────────────────

  /** Sends a raw event after every coalesced event still waiting, so no event overtakes an earlier update. */
  #emitRaw(build: () => RawEventBody): void {
    this.#coalescer.flush();
    this.#publish(build);
  }

  /** Numbers the event and sends it to subscribers; `build` (the clone) runs only when someone listens. */
  #publish(build: () => RawEventBody): void {
    this.#seq += 1;
    const subscribers = [...this.#connections.values()].filter((connection) => connection.subscribed);
    if (subscribers.length === 0) return;
    const frame: IpcRawEvent = { t: "ipc.raw.event", seq: this.#seq, body: build() };
    const bytes = Buffer.from(`${JSON.stringify(frame)}\n`);
    for (const connection of subscribers) this.#write(connection, bytes);
  }

  /**
   * `ipc.raw.snapshot.ok` after every earlier event: pending coalesced events, queue, roster and command changes are sent
   * first, so `seq` covers everything the snapshot reflects. The newest {@link SNAPSHOT_MESSAGES_MAX} messages,
   * halved (down to {@link SNAPSHOT_MESSAGES_MIN}) while the frame exceeds {@link SNAPSHOT_BYTES_MAX}.
   */
  #sendRawSnapshot(connection: Connection): void {
    this.#coalescer.flush();
    this.#refreshQueue();
    this.#refreshRoster();
    this.#refreshCommands();
    const session = this.#session;
    const messages = session.messages;
    const total = messages.length;
    let count = Math.min(SNAPSHOT_MESSAGES_MAX, total);
    const cloned = messages.slice(total - count).map(cloneMessage);
    const stream = session.state?.streamMessage ?? null;
    const sessionName = session.sessionName;
    const frame: IpcRawSnapshotOk = {
      t: "ipc.raw.snapshot.ok",
      seq: this.#seq,
      logicalSessionId: this.#logicalSessionId,
      ...(sessionName ? { sessionName } : {}),
      runState: this.#runState,
      ...(this.#turnStartedAt ? { turnStartedAt: this.#turnStartedAt } : {}),
      start: total - count,
      messages: cloned,
      streamMessage: stream && !messages.includes(stream) ? cloneMessage(stream) : null,
      tools: [...this.#tools.values()].map((event) => sessionBody({ event }).event),
      bus: [...this.#bus.values()].map(({ channel, data }) => ({ channel, data: rawClone(data) })),
      approvals: [...this.#approvals.values()].map(cloneApproval),
      agents: this.#roster(),
      blocked_since: this.#blockedSince(),
      queued: this.#queued,
      queueClearSupported: this.#queueClearSupported(),
      ...this.#commandSet,
    };
    let line = JSON.stringify(frame);
    while (Buffer.byteLength(line) > SNAPSHOT_BYTES_MAX && count > SNAPSHOT_MESSAGES_MIN) {
      count = Math.max(SNAPSHOT_MESSAGES_MIN, Math.floor(count / 2));
      frame.start = total - count;
      frame.messages = cloned.slice(cloned.length - count);
      line = JSON.stringify(frame);
    }
    this.#write(connection, Buffer.from(`${line}\n`));
  }

  /** Sends `ipc.host` to subscribers when any summary field changed since the last one. */
  #refreshHost(): void {
    const host = this.summary();
    const key = JSON.stringify(host);
    if (key === this.#hostKey) return;
    this.#hostKey = key;
    for (const connection of this.#connections.values()) if (connection.subscribed) this.#send(connection, { t: "ipc.host", host });
  }

  /** Heartbeat: the current summary to every subscriber, changed or not. */
  #beat(): void {
    const host = this.summary();
    this.#hostKey = JSON.stringify(host);
    for (const connection of this.#connections.values()) if (connection.subscribed) this.#send(connection, { t: "ipc.host", host });
  }

  #send(connection: Connection, message: IpcExtensionMessage): void {
    this.#write(connection, Buffer.from(`${JSON.stringify(message)}\n`));
  }

  #write(connection: Connection, bytes: Buffer): void {
    if (connection.outbound) {
      if (connection.outbound.length + bytes.length > MAX_PENDING_OUTBOUND) {
        this.#options.logger.warn("omp-mobile-bridge: dropping slow companion connection");
        this.#guard("socket end", () => connection.socket.end());
        this.#onClose(connection.socket);
        return;
      }
      connection.outbound = Buffer.concat([connection.outbound, bytes]);
      return;
    }
    let written: number;
    try {
      written = connection.socket.write(bytes);
    } catch (error) {
      this.#warn("omp-mobile-bridge: socket write failed; dropping connection", error);
      this.#guard("socket end", () => connection.socket.end());
      this.#onClose(connection.socket);
      return;
    }
    if (written < bytes.length) connection.outbound = bytes.subarray(Math.max(written, 0));
  }

  #flush(socket: Socket<undefined>): void {
    const connection = this.#connections.get(socket);
    if (!connection?.outbound) return;
    const pending = connection.outbound;
    const written = socket.write(pending);
    connection.outbound = written < pending.length ? pending.subarray(Math.max(written, 0)) : null;
  }

  #onClose(socket: Socket<undefined>): void {
    const connection = this.#connections.get(socket);
    if (!connection) return;
    this.#connections.delete(socket);
    if (connection.subscribed) this.#refreshHost();
  }

  #onData(socket: Socket<undefined>, chunk: Buffer): void {
    const connection = this.#connections.get(socket);
    if (!connection) return;
    for (const raw of connection.inbound.push(chunk)) {
      const line = raw.trim();
      if (line) this.#guard("ipc frame", () => this.#onFrame(connection, line));
      if (!this.#connections.has(socket)) return;
    }
    if (connection.inbound.pendingLength > MAX_INBOUND_LINE) {
      this.#send(connection, { t: "ipc.error", code: "invalid-message", detail: "frame exceeds 1 MiB" });
      socket.end();
      this.#onClose(socket);
    }
  }

  #onFrame(connection: Connection, line: string): void {
    const parsed = parseIpcMessage(line, "companion");
    if (!parsed.ok) {
      let mismatch = false;
      try {
        const raw: unknown = JSON.parse(line);
        mismatch = isRecord(raw) && raw.t === "ipc.hello" && raw.protocol !== IpcProtocolVersion;
      } catch {
        // Not JSON: plain invalid-message below.
      }
      this.#send(
        connection,
        mismatch
          ? { t: "ipc.error", code: "protocol-mismatch", detail: `extension speaks protocol ${IpcProtocolVersion}` }
          : { t: "ipc.error", code: "invalid-message", detail: parsed.error },
      );
      return;
    }
    const message = parsed.message;
    switch (message.t) {
      case "ipc.hello":
        this.#send(connection, {
          t: "ipc.hello.ok",
          protocol: IpcProtocolVersion,
          host: this.summary(),
          bridgeVersion: BRIDGE_VERSION,
          rawProtocol: RawProtocolVersion,
          heartbeatMs: HEARTBEAT_MS,
        });
        break;
      case "ipc.raw.snapshot":
        this.#sendRawSnapshot(connection);
        break;
      case "ipc.subscribe":
        if (!connection.subscribed) {
          connection.subscribed = true;
          this.#refreshHost();
        }
        break;
      case "ipc.prompt":
        this.#detach("ipc.prompt", this.#prompt(connection, message));
        break;
      case "ipc.retire":
        this.#retire(connection, message);
        break;
      case "ipc.replace":
        this.#replace(connection, message);
        break;
      case "ipc.drain":
        this.#detach("ipc.drain", this.#drain(connection, message));
        break;
      case "ipc.queue.clear":
        this.#clearQueue(connection, message);
        break;
      case "ipc.session.new":
        this.#detach("ipc.session.new", this.#changeSession(connection, message.clientOperationId, (ctx) => ctx.newSession()));
        break;
      case "ipc.session.switch":
        this.#detach("ipc.session.switch", this.#sessionSwitch(connection, message));
        break;
      case "ipc.abort":
        if (message.logicalSessionId !== this.#logicalSessionId) {
          this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code: "stale-session" });
          break;
        }
        this.#detach("ipc.abort", this.#abort(connection, message.clientOperationId));
        break;
      case "ipc.answer":
        if (message.logicalSessionId !== this.#logicalSessionId) {
          this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code: "stale-session" });
          break;
        }
        this.#detach("ipc.answer", this.#answer(connection, message));
        break;
      case "ipc.command":
        if (message.logicalSessionId !== this.#logicalSessionId) {
          this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code: "stale-session" });
          break;
        }
        this.#detach("ipc.command", this.#command(connection, message));
        break;
    }
  }

  /**
   * Settles an owned `ask` call (`interactionId` `ask:<toolCallId>`) with the phone's answer, or cancels it like the
   * terminal's Esc. `rejected`: `interaction-not-pending` when the call is not waiting on the phone any more (answered
   * in the terminal, aborted, unknown), `answer-invalid` when the labels do not fit the question or the id is a tool
   * approval. Otherwise `admitted` once the call's `tool_execution_end` is observed within
   * {@link ANSWER_RECEIPT_WINDOW_MS}, else `unknown`/`no-receipt`.
   */
  async #answer(connection: Connection, message: IpcAnswer): Promise<void> {
    const reply = ({ outcome, code, detail }: Reply) =>
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome, ...(code ? { code } : {}), ...(detail ? { detail } : {}) });
    const route = this.#lanes.answer;
    const ask = this.#options.ask;
    if (route !== true || !ask) return reply({ outcome: "rejected", code: "capability-unsupported", detail: String(route) });
    if (!message.interactionId.startsWith(ASK_INTERACTION_PREFIX)) {
      return reply({ outcome: "rejected", code: "answer-invalid", detail: "tool approvals are answered in the terminal" });
    }
    const toolCallId = message.interactionId.slice(ASK_INTERACTION_PREFIX.length);
    // Listening before settling: OMP may end the call before `answer()` returns.
    let wake = (_ended: boolean) => {};
    const ended = new Promise<boolean>((resolve) => {
      wake = resolve;
    });
    const waiters = this.#toolEndWaiters.get(toolCallId) ?? new Set<() => void>();
    this.#toolEndWaiters.set(toolCallId, waiters);
    const onEnd = () => wake(true);
    waiters.add(onEnd);
    const timer = setTimeout(() => wake(false), ANSWER_RECEIPT_WINDOW_MS);
    timer.unref?.();
    try {
      const settled = message.answer.kind === "cancel" ? ask.cancel(toolCallId) : ask.answer(toolCallId, message.answer);
      if (settled === "not-pending") return reply({ outcome: "rejected", code: "interaction-not-pending" });
      if (settled === "invalid") return reply({ outcome: "rejected", code: "answer-invalid" });
      reply((await ended) ? { outcome: "admitted" } : { outcome: "unknown", code: "no-receipt" });
    } finally {
      clearTimeout(timer);
      waiters.delete(onEnd);
      if (waiters.size === 0) this.#toolEndWaiters.delete(toolCallId);
    }
  }

  /**
   * Typed session commands through OMP's documented extension API (extensions/types.ts): `rename` →
   * `pi.setSessionName`, `thinking` → `pi.setThinkingLevel`, `serviceTier` → `pi.setServiceTier` for the current
   * model's family, `compact` → `ctx.compact()` and `model` → `ctx.models.resolve()` + `pi.setModel`, on a fresh
   * command context. `admitted` once OMP resolved within {@link COMMAND_RECEIPT_WINDOW_MS} (else `unknown`/`no-receipt`;
   * a compaction needs OMP's proof, see the `compact` case), `rejected` with `command-unsupported` when this OMP lacks
   * the API or `command-failed` (with OMP's reason) otherwise.
   */
  async #command(connection: Connection, message: IpcCommand): Promise<void> {
    const route = this.#commandRoute();
    if (message.command.op !== "followUpMode" && route !== true) {
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code: "capability-unsupported", detail: route });
      return;
    }
    let timer: Timer | undefined;
    const late = new Promise<Reply>((done) => {
      timer = setTimeout(() => done({ outcome: "unknown", code: "no-receipt" }), COMMAND_RECEIPT_WINDOW_MS);
      timer.unref?.();
    });
    const run = this.#runCommand(message.command).catch((error: unknown): Reply => {
      this.#warn(`omp-mobile-bridge: ipc.command ${message.command.op} failed`, error);
      return { outcome: "rejected", code: "command-failed", detail: errorDetail(error) };
    });
    const { outcome, code, detail } = await Promise.race([run, late]);
    clearTimeout(timer);
    this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome, ...(code ? { code } : {}), ...(detail ? { detail } : {}) });
    // Name, thinking level, model and accepted levels show in the summary; OMP emits no event for most of them.
    this.#refreshStatus();
    this.#refreshCommands();
    this.#refreshHost();
  }

  async #runCommand(command: OmpTypedCommand): Promise<Reply> {
    const api = this.#options.api;
    const unsupported = (detail: string): Reply => ({ outcome: "rejected", code: "command-unsupported", detail });
    const failed = (detail: string): Reply => ({ outcome: "rejected", code: "command-failed", detail });
    switch (command.op) {
      case "followUpMode": {
        const agent = this.#session.agent;
        if (typeof agent?.setFollowUpMode !== "function") return unsupported("Missing OMP API: session.agent.setFollowUpMode");
        agent.setFollowUpMode(command.mode);
        if (typeof agent.getFollowUpMode === "function" && agent.getFollowUpMode() !== command.mode) {
          return failed(`OMP did not apply followUpMode ${command.mode}`);
        }
        return { outcome: "admitted" };
      }
      case "rename": {
        if (!api?.setSessionName) return unsupported("this OMP cannot rename sessions from an extension");
        await api.setSessionName(command.name);
        return { outcome: "admitted" };
      }
      case "thinking": {
        if (!api?.setThinkingLevel) return unsupported("this OMP cannot set the thinking level from an extension");
        const accepted = this.#readThinkingLevels();
        if (!accepted.includes(command.level)) return failed(`the current model does not accept thinking level ${command.level} (accepts ${accepted.join(", ")})`);
        api.setThinkingLevel(command.level);
        return { outcome: "admitted" };
      }
      case "serviceTier": {
        if (!api?.setServiceTier) return unsupported("this OMP cannot set the service tier from an extension");
        const family = serviceTierFamily(this.#session.model);
        if (!family) return failed("the current model has no service-tier control");
        // `/fast` sets the family's `priority` tier; `/slow` its `flex` tier, which Anthropic lacks (its slow mode is a provider setting).
        if (command.tier === "slow" && family === "anthropic") return unsupported("slow mode on Anthropic is a provider setting the extension API cannot change");
        api.setServiceTier(family, command.tier === "fast" ? "priority" : command.tier === "slow" ? "flex" : undefined);
        return { outcome: "admitted" };
      }
      case "compact": {
        const ctx = this.#session.extensionRunner?.createCommandContext();
        if (!ctx?.compact) return unsupported("this OMP cannot compact from an extension");
        // OMP's interactive compact catches its own failure (shown in the TUI) and resolves anyway
        // (command-controller.ts executeCompaction), so resolving proves nothing. Proof is OMP's `onComplete` or a
        // `session_compact` during the call (awaited inside it); an `onError` carries OMP's reason. An options
        // object drops the instructions (executeCompaction), so a focused compact passes the string and has only
        // `session_compact`: its failure stays `unknown`.
        const compactions = this.#compactions;
        const receipt: { completed: boolean; failure?: Error } = { completed: false };
        await ctx.compact(
          command.instructions ?? {
            onComplete: () => {
              receipt.completed = true;
            },
            onError: (error) => {
              receipt.failure = error;
            },
          },
        );
        if (receipt.completed || this.#compactions !== compactions) return { outcome: "admitted" };
        if (receipt.failure) return failed(errorDetail(receipt.failure));
        return { outcome: "unknown", code: "no-receipt" };
      }
      case "model": {
        const models = this.#session.extensionRunner?.createCommandContext().models;
        if (!models || !api?.setModel) return unsupported("this OMP cannot switch models from an extension");
        const model = models.resolve(command.model);
        if (!model) return failed(`unknown model: ${command.model}`);
        if (!(await api.setModel(model))) return failed(`no API key for ${modelSpec(model)}`);
        return { outcome: "admitted" };
      }
    }
  }

  /**
   * `session.abort()` resolves once the agent is idle (it awaits `waitForIdle`): `admitted` when that happens within
   * {@link ABORT_RECEIPT_WINDOW_MS}, else `unknown`/`no-receipt` (the stop may still land; the run state will say).
   */
  async #abort(connection: Connection, clientOperationId: string): Promise<void> {
    let timer: Timer | undefined;
    const stopped = this.#session.abort().then(
      () => "stopped" as const,
      (error: unknown) => {
        this.#warn("omp-mobile-bridge: ipc.abort failed", error);
        return "failed" as const;
      },
    );
    const deadline = new Promise<"late">((done) => {
      timer = setTimeout(() => done("late"), ABORT_RECEIPT_WINDOW_MS);
    });
    const outcome = await Promise.race([stopped, deadline]);
    clearTimeout(timer);
    const reply =
      outcome === "stopped"
        ? { outcome: "admitted" as const }
        : outcome === "failed"
          ? { outcome: "rejected" as const, code: "abort-failed" }
          : { outcome: "unknown" as const, code: "no-receipt" };
    this.#send(connection, { t: "ipc.result", clientOperationId, ...reply });
  }

  /** Snapshot identities only: no text matching, no abort, and no yield between matching and replacement. */
  #clearQueue(connection: Connection, message: IpcQueueClear): void {
    const reject = (code: string, detail?: string) =>
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code, ...(detail === undefined ? {} : { detail }) });
    if (message.logicalSessionId !== this.#logicalSessionId) return reject("stale-session");
    const agent = this.#session.agent;
    if (typeof agent?.replaceQueue !== "function" || typeof agent.peekFollowUpQueue !== "function") {
      return reject("clear-unsupported", "Missing OMP API: session.agent.replaceQueue or session.agent.peekFollowUpQueue");
    }
    try {
      const pending = agent.peekFollowUpQueue();
      const live = new Set(pending);
      const selected = new Map<OmpMessage, QueuedPrompt>();
      const capturedCompanions = new Set<OmpMessage>();
      for (const id of message.ids) {
        const item = this.#queueItems.get(id);
        if (item?.prompt.kind !== "followUp" || !live.has(item.message)) continue;
        selected.set(item.message, item.prompt);
        for (const companion of item.companions) capturedCompanions.add(companion);
      }
      const removed: QueuedPrompt[] = [];
      const survivors: OmpMessage[] = [];
      for (const item of pending) {
        const prompt = selected.get(item);
        if (prompt) removed.push(prompt);
        else if (!capturedCompanions.has(item)) survivors.push(item);
      }
      if (removed.length) agent.replaceQueue("followUp", survivors);
      this.#refreshQueue();
      this.#send(connection, {
        t: "ipc.queue.clear.ok", clientOperationId: message.clientOperationId,
        removed, remaining: this.#queued, runState: this.#runState,
      });
    } catch (error) {
      this.#warn("omp-mobile-bridge: ipc.queue.clear failed", error);
      reject("clear-failed", errorDetail(error));
    }
  }

  /** Retire only queued copies; an absent match is a delivery hint, not proof of delivery or action. */
  #retire(connection: Connection, message: IpcRetire): void {
    const reject = (code: string, detail?: string) =>
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code, ...(detail === undefined ? {} : { detail }) });
    if (message.logicalSessionId !== this.#logicalSessionId) return reject("stale-session");
    try {
      const queues = agentQueues(this.#session);
      if (typeof queues === "string") return reject("retire-unsupported", queues);
      const remove = (item: OmpMessage) => matchesMessage(item, message.messageId) ? null : undefined;
      const steeringEdit = editQueue(queues.peekSteeringQueue(), remove);
      const followUpEdit = editQueue(queues.peekFollowUpQueue(), remove);
      const retired = steeringEdit.matched + followUpEdit.matched;
      const steering = steeringEdit.kept;
      const followUp = followUpEdit.kept;
      replaceQueues(queues, steering, followUp);
      this.#refreshQueue();
      this.#send(connection, {
        t: "ipc.retire.ok", clientOperationId: message.clientOperationId,
        retired, remaining: steering.length + followUp.length, delivered_hint: retired === 0,
      });
    } catch (error) {
      this.#warn("omp-mobile-bridge: ipc.retire failed", error);
      reject("retire-failed", errorDetail(error));
    }
  }

  #replace(connection: Connection, message: IpcReplace): void {
    const reject = (code: string, detail?: string) =>
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code, ...(detail === undefined ? {} : { detail }) });
    if (message.logicalSessionId !== this.#logicalSessionId) return reject("stale-session");
    try {
      const queues = agentQueues(this.#session);
      if (typeof queues === "string") return reject("replace-unsupported", queues);
      const replace = (item: OmpMessage) => matchesMessage(item, message.messageId) ? replacePromptText(item, message.text) : undefined;
      const steering = editQueue(queues.peekSteeringQueue(), replace);
      const followUp = editQueue(queues.peekFollowUpQueue(), replace);
      replaceQueues(queues, steering.kept, followUp.kept);
      const replaced = steering.matched + followUp.matched;
      this.#refreshQueue();
      this.#send(connection, {
        t: "ipc.replace.ok", clientOperationId: message.clientOperationId,
        replaced, remaining: steering.kept.length + followUp.kept.length, delivered_hint: replaced === 0,
      });
    } catch (error) {
      this.#warn("omp-mobile-bridge: ipc.replace failed", error);
      reject("replace-failed", errorDetail(error));
    }
  }

  async #drain(connection: Connection, message: IpcDrain): Promise<void> {
    let skipped = 0;
    const reject = (code: string, detail?: string) =>
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code, ...(detail === undefined ? {} : { detail }) });
    if (message.logicalSessionId !== this.#logicalSessionId) return reject("stale-session");
    try {
      const session = this.#session;
      const queues = agentQueues(session);
      if (typeof queues === "string") return reject("drain-unsupported", queues);
      const texts: string[] = [];
      const drain = (item: OmpMessage) => {
        if (!isUserPrompt(item)) return undefined;
        const parts = textParts(item);
        if (parts.length === 0 || (Array.isArray(item.content) &&
          item.content.some((part: unknown) => !isRecord(part) || part.type !== "text" || typeof part.text !== "string"))) {
          skipped++;
          return undefined;
        }
        texts.push(parts.join("\n\n"));
        return null;
      };
      const steering = editQueue(queues.peekSteeringQueue(), drain);
      const followUp = editQueue(queues.peekFollowUpQueue(), drain);
      if (!texts.length) return reject("drain-empty", skipped ? `${skipped} non-text or image-bearing user prompts remain queued` : undefined);
      const merged = texts.join("\n\n");
      if (merged.length > 100_000) return reject("drain-too-large");
      let restored = false;
      const restore = () => {
        if (restored) return;
        replaceQueues(queues, restoreQueue(queues.peekSteeringQueue(), steering), restoreQueue(queues.peekFollowUpQueue(), followUp));
        restored = true;
      };
      let enqueueReceipt: OmpMessage | undefined;
      // No await between the queue edit and prompt invocation: another input cannot slip into the merge.
      replaceQueues(queues, steering.kept, followUp.kept);
      await this.#promptReceipt(connection, message.clientOperationId,
        () => {
          try {
            return session.prompt(merged, { streamingBehavior: "followUp", expandPromptTemplates: false });
          } finally {
            // Bind an enqueue receipt to this synchronous invocation, never to later same-text input.
            enqueueReceipt = [...queues.peekSteeringQueue(), ...queues.peekFollowUpQueue()].find((item) =>
              isUserPrompt(item) && textParts(item).join("\n\n") === merged &&
              (typeof item.content === "string" || (Array.isArray(item.content) &&
                item.content.every((part: unknown) => isRecord(part) && part.type === "text" && typeof part.text === "string"))));
          }
        },
        { restore: () => {
          if (!enqueueReceipt) restore();
        }, errorDetail: true });
    } catch (error) {
      this.#warn("omp-mobile-bridge: ipc.drain failed", error);
      reject("drain-failed", errorDetail(error));
    }
  }

  /**
   * `session.prompt` always carries a streaming behavior (`followUp` for that mode, else `steer`): OMP ignores
   * it while idle and queues with it while a run streams, so `auto` is the TUI's Enter and a prompt racing
   * another run's start queues instead of failing (input-controller.ts:1177-1187). A queued prompt resolves once
   * queued; an idle prompt resolves only when its run settles. The reply is the first of: the call rejecting or
   * resolving (`rejected`, or `admitted` for a queued/handled prompt), this prompt's run starting (`agent_start` or
   * `turn_start`, counted only when no run was streaming at submission) → `admitted`, or
   * `PROMPT_RECEIPT_WINDOW_MS` without either → `unknown` code `sent` (handed to OMP, no receipt yet). A later
   * failure is still logged; the TUI shows it.
   *
   * Slash guard: TUI builtins (`/new`, `/model`, …) live in the TUI's input controller, so from here they would reach
   * the model as literal text. `/`-text is admitted only when its command name (OMP's own parse: up to the first space,
   * agent-session.ts #tryExecuteExtensionCommand) is one of the host commands `session.prompt` runs (see
   * {@link #readCommands}); OMP then runs it and resolves `false` for a locally handled one, which is its receipt.
   */
  async #prompt(connection: Connection, message: IpcPrompt): Promise<void> {
    const reject = (code: string) =>
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code });
    if (message.logicalSessionId !== this.#logicalSessionId) return reject("stale-session");
    const space = message.text.indexOf(" ");
    const command = message.text.startsWith("/") ? message.text.slice(1, space === -1 ? undefined : space) : undefined;
    if (command !== undefined && !this.#readCommands().some((entry) => entry.name === command)) {
      return reject("slash-command-unsupported");
    }
    await this.#promptReceipt(connection, message.clientOperationId,
      () => this.#session.prompt(message.text, { streamingBehavior: message.mode === "followUp" ? "followUp" : "steer" }),
      { handledLocally: command !== undefined });
  }

  /** Shared admission receipts for ordinary and drained prompts; invoke submit synchronously before awaiting. */
  async #promptReceipt(
    connection: Connection,
    clientOperationId: string,
    submit: () => Promise<boolean>,
    options: { handledLocally?: boolean; restore?: () => void; errorDetail?: boolean } = {},
  ): Promise<void> {
    const session = this.#session;
    let replied = false;
    let started = false;
    const reply = (outcome: "admitted" | "rejected" | "unknown", code?: string, detail?: string) => {
      if (replied) return;
      replied = true;
      this.#send(connection, { t: "ipc.result", clientOperationId, outcome, ...(code ? { code } : {}), ...(detail === undefined ? {} : { detail }) });
    };
    // While a run streams, its own turns start at any time; this prompt's receipt is then the call resolving (queued).
    const ownsNextStart = !session.isStreaming;
    let offStart: Unsubscribe | undefined;
    let receiptTimer: Timer | undefined;
    try {
      offStart = session.subscribe((event) => {
        if (ownsNextStart && (event.type === "agent_start" || event.type === "turn_start")) {
          started = true;
          reply("admitted");
        }
      });
      receiptTimer = setTimeout(() => reply("unknown", "sent"), PROMPT_RECEIPT_WINDOW_MS);
      receiptTimer.unref?.();
      const admitted = await submit();
      if (!admitted && !options.handledLocally && !started) options.restore?.();
      // A queued prompt resolves as soon as it is queued: publish the queue before the receipt.
      this.#refreshQueue();
      if (admitted || options.handledLocally) reply("admitted");
      else reply("rejected", "not-admitted", options.errorDetail ? "OMP did not admit the merged prompt" : undefined);
    } catch (error) {
      if (!started) options.restore?.();
      this.#refreshQueue();
      const busy = isRecord(error) && error.name === "AgentBusyError";
      if (!busy) this.#warn("omp-mobile-bridge: prompt failed", error);
      reply("rejected", busy ? "host-busy" : "prompt-failed", options.errorDetail ? errorDetail(error) : undefined);
    } finally {
      clearTimeout(receiptTimer);
      offStart?.();
    }
  }

  /** Same-process resume; a file outside this cwd's sessions directory is refused rather than moving OMP's cwd. */
  async #sessionSwitch(connection: Connection, message: IpcSessionSwitch): Promise<void> {
    const check = checkSessionSwitchTarget(message.sessionFile, this.#session.sessionFile, this.#cwd());
    if (check !== "ok") {
      this.#send(connection, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code: check });
      return;
    }
    await this.#changeSession(connection, message.clientOperationId, (ctx) => ctx.switchSession(message.sessionFile));
  }

  /**
   * Runs a session transition through a fresh extension command context (the TUI's own handlers, so its
   * screen follows). Refused while a run streams: OMP would abort the user's turn. The `session_switch`
   * hook reports the change to clients (a `session-switched` reset); the receipt follows once the transition settled.
   */
  async #changeSession(
    connection: Connection,
    clientOperationId: string,
    action: (ctx: OmpCommandContext) => Promise<{ cancelled: boolean }>,
  ): Promise<void> {
    const session = this.#session;
    const reply = (outcome: "admitted" | "rejected", code?: string) =>
      this.#send(connection, { t: "ipc.result", clientOperationId, outcome, ...(code ? { code } : {}) });
    const runner = session.extensionRunner;
    if (!runner) return reply("rejected", "capability-unsupported");
    if (this.#runState === "running" || session.isStreaming || session.isSessionTransitioning) return reply("rejected", "host-busy");
    try {
      const result = await action(runner.createCommandContext());
      await session.waitForSessionTransition?.();
      if (result.cancelled) reply("rejected", "cancelled");
      else reply("admitted");
    } catch (error) {
      this.#warn("omp-mobile-bridge: session change failed", error);
      reply("rejected", "session-change-failed");
    }
  }

  #cwd(): string {
    try {
      return this.#session.sessionManager.getCwd() || this.#options.fallbackCwd;
    } catch {
      return this.#options.fallbackCwd;
    }
  }

  #removeFiles(): void {
    for (const path of [this.socketPath, this.registrationPath]) {
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    }
  }
}
