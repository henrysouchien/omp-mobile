import type {
  IpcRawSnapshotOk,
  OmpAgentSnapshot,
  OmpConversationSnapshot,
  OmpObservationEvent,
  OmpRunState,
  PendingQuestion,
  PendingUiEntry,
  PendingUiOption,
  QueuedPrompt,
  RawEventBody,
  RawSessionEvent,
  TranscriptEntry,
} from "@omp-mobile/contracts";
import { htmlFormToPendingQuestions, parseHtmlForm } from "@omp-mobile/contracts";
import {
  type AnchoredEntry,
  customEntries,
  messageEntryId,
  projectMessageAt,
  projectDisplayReplay,
  projectSnapshotTranscript,
  projectStreaming,
  projectToolProgress,
  projectTranscript,
  SNAPSHOT_TRANSCRIPT_MAX,
  settledEmpty,
} from "./entries";
import type { BranchMessage } from "./archive";
import { isRecord, type OmpMessage } from "./raw";


/** Streaming partials are throttled to at most this many `transcript-append`s per entry per second. */
export const PARTIAL_RATE_PER_SECOND = 10;
/** A running tool's partial output is re-sent at most this often per tool call. */
export const TOOL_PROGRESS_RATE_PER_SECOND = 4;
/** Live notices (OMP session events, not messages) a snapshot keeps; older ones drop off. */
export const LIVE_ENTRIES_MAX = 50;

/** Throttle state of one streaming assistant message; `sent` is the last entry sent per id (JSON). */
interface PartialState {
  lastEmit: number;
  sent: Map<string, { key: string; entry: TranscriptEntry }>;
  timer: Timer | undefined;
}

/** A raw `tool_execution_start`/`tool_execution_update` (or a synthesized subagent update) for one tool call. */
type ToolUpdate = RawSessionEvent & { toolCallId: string };

/** Throttle state of one running tool's progress; `latest` is the newest start/update not yet sent. */
interface ToolProgressState {
  lastEmit: number;
  lastKey: string;
  timer: Timer | undefined;
  latest: ToolUpdate;
  /** The last entry sent, overlaid on snapshots taken while the tool still runs. */
  entry: TranscriptEntry | undefined;
}

/** What the host can run from the phone's command palette and menus (raw snapshot, then `commands` bodies). */
export type HostCommands = Pick<IpcRawSnapshotOk, "commands" | "models" | "thinkingLevels">;

/**
 * Companion-side projection of one bridge's raw data (ipc-raw.ts) into the phone contract. It mirrors the host's
 * `session.messages` (a sparse array: absolute positions, older messages the snapshot left out are holes), the
 * streaming message, running tools and subagent bus rows, and turns raw events into `OmpObservationEvent`s with
 * the same throttles the bridge used to apply. `seed` loads an `ipc.raw.snapshot.ok`; `apply` takes each later
 * raw event in seq order. A `reset` event empties the mirror: the owner reseeds from a fresh raw snapshot.
 */
export class HostProjector {
  #ready = false;
  #seeding = false;
  #logicalSessionId = "";
  /** Disk-derived ownership for this logical session, independent of current journal availability. */
  readonly #sessionChildStems = new Set<string>();
  #title: string | undefined;
  #runState: OmpRunState = "unknown";
  /** Messages the last snapshot left out before its first one (reported as `truncatedBefore`). */
  #start = 0;
  #messages: OmpMessage[] = [];
  #stream: { index: number; message: OmpMessage } | null = null;
  /** Entries of history OMP compacted out of `session.messages` (ids prefixed `a:`), shown above the live window. */
  #archived: TranscriptEntry[] = [];
  #agents: OmpAgentSnapshot[] = [];
  #queued: QueuedPrompt[] = [];
  readonly #pendingUi = new Map<string, PendingUiEntry>();
  #hostCommands: HostCommands = { commands: [], models: [], thinkingLevels: [] };
  readonly #partials = new Map<string, PartialState>();
  readonly #toolProgress = new Map<string, ToolProgressState>();
  /** `task:subagent:*` bus rows per parent task call, keyed by child agent id (raw OMP `AgentProgress`). */
  readonly #subagents = new Map<string, Map<string, Record<string, unknown>>>();
  /**
   * Entries OMP paints from session events rather than messages (notices, todo reminders, IRC relays), anchored
   * at the message count when they arrived. Kept until the mirror is reseeded; OMP's own rebuild drops them too.
   */
  #live: AnchoredEntry[] = [];
  /** Entries of turns OMP's display transcript draws but `session.messages` lacks (see `seed`), ids `r<k>:…`. */
  #replayed: AnchoredEntry[] = [];
  /** Never reset, so a live entry id is not reused within this host's lifetime. */
  #liveSeq = 0;

