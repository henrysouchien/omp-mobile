import { z } from "zod";
import { CapabilitiesManifest } from "./capabilities";
import {
  AgentId,
  ClientOperationId,
  HostGeneration,
  HostId,
  IsoTimestamp,
  LogicalSessionId,
  Scope,
  rejectDuplicateKeys,
} from "./identity";
import { TranscriptEntry } from "./transcript";

/** Observed run state only; never infer success from a stream ending. */
export const OmpRunState = z.enum(["unknown", "idle", "running"]);
export type OmpRunState = z.infer<typeof OmpRunState>;

export const OmpAgentSnapshot = z
  .strictObject({
    ns: z.literal("omp.agent"),
    agentId: AgentId,
    parentAgentId: AgentId.nullable(),
    logicalSessionId: LogicalSessionId,
    role: z.enum(["root", "child", "unknown"]),
    label: z.string().optional(),
    /** Agent definition a subagent runs (e.g. `sonic`, `task`); omitted for the main agent or when unknown. */
    agentType: z.string().optional(),
    /** Model the agent last resolved to, when OMP recorded it. */
    model: z.string().optional(),
    runState: OmpRunState,
    /**
     * OMP registry kind (additive: older bridges omit it). `advisor` is a read-only parked peer that watches the
     * main agent; it is never messageable.
     */
    kind: z.enum(["main", "sub", "advisor"]).optional(),
    /** OMP hub status; `runState` collapses parked/aborted to idle. */
    status: z.enum(["running", "idle", "parked", "aborted"]).optional(),
    /** Tool the agent is executing now, as OMP's hub shows it. */
    currentTool: z.string().optional(),
    /** One-line preview of that tool's arguments (or its `i` intent). */
    currentToolArgs: z.string().optional(),
    /** Time spent on the current run. */
    elapsedMs: z.number().nonnegative().optional(),
    /** The agent's task on one line, as OMP's agent hub shows it: the task's description, else its assignment, else its activity. */
    task: z.string().optional(),
  })
  .superRefine((agent, ctx) => {
    if (agent.parentAgentId === agent.agentId) {
      ctx.addIssue({ code: "custom", message: "agent cannot be its own parent", path: ["parentAgentId"] });
    }
  });
export type OmpAgentSnapshot = z.infer<typeof OmpAgentSnapshot>;

/** One choice of a pending prompt; `preview` is OMP's optional preview text for the option. */
export const PendingUiOption = z.union([
  z.string(),
  z.strictObject({ label: z.string(), description: z.string().optional(), preview: z.string().optional() }),
]);
export type PendingUiOption = z.infer<typeof PendingUiOption>;

/** One question of an OMP `ask` call, carried whole so the phone can render and answer it. */
export const PendingQuestion = z.strictObject({
  /** OMP's ask question id (unique per ask call); synthesized `q1`… by the projector when OMP gave none. */
  id: z.string().min(1),
  question: z.string(),
  header: z.string().optional(),
  /**
   * Form text that belongs to this question (ADR-002, OMP `fieldContexts`): the paragraphs, lists, tables and code
   * the agent put around it, as plain text with a blank line between parts. HTML-form asks only.
   */
  context: z.string().min(1).optional(),
  options: z.array(PendingUiOption),
  multi: z.boolean().optional(),
  /** 0-based index into `options`. */
  recommended: z.number().int().nonnegative().optional(),
  /** OMP's "Other" free-text choice (always offered by `ask`). */
  allowCustom: z.boolean(),
});
export type PendingQuestion = z.infer<typeof PendingQuestion>;

/**
 * A prompt OMP is waiting on locally (select/confirm/input/tool approval). Ids: `ask:<toolCallId>` for asks, the bare
 * `toolCallId` for approvals. `answerable` is true only when the host advertises `omp.answer-ui` as supported and the
 * entry is a `select` ask carrying `questions`; everything else is display-only. OMP prompts carry no deadline, so
 * none is invented.
 */
