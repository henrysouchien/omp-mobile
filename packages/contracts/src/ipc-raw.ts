import { z } from "zod";
import { IsoTimestamp, LogicalSessionId } from "./identity";
import { BlockedSince, OmpAgentSnapshot, OmpHostCommand, OmpHostModel, OmpRunState, OmpThinkingLevel, QueuedPrompt } from "./omp";

/**
 * Raw bridge layer (docs/PROTOCOL.md "Raw bridge frames"). The bridge is a thin data pump: it forwards OMP's
 * own data (session messages, AgentSession events, bus frames, hook events) and the companion projects it into the
 * phone contract (`TranscriptEntry`, `OmpObservationEvent`). Bridges reload only when OMP restarts, so this layer is
 * ADDITIVE-ONLY: new fields and new event kinds may be added, nothing is renamed, removed or narrowed. Envelopes are
 * strict; OMP payloads are loose objects the companion reads defensively.
 *
 * OMP payloads are JSON-safe clones: strings longer than {@link RAW_STRING_MAX} keep their head and tail around a
 * `…[N chars elided]…` marker, image blocks lose their bytes (`{ type: "image", mimeType, size }`), functions and
 * cycles are dropped.
 */

/** `rawProtocol` a bridge advertises in `ipc.hello.ok`; bumped only if the raw layer ever breaks additivity. */
export const RawProtocolVersion = 1 as const;
/** Longest string a raw clone carries in full. */
export const RAW_STRING_MAX = 64 * 1024;

/** One OMP `AgentMessage` (`role` plus whatever OMP recorded). */
export const RawMessage = z.looseObject({ role: z.string() });
export type RawMessage = z.infer<typeof RawMessage>;

/** One OMP `AgentSessionEvent` (`type` plus its payload). */
export const RawSessionEvent = z.looseObject({ type: z.string().min(1) });
export type RawSessionEvent = z.infer<typeof RawSessionEvent>;

/** One OMP event-bus frame the bridge forwards (`task:subagent:progress`, `task:subagent:lifecycle`). */
export const RawBusFrame = z.strictObject({ channel: z.string().min(1), data: z.unknown() });
export type RawBusFrame = z.infer<typeof RawBusFrame>;

/** An open tool approval: OMP's raw `tool_approval_requested` hook event. */
export const RawToolApproval = z.looseObject({ toolCallId: z.string().min(1) });
export type RawToolApproval = z.infer<typeof RawToolApproval>;

/** Companion → extension: the host's raw state; answered by `ipc.raw.snapshot.ok`. */
export const IpcRawSnapshotRequest = z.strictObject({ t: z.literal("ipc.raw.snapshot") });
export type IpcRawSnapshotRequest = z.infer<typeof IpcRawSnapshotRequest>;

/**
 * The host's raw state after event `seq`. `messages` are `session.messages[start…]` (the newest ones; `start` > 0
 * when older messages were left out to bound the frame); positions are absolute, so `messages[i]` is message
 * `start + i`. `streamMessage` is the assistant message still streaming (not yet in `session.messages`).
 */
export const IpcRawSnapshotOk = z.strictObject({
  t: z.literal("ipc.raw.snapshot.ok"),
  seq: z.number().int().nonnegative(),
  logicalSessionId: LogicalSessionId,
  sessionName: z.string().optional(),
  runState: OmpRunState,
  turnStartedAt: IsoTimestamp.optional(),
  start: z.number().int().nonnegative(),
  messages: z.array(RawMessage),
  streamMessage: RawMessage.nullable(),
  /** Latest raw `tool_execution_start`/`tool_execution_update` of each tool call still reporting. */
  tools: z.array(RawSessionEvent),
  /** Latest raw subagent bus frame per (parent tool call, child, channel), oldest first. */
  bus: z.array(RawBusFrame),
  approvals: z.array(RawToolApproval),
  agents: z.array(OmpAgentSnapshot),
  queued: z.array(QueuedPrompt),
  /** Missing on older bridges; callers must require true before clearing. */
  queueClearSupported: z.boolean().optional(),
  /** The wait-class tool call a running host is blocked on (see `OmpHostSummary`); null when none and from older bridges. */
  blocked_since: BlockedSince.nullable().default(null),
  /** Non-builtin slash commands (`pi.getCommands()`). Omitted by older bridges, hence the empty default. */
  commands: z.array(OmpHostCommand).default([]),
  /** Models OMP can switch to; empty when the bridge cannot enumerate them. */
  models: z.array(OmpHostModel).default([]),
  /** Thinking levels OMP accepts for the current model; empty when unknown. */
  thinkingLevels: z.array(OmpThinkingLevel).default([]),
});
export type IpcRawSnapshotOk = z.infer<typeof IpcRawSnapshotOk>;