  /**
   * `sessionChildren` names currently available transcripts for the current session file, by file stem (null:
   * unknown, no filtering). Observed stems retain session ownership if a source temporarily disappears.
   * OMP's agent registry is process-wide; only this session's persisted children survive a switch.
   * `canAnswer` advertises `omp.answer-ui`: asks are `answerable` only then (see {@link refreshAnswerable}).
   */
  constructor(
    readonly hostGeneration: string,
    private readonly emit: (body: OmpObservationEvent) => void,
    private readonly sessionChildren: () => ReadonlySet<string> | null = () => null,
    private readonly canAnswer: () => boolean = () => false,
  ) {}

  /**
   * The root, running agents, this session's persisted children and advisors, and descendants of kept children.
   * OMP registers `<session>/__advisor.jsonl` as `<owner>/advisor` and `__advisor.<slug>.jsonl` as
   * `<owner>/advisor:<slug>` (persisted-agents.ts); the id outlives `/new`, so an advisor is kept only once this
   * session has owned its transcript, not merely because the global registry lists it.
   */
  #ownAgents(agents: OmpAgentSnapshot[]): OmpAgentSnapshot[] {
    const children = this.sessionChildren();
    if (!children) return agents;
    for (const stem of children) this.#sessionChildStems.add(stem);
    const kept = new Set<string>();
    for (const agent of agents) {
      let stem = agent.agentId;
      if (agent.kind === "advisor") {
        const prefix = `${agent.parentAgentId}/advisor`;
        if (agent.agentId === prefix) stem = "__advisor";
        else if (agent.agentId.startsWith(`${prefix}:`)) stem = `__advisor.${agent.agentId.slice(prefix.length + 1)}`;
      }
      if (agent.role === "root" || agent.runState === "running" || this.#sessionChildStems.has(stem)) kept.add(agent.agentId);
    }
    // Nested children persist under their parent, not the session: keep them when their parent is kept.
    for (let grew = true; grew; ) {
      grew = false;
      for (const agent of agents) {
        if (kept.has(agent.agentId) || !agent.parentAgentId || !kept.has(agent.parentAgentId)) continue;
        const parent = agents.find((a) => a.agentId === agent.parentAgentId);
        if (parent?.role === "root") continue;
        kept.add(agent.agentId);
        grew = true;
      }
    }
    return agents.filter((agent) => kept.has(agent.agentId));
  }

  /** Whether the mirror holds a snapshot (false before the first seed and after a reset). */
  get ready(): boolean {
    return this.#ready;
  }

  get logicalSessionId(): string {
    return this.#logicalSessionId;
  }

  /** OMP is blocked on a local prompt (an ask dialog or a tool approval), as far as the mirror knows. */
  get awaitingInput(): boolean {
    return this.#pendingUi.size > 0;
  }

  /** The host's commands, models and thinking levels, as of the last seed or `commands` body. */
  get hostCommands(): HostCommands {
    return this.#hostCommands;
  }