export const PendingUiEntry = z
  .strictObject({
    id: z.string().min(1),
    kind: z.enum(["select", "confirm", "input", "tool-approval"]),
    title: z.string(),
    detail: z.string().optional(),
    options: z.array(PendingUiOption).optional(),
    /** Every question of a `select` ask, in OMP's order. */
    questions: z.array(PendingQuestion).min(1).optional(),
    /** Tool approvals: the tool OMP asks to run. */
    toolName: z.string().optional(),
    /** Tool approvals: OMP's reason / approval-mode text. */
    reason: z.string().optional(),
    answerable: z.boolean(),
    backendExpiresAt: z.null(),
  })
  .superRefine((entry, ctx) => {
    if (entry.answerable && (entry.kind !== "select" || entry.questions === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "only a select entry with questions can be answerable",
        path: ["answerable"],
      });
    }
    if (entry.questions) rejectDuplicateKeys(entry.questions, (q) => q.id, ctx, ["questions"], "question id");
  });
export type PendingUiEntry = z.infer<typeof PendingUiEntry>;

/**
 * The phone's answer to a pending prompt. `select` answers every question of the ask at once: `selected` holds option
 * labels (empty only together with `customInput`, OMP's "Other" text); `note` is OMP's optional note. `cancel` is
 * OMP's user cancel: it aborts the turn like Esc in the terminal.
 */
export const PendingAnswer = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("select"),
      answers: z
        .array(
          z
            .strictObject({
              questionId: z.string().min(1),
              selected: z.array(z.string()),
              customInput: z.string().optional(),
              note: z.string().optional(),
            })
            .superRefine((answer, ctx) => {
              if (answer.selected.length === 0 && !answer.customInput) {
                ctx.addIssue({
                  code: "custom",
                  message: "an answer needs a selected option or custom input",
                  path: ["selected"],
                });
              }
            }),
        )
        .min(1),
    })
    .superRefine((answer, ctx) => {
      rejectDuplicateKeys(answer.answers, (a) => a.questionId, ctx, ["answers"], "question id");
    }),
  z.strictObject({ kind: z.literal("cancel") }),
]);
export type PendingAnswer = z.infer<typeof PendingAnswer>;

/** A slash command OMP registered beyond its builtins (`pi.getCommands()`), which `omp.prompt` may send as `/<name> …`. */
export const OmpHostCommand = z.strictObject({
  name: z.string().min(1),
  description: z.string().optional(),
  source: z.enum(["extension", "custom", "mcp", "file"]),
});
export type OmpHostCommand = z.infer<typeof OmpHostCommand>;

/** Thinking levels a phone may request with `omp.command` `thinking`; the bridge validates them against OMP. */
export const OmpThinkingLevel = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]);
export type OmpThinkingLevel = z.infer<typeof OmpThinkingLevel>;

/** One model OMP can switch to; `id` is a spec string OMP's `/model` accepts. */
export const OmpHostModel = z.strictObject({
  id: z.string(),
  label: z.string().optional(),
  provider: z.string().optional(),
});
export type OmpHostModel = z.infer<typeof OmpHostModel>;

/** Typed session commands (the slash commands the phone drives through structured UI). */
export const OmpTypedCommand = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("rename"), name: z.string().min(1).max(200) }),
  z.strictObject({ op: z.literal("thinking"), level: OmpThinkingLevel }),
  z.strictObject({ op: z.literal("serviceTier"), tier: z.enum(["fast", "slow", "default"]) }),
  z.strictObject({ op: z.literal("compact"), instructions: z.string().max(4000).optional() }),
  z.strictObject({ op: z.literal("model"), model: z.string().min(1) }),
  z.strictObject({ op: z.literal("followUpMode"), mode: z.enum(["all", "one-at-a-time"]) }),
]);
export type OmpTypedCommand = z.infer<typeof OmpTypedCommand>;

/** Absolute path of an OMP session JSONL file (`~/.omp/agent/sessions/<encoded-cwd>/…jsonl`). */
export const SessionFile = z.string().startsWith("/");

/** Captured parent identity; observing a child never follows a host's later session switch. */
export const OmpSubagentTranscriptRoot = z.strictObject({
  cwd: z.string().startsWith("/"),
  rootSessionFile: SessionFile,
  rootLogicalSessionId: LogicalSessionId,
});
export type OmpSubagentTranscriptRoot = z.infer<typeof OmpSubagentTranscriptRoot>;