/**
 * An AgentSession event. `index` is the absolute position of `event.message` in `session.messages` for
 * `message_update` (where the streaming message will land) and `message_end`. `message_update`s are coalesced per
 * message (latest wins, at most {@link RAW_COALESCE_PER_SECOND} a second, without `assistantMessageEvent`) and so
 * are `tool_execution_update`s per tool call; a coalesced event is always flushed before any later event.
 */
export const RawSessionBody = z.strictObject({
  kind: z.literal("session"),
  event: RawSessionEvent,
  index: z.number().int().nonnegative().optional(),
});

/** Messages OMP appended without a `message_end` (e.g. `!cmd` runs), at absolute positions `start…`. */
export const RawMessagesBody = z.strictObject({
  kind: z.literal("messages"),
  start: z.number().int().nonnegative(),
  messages: z.array(RawMessage),
});

export const RawBusBody = z.strictObject({ kind: z.literal("bus"), channel: z.string().min(1), data: z.unknown() });

/** An OMP extension hook event the bridge forwards (`tool_approval_requested`, `tool_approval_resolved`). */
export const RawHookBody = z.strictObject({ kind: z.literal("hook"), name: z.string().min(1), event: z.unknown() });

/**
 * Message positions are no longer valid (compaction, session switch/branch/tree, rewritten history): the companion
 * drops its copy and takes a new `ipc.raw.snapshot`. `logicalSessionId` is the host's session after the change.
 */
export const RawResetBody = z.strictObject({
  kind: z.literal("reset"),
  reason: z.string().min(1),
  logicalSessionId: LogicalSessionId,
  previousLogicalSessionId: LogicalSessionId.optional(),
});

/** Full replacement of the agent roster (bridge-owned: registry refs, children, persisted subagents). */
export const RawRosterBody = z.strictObject({ kind: z.literal("roster"), agents: z.array(OmpAgentSnapshot) });

/** Full replacement of OMP's queued steer/follow-up list. */
export const RawQueueBody = z.strictObject({ kind: z.literal("queue"), queued: z.array(QueuedPrompt) });

/** Full replacement of the host's command/model/thinking-level lists (sent on a command refresh or plugin reload). */
export const RawCommandsBody = z.strictObject({
  kind: z.literal("commands"),
  commands: z.array(OmpHostCommand),
  models: z.array(OmpHostModel),
  thinkingLevels: z.array(OmpThinkingLevel),
});

export const RawEventBody = z.discriminatedUnion("kind", [
  RawSessionBody,
  RawMessagesBody,
  RawBusBody,
  RawHookBody,
  RawResetBody,
  RawRosterBody,
  RawQueueBody,
  RawCommandsBody,
]);
export type RawEventBody = z.infer<typeof RawEventBody>;

/** Extension → companion, once subscribed (`ipc.subscribe`): one raw event; `seq` is contiguous per socket. */
export const IpcRawEvent = z.strictObject({
  t: z.literal("ipc.raw.event"),
  seq: z.number().int().positive(),
  body: RawEventBody,
});
export type IpcRawEvent = z.infer<typeof IpcRawEvent>;

/** Coalescing bound for `message_update` / `tool_execution_update` (see {@link RawSessionBody}). */
export const RAW_COALESCE_PER_SECOND = 20;