  /** The host's `omp.answer-ui` support may have changed: re-derives `answerable` and re-emits the list if it moved. */
  refreshAnswerable(): void {
    const answerable = this.canAnswer();
    let changed = false;
    for (const [id, entry] of this.#pendingUi) {
      if (entry.questions === undefined || entry.answerable === answerable) continue;
      this.#pendingUi.set(id, { ...entry, answerable });
      changed = true;
    }
    if (changed && this.#ready) this.#emitPendingUi();
  }

  /**
   * Replaces the whole mirror with a raw snapshot; emits nothing. `archive` is the display history before the
   * window (see `readSessionDisplay`), used only when the snapshot starts at message 0. `branch` is the session
   * file's branch after it: its display-only turns (retried errors and the like, which OMP's display transcript
   * draws but its context rebuild drops) are replayed before the next branch message the mirror holds. Ones the
   * mirror holds itself (this run never rebuilt its context) or with no mirrored message before them in a window
   * that starts past message 0 (their place is unknown) are skipped.
   */
  seed(raw: IpcRawSnapshotOk, archive: readonly OmpMessage[] = [], branch: readonly BranchMessage[] = []): void {
    this.#clearTimers();
    if (raw.logicalSessionId !== this.#logicalSessionId) this.#sessionChildStems.clear();
    this.#logicalSessionId = raw.logicalSessionId;
    this.#title = raw.sessionName;
    this.#runState = raw.runState;
    this.#start = raw.start;
    this.#messages = new Array<OmpMessage>(raw.start);
    for (const message of raw.messages) this.#messages.push(message);
    this.#stream = raw.streamMessage ? { index: this.#messages.length, message: raw.streamMessage } : null;
    const display = projectDisplayReplay(this.#messages, raw.start, archive, branch);
    this.#archived = display.archived;
    this.#replayed = display.replayed;
    this.#agents = raw.agents;
    this.#queued = raw.queued;
    this.#hostCommands = { commands: raw.commands, models: raw.models, thinkingLevels: raw.thinkingLevels };
    this.#live = [];
    this.#pendingUi.clear();
    for (const approval of raw.approvals) this.#approvalRequested(approval);
    this.#seeding = true;
    try {
      for (const tool of raw.tools) {
        if (typeof tool.toolCallId !== "string") continue;
        this.#askStarted(tool);
        this.#onToolProgress({ ...tool, toolCallId: tool.toolCallId });
      }
      for (const frame of raw.bus) this.#onBus(frame.channel, frame.data);
    } finally {
      this.#seeding = false;
    }
    this.#ready = true;
  }

  /**
   * Applies one raw event (only while ready). Returns true when the event invalidated the mirror (`reset`): the
   * owner must take a new raw snapshot and `seed` again.
   */
  apply(body: RawEventBody): boolean {
    switch (body.kind) {
      case "session":
        this.#onSessionEvent(body.event, body.index);
        return false;
      case "messages":
        body.messages.forEach((message, offset) => this.#onMessageEnd(message, body.start + offset));
        return false;
      case "bus":
        this.#onBus(body.channel, body.data);
        return false;
      case "hook":
        this.#onHook(body.name, body.event);
        return false;
      case "roster":
        this.#agents = body.agents;
        this.#emit({ ns: "omp.observation", kind: "agent-roster", hostGeneration: this.hostGeneration, agents: this.#ownAgents(body.agents) });
        return false;
      case "queue":
        this.#queued = body.queued;
        this.#emit({
          ns: "omp.observation",
          kind: "queue-changed",
          logicalSessionId: this.#logicalSessionId,
          hostGeneration: this.hostGeneration,
          queued: body.queued,
        });
        return false;
      case "commands":
        this.#hostCommands = { commands: body.commands, models: body.models, thinkingLevels: body.thinkingLevels };
        return false;
      case "reset":
        this.invalidate(body.reason, body.logicalSessionId);
        return true;
    }
  }

  /**
   * Drops the mirror and tells observers to resnapshot: `session-switched` when the logical session changed,
   * else `incomplete` with `reason` (`compacted`, `transcript-rewritten`, `gap`, …).
   */
  invalidate(reason: string, logicalSessionId = this.#logicalSessionId): void {
    this.#clearTimers();
    this.#ready = false;
    const previous = this.#logicalSessionId;
    if (logicalSessionId !== previous) {
      this.#sessionChildStems.clear();
      this.#logicalSessionId = logicalSessionId;
      this.#pendingUi.clear();
      this.#emit({
        ns: "omp.observation",
        kind: "session-switched",
        logicalSessionId,
        previousLogicalSessionId: previous || null,
        hostGeneration: this.hostGeneration,
      });
    } else {
      this.#emit({ ns: "omp.observation", kind: "incomplete", hostGeneration: this.hostGeneration, reason });
    }
  }