/** One complete filename stem per filesystem level. Dots inside task names are not separators. */
export const OmpSubagentTranscriptTarget = z.strictObject({
  root: OmpSubagentTranscriptRoot,
  agentPath: z.array(z.string().min(1).refine(
    (stem) => stem !== "." && stem !== ".." && !/[/\\\0]/.test(stem),
    "agent path must contain complete filename stems, not paths",
  )).min(1),
});
export type OmpSubagentTranscriptTarget = z.infer<typeof OmpSubagentTranscriptTarget>;

export const OmpSubagentTranscriptAvailability = z.enum(["ready", "pending", "unavailable"]);
export type OmpSubagentTranscriptAvailability = z.infer<typeof OmpSubagentTranscriptAvailability>;

export const OmpSubagentTranscriptDescriptor = z.strictObject({
  target: OmpSubagentTranscriptTarget,
  agentId: AgentId,
  parentAgentId: AgentId.nullable(),
  logicalSessionId: LogicalSessionId.nullable(),
  availability: OmpSubagentTranscriptAvailability,
});
export type OmpSubagentTranscriptDescriptor = z.infer<typeof OmpSubagentTranscriptDescriptor>;

/** Recursive metadata only; source authorization and reserved artifact checks belong to the companion. */
export const OmpSubagentTranscriptListResponse = z.strictObject({
  root: OmpSubagentTranscriptRoot,
  transcripts: z.array(OmpSubagentTranscriptDescriptor),
}).superRefine((body, ctx) => {
  rejectDuplicateKeys(body.transcripts, (item) => JSON.stringify(item.target.agentPath), ctx, ["transcripts"], "agent path");
  body.transcripts.forEach((item, index) => {
    const root = item.target.root;
    if (root.cwd !== body.root.cwd || root.rootSessionFile !== body.root.rootSessionFile ||
      root.rootLogicalSessionId !== body.root.rootLogicalSessionId) {
      ctx.addIssue({ code: "custom", message: "descriptor must belong to the listed root", path: ["transcripts", index, "target", "root"] });
    }
  });
});
export type OmpSubagentTranscriptListResponse = z.infer<typeof OmpSubagentTranscriptListResponse>;

/** Bounded replacement file view, not a token stream or evidence of execution completion. */
export const OmpSubagentTranscriptSnapshot = z.strictObject({
  ns: z.literal("omp.subagent-transcript"),
  observationId: ClientOperationId,
  target: OmpSubagentTranscriptTarget,
  logicalSessionId: LogicalSessionId.nullable(),
  sessionFile: SessionFile.nullable(),
  runState: OmpRunState,
  availability: OmpSubagentTranscriptAvailability,
  transcript: z.array(TranscriptEntry),
  truncatedBefore: z.number().int().nonnegative(),
  updateGranularity: z.literal("persisted-message"),
}).superRefine((snapshot, ctx) => {
  rejectDuplicateKeys(snapshot.transcript, (entry) => entry.id, ctx, ["transcript"], "transcript id");
});
export type OmpSubagentTranscriptSnapshot = z.infer<typeof OmpSubagentTranscriptSnapshot>;

export const OmpSubagentTranscriptStatusCode = z.enum([
  "not-found", "forbidden", "stale-root", "corrupt-source", "source-too-large", "read-failed",
]);
export type OmpSubagentTranscriptStatusCode = z.infer<typeof OmpSubagentTranscriptStatusCode>;

/** An established source failed; retain the last view until a later valid snapshot clears this status. */
export const OmpSubagentTranscriptStatus = z.strictObject({
  ns: z.literal("omp.subagent-transcript-status"),
  observationId: ClientOperationId,
  state: z.enum(["unavailable", "incomplete"]),
  code: OmpSubagentTranscriptStatusCode,
  detail: z.string().max(1000).optional(),
});
export type OmpSubagentTranscriptStatus = z.infer<typeof OmpSubagentTranscriptStatus>;