  /** The projected conversation (only meaningful while ready). */
  snapshot(): OmpConversationSnapshot {
    const streaming = this.#stream && this.#stream.index === this.#messages.length ? this.#stream.message : null;
    // Stable sort: at one position, turns from the session file precede lines that arrived live.
    const anchored = [...this.#replayed, ...this.#live].sort((a, b) => a.at - b.at);
    const { transcript, truncatedBefore } = projectSnapshotTranscript(this.#messages, streaming, SNAPSHOT_TRANSCRIPT_MAX, anchored);
    // Archived history sits above the live window; the snapshot keeps the newest entries of both.
    const room = Math.max(0, SNAPSHOT_TRANSCRIPT_MAX - transcript.length);
    const archived = truncatedBefore === 0 ? this.#archived.slice(Math.max(0, this.#archived.length - room)) : [];
    const hiddenArchived = this.#archived.length - archived.length;
    return {
      ns: "omp.conversation",
      logicalSessionId: this.#logicalSessionId,
      hostGeneration: this.hostGeneration,
      ...(this.#title ? { title: this.#title } : {}),
      runState: this.#runState,
      agents: this.#ownAgents(this.#agents),
      transcript: [...archived, ...this.#withToolProgress(transcript)],
      // Entries before the first mirrored message are unknown; each message projects to at least one entry.
      truncatedBefore: truncatedBefore + this.#start + hiddenArchived,
      pendingUi: [...this.#pendingUi.values()],
      queued: this.#queued,
    };
  }

  dispose(): void {
    this.#clearTimers();
    this.#ready = false;
  }

  // ── Session events ─────────────────────────────────────────────────────────

  #onSessionEvent(event: RawSessionEvent, index: number | undefined): void {
    switch (event.type) {
      case "agent_start":
        this.#setRunState("running");
        return;
      case "agent_end":
        this.#setRunState("idle");
        return;
      case "message_update":
        if (isRecord(event.message) && event.message.role === "assistant" && index !== undefined) {
          this.#onPartial(event.message as OmpMessage, index);
        }
        return;
      case "message_end":
        if (isRecord(event.message) && typeof event.message.role === "string") {
          this.#onMessageEnd(event.message as OmpMessage, index ?? this.#messages.length);
        }
        return;
      case "tool_execution_start":
      case "tool_execution_update":
        if (typeof event.toolCallId !== "string") return;
        if (this.#askStarted(event)) this.#emitPendingUi();
        this.#onToolProgress({ ...event, toolCallId: event.toolCallId });
        return;
      case "tool_execution_end":
        if (typeof event.toolCallId !== "string") return;
        this.#endToolProgress(event.toolCallId);
        if (this.#pendingUi.delete(askUiId(event.toolCallId))) this.#emitPendingUi();
        return;
      default:
        this.#onLiveEvent(event);
    }
  }

  /**
   * Session events OMP paints as transcript lines (event-controller.ts): `notice` → error/warning/status line,
   * a failed auto-retry → `Retry failed after N attempts: …`, retry fallbacks, auto-compaction outcomes,
   * `todo_reminder`, and IRC relay observations (`irc:incoming` also lands as a message, so only the others).
   */
  #onLiveEvent(event: RawSessionEvent): void {
    const notice = (level: "info" | "warning" | "error", text: string, source?: string) =>
      this.#appendLive({ id: "", kind: "notice", level, text, ...(source ? { source } : {}), partial: false });
    switch (event.type) {
      case "notice":
        if ((event.level === "info" || event.level === "warning" || event.level === "error") && typeof event.message === "string") {
          notice(event.level, event.message, typeof event.source === "string" && event.source ? event.source : undefined);
        }
        return;
      case "auto_retry_end": {
        if (event.success === false) {
          const attempt = typeof event.attempt === "number" ? event.attempt : 0;
          notice("error", `Retry failed after ${attempt} attempts: ${typeof event.finalError === "string" && event.finalError ? event.finalError : "Unknown error"}`);
        }
        // Attempts a retry recovered (turn-recovery.ts `#markPendingRetryErrors`): OMP dims each into a one-line
        // note above the answer that replaced it, which already landed (the event follows its `message_end`).
        let answer = this.#messages.length - 1;
        while (answer >= 0 && this.#messages[answer]?.role !== "assistant") answer--;
        for (const update of Array.isArray(event.retryErrors) ? event.retryErrors : []) {
          if (!isRecord(update) || !isRecord(update.retryRecovery) || update.retryRecovery.status !== "recovered") continue;
          const raw = typeof update.retryRecovery.note === "string" ? update.retryRecovery.note : typeof update.note === "string" ? update.note : "";
          const text = raw.replace(/\s+/g, " ").trim().slice(0, 400) || "retried";
          this.#appendLive({ id: "", kind: "notice", level: "info", text, partial: false }, event.success === true && answer >= 0 ? answer : undefined);
        }
        return;
      }
      case "retry_fallback_applied": {
        const reason = typeof event.reason === "string" ? event.reason.replace(/\s+/g, " ").trim() : "";
        notice("warning", `Fallback: ${String(event.from)} -> ${String(event.to)}${reason ? `\n${reason}` : ""}`);
        return;
      }
      case "retry_fallback_succeeded":
        notice("info", `Fallback succeeded on ${String(event.model)}`);
        return;
      case "auto_compaction_end": {
        const text = compactionOutcome(event);
        if (text) notice(text.level, text.text);
        return;
      }
      case "todo_reminder": {
        const todos = (Array.isArray(event.todos) ? event.todos : []).filter(isRecord).map((todo) => ({
          content: typeof todo.content === "string" ? todo.content : "",
          status: typeof todo.status === "string" ? todo.status : "pending",
        }));
        const whole = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0);
        this.#appendLive({ id: "", kind: "todoReminder", todos, attempt: whole(event.attempt), maxAttempts: whole(event.maxAttempts), partial: false });
        return;
      }
      case "irc_message":
        if (isRecord(event.message) && event.message.role === "custom" && event.message.customType !== "irc:incoming") {
          for (const entry of customEntries(event.message as OmpMessage, "live")) this.#appendLive(entry);
        }
        return;
    }
  }

  /** Records and sends one live entry (its id is minted here), anchored before message `at` (default: the next one). */
  #appendLive(entry: TranscriptEntry, at = this.#messages.length): void {
    const live = { ...entry, id: `live:${++this.#liveSeq}`, timestamp: new Date().toISOString() };
    this.#live.push({ at, entry: live });
    if (this.#live.length > LIVE_ENTRIES_MAX) this.#live.shift();
    this.#appendEntry(live);
  }

  #setRunState(runState: OmpRunState): void {
    if (runState === this.#runState) return;
    this.#runState = runState;
    this.#emit({
      ns: "omp.observation",
      kind: "run-state",
      logicalSessionId: this.#logicalSessionId,
      hostGeneration: this.hostGeneration,
      runState,
    });
  }

  #onPartial(message: OmpMessage, index: number): void {
    this.#stream = { index, message };
    const id = messageEntryId(index);
    let state = this.#partials.get(id);
    if (!state) {
      state = { lastEmit: 0, sent: new Map(), timer: undefined };
      this.#partials.set(id, state);
    }
    if (state.timer) return; // a trailing emit is already scheduled and will read the latest stream message
    const wait = state.lastEmit + 1000 / PARTIAL_RATE_PER_SECOND - Date.now();
    if (wait <= 0) {
      this.#emitPartial(message, index, state);
      return;
    }
    const pending = state;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      const latest = this.#stream;
      if (latest && latest.index === index && this.#messages.length === index) this.#emitPartial(latest.message, index, pending);
    }, wait);
  }

  #emitPartial(message: OmpMessage, index: number, state: PartialState): void {
    // Not every message_update changes an entry (e.g. text_end, tool call deltas); send only the ones that did.
    let emitted = false;
    for (const entry of projectStreaming(message, index)) {
      const key = JSON.stringify(entry);
      if (state.sent.get(entry.id)?.key === key) continue;
      state.sent.set(entry.id, { key, entry });
      this.#appendEntry(entry);
      emitted = true;
    }
    if (emitted) state.lastEmit = Date.now();
  }