export const OmpSubagentTranscriptSubscribe = z.strictObject({
  t: z.literal("omp.subagent-transcript.subscribe"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  observationId: ClientOperationId,
  target: OmpSubagentTranscriptTarget,
});
export type OmpSubagentTranscriptSubscribe = z.infer<typeof OmpSubagentTranscriptSubscribe>;

/** Releases file observation only; never cancels, revives or prompts the child. */
export const OmpSubagentTranscriptUnsubscribe = z.strictObject({
  t: z.literal("omp.subagent-transcript.unsubscribe"),
  clientOperationId: ClientOperationId,
  observationId: ClientOperationId,
});
export type OmpSubagentTranscriptUnsubscribe = z.infer<typeof OmpSubagentTranscriptUnsubscribe>;

/** A prompt OMP queued behind the current run: Enter-while-running = `steer`, Ctrl+Q/Ctrl+Enter = `followUp`. */
export const QueuedPrompt = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["steer", "followUp"]),
  text: z.string(),
  /** Native message timestamp; omitted when the runtime did not record one. */
  queuedAt: IsoTimestamp.optional(),
});
export type QueuedPrompt = z.infer<typeof QueuedPrompt>;

/** Full queue, oldest first. Omitted by older producers, hence the empty default. */
const QueuedPrompts = z.array(QueuedPrompt).default([]);

/**
 * The sole in-flight tool call a running host is blocked on, when it is a barrier (`wait` or `task`; `gate` comes only
 * from bridges that predate its removal). `startedAt` is when the bridge saw `tool_execution_start`. Null while the
 * host is idle, runs other or concurrent tools, or its bridge predates the field (hence the null default).
 */
export const BlockedSince = z.strictObject({
  toolCallId: z.string().min(1),
  tool: z.string().min(1),
  kind: z.enum(["wait", "task", "gate"]),
  startedAt: IsoTimestamp,
});
export type BlockedSince = z.infer<typeof BlockedSince>;

/** The tmux pane an OMP host runs in (ids are tmux's own `$N` / `%N`). */
export const OmpTmuxLocation = z.strictObject({
  socketPath: z.string().min(1),
  sessionId: z.string().regex(/^\$\d+$/, "tmux session id must look like $N"),
  paneId: z.string().regex(/^%\d+$/, "tmux pane id must look like %N"),
});
export type OmpTmuxLocation = z.infer<typeof OmpTmuxLocation>;

/** Prompt delivery: `auto` = plain prompt when idle, steer when running (the TUI's Enter). */
export const OmpPromptMode = z.enum(["auto", "steer", "followUp"]);
export type OmpPromptMode = z.infer<typeof OmpPromptMode>;

export const OmpConversationSnapshot = z
  .strictObject({
    ns: z.literal("omp.conversation"),
    logicalSessionId: LogicalSessionId,
    hostGeneration: HostGeneration,
    title: z.string().optional(),
    runState: OmpRunState,
    agents: z.array(OmpAgentSnapshot),
    /** Newest entries only; ids keep their full-history positions. */
    transcript: z.array(TranscriptEntry),
    /** Older entries the producer omitted before `transcript[0]`. Omitted by pre-cap producers. */
    truncatedBefore: z.number().int().nonnegative().default(0),
    pendingUi: z.array(PendingUiEntry),
    queued: QueuedPrompts,
  })
  .superRefine((snapshot, ctx) => {
    rejectDuplicateKeys(snapshot.agents, (a) => a.agentId, ctx, ["agents"], "agentId");
    rejectDuplicateKeys(snapshot.transcript, (e) => e.id, ctx, ["transcript"], "transcript id");
    rejectDuplicateKeys(snapshot.pendingUi, (p) => p.id, ctx, ["pendingUi"], "pending ui id");
    rejectDuplicateKeys(snapshot.queued, (q) => q.id, ctx, ["queued"], "queued prompt id");
  });
export type OmpConversationSnapshot = z.infer<typeof OmpConversationSnapshot>;

/** OMP's persisted side-channel recap; text remains plain, original journal content. */
export const OmpSessionRecap = z.strictObject({
  // Absolute end assertion also rejects trailing line terminators, unlike `$`.
  id: z.string().regex(/^[1-9][0-9]*(?![\s\S])/),
  text: z.string().refine((text) => text.trim().length > 0, "Recap text must not be blank"),
  createdAt: IsoTimestamp,
});
export type OmpSessionRecap = z.infer<typeof OmpSessionRecap>;

/** One live OMP runtime as seen through the extension bridge; used for discovery lists. */
export const OmpHostSummary = z
  .strictObject({
    ns: z.literal("omp.host"),
    hostId: HostId,
    hostGeneration: HostGeneration,
    pid: z.number().int().positive(),
    ompVersion: z.string().min(1),
    cwd: z.string().min(1),
    startedAt: IsoTimestamp,
    /** Whether the companion currently holds a live bridge connection to this host. */
    attached: z.boolean(),
    logicalSessionId: LogicalSessionId,
    sessionName: z.string().optional(),
    /** Companion enrichment: absent when unavailable; null when no persisted recap exists for this session. */
    latestRecap: OmpSessionRecap.nullable().optional(),
    /** Companion-sampled mtime of the current session JSONL, not heartbeat or message-arrival time. */
    sessionUpdatedAt: IsoTimestamp.optional(),
    model: z.string().optional(),
    runState: OmpRunState,
    /** Observed agent_start until terminal agent_end, independent of loader activity. */
    turnStartedAt: IsoTimestamp.optional(),
    /**
     * Subagents running now, as OMP's status-line agents badge counts them (registry agents of kind `sub` with
     * status `running`). A background subagent can run while the main agent is idle; OMP still shows the session as
     * working then. `runState` stays the main agent's (it decides prompt vs steer). Additive: older bridges omit it.
     */
    agentsRunning: z.number().int().nonnegative().optional(),
    /** OMP's thinking level for the current model; omitted when the model has no thinking or it is unknown. */
    thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]).optional(),
    /** OMP `getContextUsage()`: tokens in context, the model's window when known, and the percent used (0–100). */
    context: z
      .strictObject({
        tokens: z.number().nonnegative(),
        window: z.number().positive().optional(),
        percent: z.number().min(0).max(100).optional(),
      })
      .optional(),
    /** Session cost so far in US dollars, when OMP tracks it. */
    costUsd: z.number().nonnegative().optional(),
    /** The cwd's git branch and whether the worktree has changes. */
    git: z.strictObject({ branch: z.string().min(1), dirty: z.boolean() }).optional(),
    /**
     * What OMP's working loader says while running: the tool's intent, `Retrying (n/m)`, `Compacting…`.
     * `startedAt` is when the current turn started.
     */
    activity: z.strictObject({ verb: z.string().min(1), startedAt: IsoTimestamp.optional() }).optional(),
    /**
     * OMP is blocked on a prompt the companion projected (ask/select/confirm/input/tool approval), so Home can say so
     * without observing the host. Omitted when unknown.
     */
    awaitingInput: z.boolean().optional(),
    /**
     * Companion-set: the host is running, its bridge promised a heartbeat (`ipc.hello.ok` `heartbeatMs`), and nothing
     * has arrived for three beats — OMP is suspended or its event loop is wedged. The value is when the companion last
     * heard from the bridge. Cleared by the next frame; never set for idle hosts or bridges without a heartbeat.
     * The run state and activity are then only the last reported ones; operations are still forwarded (OMP may resume).
     */
    unresponsiveSince: IsoTimestamp.optional(),
    /** What the extension on this host can do; unqualified operations are `unsupported` with a reason. */
    capabilities: CapabilitiesManifest,
    /** The tmux pane hosting this OMP TUI; null when it is not running inside tmux (or unknown). */
    tmux: OmpTmuxLocation.nullable().default(null),
    /** The JSONL backing the current logical session; null for in-memory (`--no-session`) or unknown. */
    sessionFile: SessionFile.nullable().default(null),
    /** Set while a running host is blocked on one wait-class tool call; null otherwise and from older bridges. */
    blocked_since: BlockedSince.nullable().default(null),
    queued: QueuedPrompts,
    /** True only when snapshot-id follow-up clearing is supported; absent on older bridges. */
    queueClearSupported: z.boolean().optional(),
    /** Non-builtin slash commands OMP registered (`pi.getCommands()`); empty when the bridge does not know. */
    commands: z.array(OmpHostCommand).default([]),
    /** Thinking levels OMP accepts for the current model; empty when unknown. */
    thinkingLevels: z.array(OmpThinkingLevel).default([]),
  })
  .superRefine((host, ctx) => {
    rejectDuplicateKeys(host.queued, (q) => q.id, ctx, ["queued"], "queued prompt id");
  });