  #onMessageEnd(message: OmpMessage, index: number): void {
    this.#messages[index] = message;
    if (this.#stream && this.#stream.index <= index) this.#stream = null;
    const id = messageEntryId(index);
    const partial = this.#partials.get(id);
    if (partial) {
      clearTimeout(partial.timer);
      this.#partials.delete(id);
    }
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      this.#endToolProgress(message.toolCallId);
      if (this.#pendingUi.delete(askUiId(message.toolCallId))) this.#emitPendingUi();
    }
    const entries = projectMessageAt(this.#messages, index, message);
    for (const entry of entries) this.#appendEntry(entry);
    // A streamed partial whose final message no longer has it must not be left dangling as partial.
    if (partial) {
      for (const [entryId, sent] of partial.sent) if (!entries.some((e) => e.id === entryId)) this.#appendEntry(settledEmpty(sent.entry));
    }
  }

  // ── Tool progress ──────────────────────────────────────────────────────────

  /**
   * `tool_execution_start` / `tool_execution_update`: the tool started, or reported progress so far (OMP sends
   * the accumulated output and typed `details`). The typed entry goes out at most
   * {@link TOOL_PROGRESS_RATE_PER_SECOND} times a second; a trailing send carries the latest update after a
   * burst. A parked background job keeps reporting after `tool_execution_end` until it settles.
   */
  #onToolProgress(update: ToolUpdate): void {
    let state = this.#toolProgress.get(update.toolCallId);
    if (!state) {
      state = { lastEmit: 0, lastKey: "", timer: undefined, latest: update, entry: undefined };
      this.#toolProgress.set(update.toolCallId, state);
    }
    state.latest = update;
    if (state.timer) return;
    const wait = state.lastEmit + 1000 / TOOL_PROGRESS_RATE_PER_SECOND - Date.now();
    if (wait <= 0 || this.#seeding) {
      this.#emitToolProgress(state);
      return;
    }
    const pending = state;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      if (this.#toolProgress.get(pending.latest.toolCallId) === pending) this.#emitToolProgress(pending);
    }, wait);
  }

  #emitToolProgress(state: ToolProgressState): void {
    const entry = projectToolProgress(this.#messages, state.latest);
    const key = JSON.stringify(entry);
    if (key === state.lastKey) return;
    state.lastEmit = Date.now();
    state.lastKey = key;
    state.entry = entry;
    this.#appendEntry(entry);
  }

  /** The tool finished: its result (`message_end` of the toolResult) replaces the partial entry; stop streaming. */
  #endToolProgress(toolCallId: string): void {
    const state = this.#toolProgress.get(toolCallId);
    if (!state) return;
    clearTimeout(state.timer);
    this.#toolProgress.delete(toolCallId);
  }

  /**
   * Snapshot entries of tools still running carry the output streamed so far, not just the call header. A parked
   * job's live entry also wins over its result settled from the later `async-result` delivery: it carries the
   * members' live progress (tools, tokens) the persisted dispatch-time result lacks.
   */
  #withToolProgress(transcript: TranscriptEntry[]): TranscriptEntry[] {
    const running = new Map<string, TranscriptEntry>();
    for (const state of this.#toolProgress.values()) if (state.entry) running.set(state.entry.id, state.entry);
    if (running.size === 0) return transcript;
    return transcript.map((entry) => {
      const live = running.get(entry.id);
      return live && (entry.partial || !live.partial) ? live : entry;
    });
  }

  // ── Subagents (bus) ────────────────────────────────────────────────────────

  #onBus(channel: string, data: unknown): void {
    if (!isRecord(data) || typeof data.parentToolCallId !== "string") return;
    if (channel === "task:subagent:progress") {
      // One child's full `AgentProgress` snapshot for a parent `task` call.
      const { progress } = data;
      if (!isRecord(progress) || typeof progress.id !== "string") return;
      this.#subagentRows(data.parentToolCallId).set(progress.id, { ...progress });
    } else if (channel === "task:subagent:lifecycle") {
      // A child started or settled (`started` → `running`).
      if (typeof data.id !== "string") return;
      const status = data.status === "started" ? "running" : data.status;
      if (status !== "running" && status !== "completed" && status !== "failed" && status !== "aborted") return;
      const rows = this.#subagentRows(data.parentToolCallId);
      const row = rows.get(data.id) ?? { id: data.id, index: data.index, agent: data.agent, task: data.description ?? "" };
      rows.set(data.id, { ...row, status });
    } else {
      return;
    }
    this.#onSubagentFrame(data.parentToolCallId);
  }

  #subagentRows(toolCallId: string): Map<string, Record<string, unknown>> {
    let rows = this.#subagents.get(toolCallId);
    if (!rows) {
      rows = new Map();
      this.#subagents.set(toolCallId, rows);
    }
    return rows;
  }

  /**
   * Folds the bus rows into the task call's latest details and sends it through the tool-progress throttle.
   * A parked background job settles (`async.state` completed/failed) once every child did. Settled or
   * never-started calls are left alone.
   */
  #onSubagentFrame(toolCallId: string): void {
    const base = this.#taskDetails(toolCallId);
    const rows = this.#subagents.get(toolCallId);
    if (!base || !rows) {
      if (!base) this.#subagents.delete(toolCallId);
      return;
    }
    const progress = Array.isArray(base.details.progress) ? base.details.progress.filter(isRecord).map((p) => ({ ...p })) : [];
    for (const row of rows.values()) {
      const at = progress.findIndex((p) => p.id === row.id);
      if (at >= 0) progress[at] = { ...progress[at], ...row };
      else progress.push(row);
    }
    progress.sort((a, b) => (typeof a.index === "number" ? a.index : 0) - (typeof b.index === "number" ? b.index : 0));
    let asyncInfo = base.details.async;
    const terminal = (p: Record<string, unknown>) => p.status === "completed" || p.status === "failed" || p.status === "aborted";
    if (isRecord(asyncInfo) && asyncInfo.state === "running" && progress.length > 0 && progress.every(terminal)) {
      asyncInfo = { ...asyncInfo, state: progress.every((p) => p.status === "completed") ? "completed" : "failed" };
      this.#subagents.delete(toolCallId);
    }
    this.#onToolProgress({
      type: "tool_execution_update",
      toolCallId,
      toolName: "task",
      partialResult: { content: base.content, details: { ...base.details, progress, ...(asyncInfo === undefined ? {} : { async: asyncInfo }) } },
    });
  }

  /**
   * The newest details of a `task` call still in flight: its last progress update, else its parked tool result
   * (`async.state: running`). Undefined once the call settled.
   */
  #taskDetails(toolCallId: string): { content: unknown; details: Record<string, unknown> } | undefined {
    const state = this.#toolProgress.get(toolCallId);
    if (state?.entry && !state.entry.partial) return undefined;
    const latest = state?.latest.partialResult;
    if (isRecord(latest)) return { content: latest.content, details: isRecord(latest.details) ? latest.details : {} };
    const messages = this.#messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role !== "toolResult" || message.toolCallId !== toolCallId) continue;
      const details = isRecord(message.details) ? message.details : {};
      return isRecord(details.async) && details.async.state === "running" ? { content: message.content, details } : undefined;
    }
    // Still running synchronously: its own `tool_execution_update`s carry the progress.
    return undefined;
  }

  // ── Hooks ──────────────────────────────────────────────────────────────────

  #onHook(name: string, event: unknown): void {
    if (!isRecord(event) || typeof event.toolCallId !== "string") return;
    if (name === "tool_approval_requested") {
      this.#approvalRequested(event);
      this.#emitPendingUi();
    } else if (name === "tool_approval_resolved") {
      if (this.#pendingUi.delete(event.toolCallId)) this.#emitPendingUi();
    }
  }

  /**
   * OMP's `ask` tool blocks on a TUI dialog (overlays/ask-dialog.ts) from `tool_execution_start` until its result:
   * shown as a `select` pending UI carrying every question (ask.ts `QuestionItem`), titled by the first. A question
   * without an id (the single-question shape) gets `q<n>` by position. Every ask offers OMP's "Other" free text.
   * Returns whether it changed.
   */
  #askStarted(event: RawSessionEvent): boolean {
    if (event.toolName !== "ask" || typeof event.toolCallId !== "string" || !isRecord(event.args)) return false;
    const args = event.args;
    let questions: PendingQuestion[];
    if (typeof args.html === "string") {
      questions = htmlFormToPendingQuestions(parseHtmlForm(args.html));
    } else {
      const raw = Array.isArray(args.questions) ? args.questions.filter(isRecord) : [args];
      questions = raw.flatMap((question, i): PendingQuestion[] => {
        if (typeof question.question !== "string") return [];
        const options = (Array.isArray(question.options) ? question.options : []).flatMap(askOption);
        const { recommended } = question;
        return [
          {
            id: typeof question.id === "string" && question.id ? question.id : `q${i + 1}`,
            question: question.question,
            ...(typeof question.header === "string" && question.header ? { header: question.header } : {}),
            options,
            ...(typeof question.multi === "boolean" ? { multi: question.multi } : {}),
            ...(typeof recommended === "number" && Number.isInteger(recommended) && recommended >= 0 && recommended < options.length ? { recommended } : {}),
            allowCustom: true,
          },
        ];
      });
    }
    const first = questions[0];
    if (!first) return false;
    const id = askUiId(event.toolCallId);
    const entry: PendingUiEntry = {
      id,
      kind: "select",
      title: first.question,
      ...(questions.length > 1 ? { detail: `${questions.length} questions` } : {}),
      questions,
      answerable: this.canAnswer(),
      backendExpiresAt: null,
    };
    if (JSON.stringify(this.#pendingUi.get(id)) === JSON.stringify(entry)) return false;
    this.#pendingUi.set(id, entry);
    return true;
  }

  /** OMP's approval prompt (hook `tool_approval_requested`); answered only in the terminal. */
  #approvalRequested(event: Record<string, unknown>): void {
    if (typeof event.toolCallId !== "string") return;
    const toolName = typeof event.toolName === "string" && event.toolName ? event.toolName : undefined;
    const reason =
      typeof event.reason === "string" && event.reason
        ? event.reason
        : typeof event.approvalMode === "string" && event.approvalMode
          ? `Approval mode: ${event.approvalMode}`
          : undefined;
    this.#pendingUi.set(event.toolCallId, {
      id: event.toolCallId,
      kind: "tool-approval",
      title: `Approve ${toolName ?? "tool"}?`,
      ...(toolName ? { toolName } : {}),
      ...(reason ? { reason } : {}),
      answerable: false,
      backendExpiresAt: null,
    });
  }

  #emitPendingUi(): void {
    this.#emit({
      ns: "omp.observation",
      kind: "pending-ui",
      logicalSessionId: this.#logicalSessionId,
      hostGeneration: this.hostGeneration,
      entries: [...this.#pendingUi.values()],
    });
  }

  // ── Output ─────────────────────────────────────────────────────────────────

  #appendEntry(entry: TranscriptEntry): void {
    this.#emit({
      ns: "omp.observation",
      kind: "transcript-append",
      logicalSessionId: this.#logicalSessionId,
      hostGeneration: this.hostGeneration,
      entry,
    });
  }

  /** Everything projected while seeding is part of the snapshot, not an event. */
  #emit(body: OmpObservationEvent): void {
    if (!this.#seeding) this.emit(body);
  }

  #clearTimers(): void {
    for (const partial of this.#partials.values()) clearTimeout(partial.timer);
    this.#partials.clear();
    for (const progress of this.#toolProgress.values()) clearTimeout(progress.timer);
    this.#toolProgress.clear();
    this.#subagents.clear();
  }
}

/** Pending-UI id of an `ask` call (approvals use the bare tool call id). */
function askUiId(toolCallId: string): string {
  return `ask:${toolCallId}`;
}

/** One `ask` option as OMP's dialog shows it: a bare label (single-question shape) or `{label, description?, preview?}`. */
function askOption(option: unknown): PendingUiOption[] {
  if (typeof option === "string") return [option];
  if (!isRecord(option) || typeof option.label !== "string") return [];
  return [
    {
      label: option.label,
      ...(typeof option.description === "string" && option.description ? { description: option.description } : {}),
      ...(typeof option.preview === "string" && option.preview ? { preview: option.preview } : {}),
    },
  ];
}

/** The line OMP shows when auto-maintenance ends (event-controller.ts `#handleAutoCompactionEnd`), if any. */
function compactionOutcome(event: RawSessionEvent): { level: "info" | "warning"; text: string } | undefined {
  const action = event.action;
  const errorMessage = typeof event.errorMessage === "string" && event.errorMessage ? event.errorMessage : undefined;
  if (event.aborted === true) {
    const what = action === "handoff" ? "Auto-handoff" : action === "remote" ? "Auto server compaction" : action === "shake" ? "Auto-shake" : action === "snapcompact" ? "Auto-snapcompact" : "Auto context-full maintenance";
    return { level: "info", text: `${what} cancelled` };
  }
  if (action === "shake") {
    if (errorMessage) return { level: "warning", text: errorMessage };
    return event.skipped === true ? undefined : { level: "info", text: "Auto-shake completed" };
  }
  if (event.result !== undefined && event.result !== null) return undefined; // the compaction divider arrives as a message
  if (errorMessage) return { level: "warning", text: errorMessage };
  if (action === "handoff") return { level: "info", text: "Auto-handoff completed" };
  if (event.skipped === true) return undefined;
  if (action === "snapcompact") return { level: "warning", text: "Auto-snapcompact maintenance failed; continuing without maintenance" };
  if (action === "remote") return { level: "warning", text: "Auto server compaction failed; continuing without maintenance" };
  return { level: "warning", text: "Auto context-full maintenance failed; continuing without maintenance" };
}