export type OmpHostSummary = z.infer<typeof OmpHostSummary>;

export const OmpTranscriptAppend = z.strictObject({
  ns: z.literal("omp.observation"),
  /** A new entry, or the replacement of a partial entry with the same id. */
  kind: z.literal("transcript-append"),
  logicalSessionId: LogicalSessionId,
  hostGeneration: HostGeneration,
  entry: TranscriptEntry,
});
export type OmpTranscriptAppend = z.infer<typeof OmpTranscriptAppend>;

export const OmpAgentRoster = z
  .strictObject({
    ns: z.literal("omp.observation"),
    kind: z.literal("agent-roster"),
    hostGeneration: HostGeneration,
    agents: z.array(OmpAgentSnapshot),
  })
  .superRefine((roster, ctx) => {
    rejectDuplicateKeys(roster.agents, (a) => a.agentId, ctx, ["agents"], "agentId");
  });
export type OmpAgentRoster = z.infer<typeof OmpAgentRoster>;

export const OmpRunStateChanged = z.strictObject({
  ns: z.literal("omp.observation"),
  kind: z.literal("run-state"),
  logicalSessionId: LogicalSessionId,
  hostGeneration: HostGeneration,
  runState: OmpRunState,
});
export type OmpRunStateChanged = z.infer<typeof OmpRunStateChanged>;

/** The host moved to another logical session; clients must resnapshot. */
export const OmpSessionSwitched = z.strictObject({
  ns: z.literal("omp.observation"),
  kind: z.literal("session-switched"),
  logicalSessionId: LogicalSessionId,
  previousLogicalSessionId: LogicalSessionId.nullable(),
  hostGeneration: HostGeneration,
});
export type OmpSessionSwitched = z.infer<typeof OmpSessionSwitched>;

/** Full replacement of the open pending-UI list. */
export const OmpPendingUiChanged = z
  .strictObject({
    ns: z.literal("omp.observation"),
    kind: z.literal("pending-ui"),
    logicalSessionId: LogicalSessionId,
    hostGeneration: HostGeneration,
    entries: z.array(PendingUiEntry),
  })
  .superRefine((event, ctx) => {
    rejectDuplicateKeys(event.entries, (p) => p.id, ctx, ["entries"], "pending ui id");
  });
export type OmpPendingUiChanged = z.infer<typeof OmpPendingUiChanged>;

/** The observation stream lost data; the client's view is not authoritative until it resnapshots. */
export const OmpObservationIncomplete = z.strictObject({
  ns: z.literal("omp.observation"),
  kind: z.literal("incomplete"),
  hostGeneration: HostGeneration,
  reason: z.string().min(1),
});
export type OmpObservationIncomplete = z.infer<typeof OmpObservationIncomplete>;

/** Full replacement of the queued steer/follow-up list. */
export const OmpQueueChanged = z
  .strictObject({
    ns: z.literal("omp.observation"),
    kind: z.literal("queue-changed"),
    logicalSessionId: LogicalSessionId,
    hostGeneration: HostGeneration,
    queued: z.array(QueuedPrompt),
  })
  .superRefine((event, ctx) => {
    rejectDuplicateKeys(event.queued, (q) => q.id, ctx, ["queued"], "queued prompt id");
  });
export type OmpQueueChanged = z.infer<typeof OmpQueueChanged>;

export const OmpObservationEvent = z.discriminatedUnion("kind", [
  OmpTranscriptAppend,
  OmpAgentRoster,
  OmpRunStateChanged,
  OmpSessionSwitched,
  OmpPendingUiChanged,
  OmpQueueChanged,
  OmpObservationIncomplete,
]);
export type OmpObservationEvent = z.infer<typeof OmpObservationEvent>;

/** Read-only subscription. Closing it never cancels execution. */
export const OmpSubscribe = z.strictObject({
  t: z.literal("omp.subscribe"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
  logicalSessionId: LogicalSessionId.optional(),
});
export type OmpSubscribe = z.infer<typeof OmpSubscribe>;

/** Ends one observation subscription on this socket without closing it. Never cancels execution. */
export const OmpUnsubscribe = z.strictObject({
  t: z.literal("omp.unsubscribe"),
  clientOperationId: ClientOperationId,
  hostGeneration: HostGeneration,
});
export type OmpUnsubscribe = z.infer<typeof OmpUnsubscribe>;

/**
 * Submit a prompt to the live session. Fenced by host generation and logical session so a stale
 * phone view cannot land text in a different session. `mode` defaults to `auto` (idle → plain prompt,
 * running → steer, like the TUI's Enter). A companion/host without the matching capability
 * (`omp.prompt`, `omp.prompt.steer`, `omp.prompt.followUp`) answers `rejected`, code `capability-unsupported`.
 */
export const OmpPromptRequest = z.strictObject({
  t: z.literal("omp.prompt"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
  logicalSessionId: LogicalSessionId,
  text: z.string().min(1).max(100_000),
  mode: OmpPromptMode.default("auto"),
});
export type OmpPromptRequest = z.infer<typeof OmpPromptRequest>;

/** Stop signal for the current run (D2). `accepted` is not proof that the run ended. */
export const OmpAbortRequest = z.strictObject({
  t: z.literal("omp.abort"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
  logicalSessionId: LogicalSessionId,
});
export type OmpAbortRequest = z.infer<typeof OmpAbortRequest>;

/**
 * Answer a pending prompt (`interactionId` = its `PendingUiEntry.id`), gated by `omp.answer-ui`. Answered by
 * `request.result`: `accepted` once OMP closed the prompt with the answer; `rejected` with `interaction-not-pending`
 * (already answered in the terminal, cancelled, or unknown id), `answer-invalid` (a label not among the options, or
 * free text where none is allowed), `stale-generation`, `capability-unsupported`; `unknown` when no receipt came.
 * The entry leaves `pendingUi` only through the observed `pending-ui` event.
 */
export const OmpAnswerRequest = z.strictObject({
  t: z.literal("omp.answer"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
  logicalSessionId: LogicalSessionId,
  interactionId: z.string().min(1),
  answer: PendingAnswer,
});
export type OmpAnswerRequest = z.infer<typeof OmpAnswerRequest>;

/**
 * Run a typed session command (rename, thinking level, service tier, compact, model), gated by `omp.command`.
 * Answered by `request.result`: `accepted` when OMP applied it; `rejected` with `command-unsupported` (this OMP lacks
 * the API), `command-failed` (OMP threw; `detail` carries its message), `stale-generation`, `capability-unsupported`.
 */
export const OmpCommandRequest = z.strictObject({
  t: z.literal("omp.command"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
  logicalSessionId: LogicalSessionId,
  command: OmpTypedCommand,
});
export type OmpCommandRequest = z.infer<typeof OmpCommandRequest>;

/**
 * Start a fresh session in the host's cwd (`AgentSession.newSession`). The host generation is kept; the
 * change is observed as `session-switched`. Answered by `request.result` (`accepted`|`rejected`|`unknown`;
 * codes `host-busy`, `stale-generation`, `capability-unsupported`).
 */
export const OmpSessionNew = z.strictObject({
  t: z.literal("omp.session.new"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
});
export type OmpSessionNew = z.infer<typeof OmpSessionNew>;

/**
 * Resume a saved session in the running host (`AgentSession.switchSession`). Answered by `request.result`;
 * codes `cwd-mismatch` (file belongs to another project), `not-found`, `host-busy`.
 */
export const OmpSessionSwitch = z.strictObject({
  t: z.literal("omp.session.switch"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  hostGeneration: HostGeneration,
  sessionFile: SessionFile,
});
export type OmpSessionSwitch = z.infer<typeof OmpSessionSwitch>;
