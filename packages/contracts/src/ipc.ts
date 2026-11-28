import { z } from "zod";
import { ClientOperationId, HostGeneration, HostId, IpcProtocolVersion, IsoTimestamp, LogicalSessionId } from "./identity";
import { IpcRawEvent, IpcRawSnapshotOk, IpcRawSnapshotRequest } from "./ipc-raw";
import { OmpHostSummary, OmpPromptMode, OmpRunState, OmpTypedCommand, PendingAnswer, QueuedPrompt, SessionFile } from "./omp";

/**
 * Extension ↔ companion bridge (docs/PROTOCOL.md): newline-delimited JSON over a Unix socket the
 * extension listens on. The companion is the client.
 */

/** `~/.omp-mobile/hosts/<hostGeneration>.json`, written by the extension at `session_start`. */
export const HostRegistration = z.strictObject({
  hostId: HostId,
  hostGeneration: HostGeneration,
  pid: z.number().int().positive(),
  /** Absolute path; macOS limits `sun_path` to 104 bytes including the terminator. */
  socketPath: z.string().startsWith("/").max(103),
  ompVersion: z.string().min(1),
  cwd: z.string().min(1),
  startedAt: IsoTimestamp,
});
export type HostRegistration = z.infer<typeof HostRegistration>;

/** Monotonic per-host event number. Metadata only; the phone-facing resume point is a `Cursor`. */
export const IpcSeq = z.number().int().nonnegative();

// Companion → extension

export const IpcHello = z.strictObject({ t: z.literal("ipc.hello"), protocol: z.literal(IpcProtocolVersion) });
export type IpcHello = z.infer<typeof IpcHello>;

/** Starts the raw event stream (`ipc.raw.event`) and `ipc.host` updates on this socket; it ends when the socket closes. */
export const IpcSubscribe = z.strictObject({ t: z.literal("ipc.subscribe") });
export type IpcSubscribe = z.infer<typeof IpcSubscribe>;

export const IpcPrompt = z.strictObject({
  t: z.literal("ipc.prompt"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
  text: z.string().min(1).max(100_000),
  /** `auto`: idle → `session.prompt`, running → steer. */
  mode: OmpPromptMode.default("auto"),
});
export type IpcPrompt = z.infer<typeof IpcPrompt>;

/** Fenced like `ipc.prompt`: rejected with `stale-session` unless `logicalSessionId` is the host's current one. */
export const IpcAbort = z.strictObject({
  t: z.literal("ipc.abort"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
});
export type IpcAbort = z.infer<typeof IpcAbort>;

/**
 * Answer a pending prompt the bridge owns (`interactionId` = the `PendingUiEntry.id`). Fenced like `ipc.abort`.
 * Answered by `ipc.result`: `admitted` once the tool call's end is observed, `rejected` with `interaction-not-pending`
 * or `answer-invalid`, `unknown` with `no-receipt`.
 */
export const IpcAnswer = z.strictObject({
  t: z.literal("ipc.answer"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
  interactionId: z.string().min(1),
  answer: PendingAnswer,
});
export type IpcAnswer = z.infer<typeof IpcAnswer>;

/**
 * Run a typed session command. Fenced like `ipc.abort`. Answered by `ipc.result`: `admitted` when OMP applied it,
 * `rejected` with `command-unsupported` (API absent on this OMP) or `command-failed` (`detail` carries OMP's error).
 */
export const IpcCommand = z.strictObject({
  t: z.literal("ipc.command"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
  command: OmpTypedCommand,
});
export type IpcCommand = z.infer<typeof IpcCommand>;

/**
 * Remove queued user-authored prompts matching `messageId`. Fenced like `ipc.abort`.
 * Answered by `ipc.retire.ok`, or `ipc.result` rejected with `retire-unsupported` / `retire-failed`
 * and an explicit `detail` when the operation is unavailable or fails.
 */
export const IpcRetire = z.strictObject({
  t: z.literal("ipc.retire"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
  messageId: z.string().min(1),
});
export type IpcRetire = z.infer<typeof IpcRetire>;

/** Replace matching queued prompts in place, removing only their recognized hidden companions. */
export const IpcReplace = z.strictObject({
  t: z.literal("ipc.replace"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
  messageId: z.string().min(1),
  text: z.string().min(1).max(100_000).refine((text) => text.length <= 100_000, "text exceeds 100000 UTF-16 units"),
});
export type IpcReplace = z.infer<typeof IpcReplace>;

/** Merge queued text-only user prompts, steering first, into one follow-up without interrupting a run. */
export const IpcDrain = z.strictObject({
  t: z.literal("ipc.drain"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
});
export type IpcDrain = z.infer<typeof IpcDrain>;

/** Remove only still-pending follow-up objects identified by an earlier queue snapshot. Never aborts a turn. */
export const IpcQueueClear = z.strictObject({
  t: z.literal("ipc.queue.clear"),
  clientOperationId: ClientOperationId,
  logicalSessionId: LogicalSessionId,
  ids: z.array(z.string().min(1)),
});
export type IpcQueueClear = z.infer<typeof IpcQueueClear>;

export const IpcQueueClearOk = z.strictObject({
  t: z.literal("ipc.queue.clear.ok"),
  clientOperationId: ClientOperationId,
  removed: z.array(QueuedPrompt),
  remaining: z.array(QueuedPrompt),
  runState: OmpRunState,
});
export type IpcQueueClearOk = z.infer<typeof IpcQueueClearOk>;

/** Start a fresh session in this host (`AgentSession.newSession`); answered by `ipc.result`. */
export const IpcSessionNew = z.strictObject({
  t: z.literal("ipc.session.new"),
  clientOperationId: ClientOperationId,
});
export type IpcSessionNew = z.infer<typeof IpcSessionNew>;

/**
 * Resume a saved session in this host (`AgentSession.switchSession`); answered by `ipc.result`
 * (codes `cwd-mismatch`, `not-found`, `host-busy`).
 */
export const IpcSessionSwitch = z.strictObject({
  t: z.literal("ipc.session.switch"),
  clientOperationId: ClientOperationId,
  sessionFile: SessionFile,
});
export type IpcSessionSwitch = z.infer<typeof IpcSessionSwitch>;

// Extension → companion

/**
 * `host.hostGeneration` must equal the registration file; otherwise the companion deletes it as stale.
 * `bridgeVersion` is `<package version>+<bundle hash>`. `rawProtocol` is the raw layer's version (ipc-raw.ts
 * `RawProtocolVersion`); the companion lists only hosts whose bridge reports the version it speaks. `heartbeatMs`
 * (optional; older bridges omit it) promises an `ipc.host` at least this often while the summary's `runState` is
 * `running`; the companion marks such a host `unresponsiveSince` after three missed beats. Without it a host is
 * never marked.
 */
export const IpcHelloOk = z.strictObject({
  t: z.literal("ipc.hello.ok"),
  protocol: z.literal(IpcProtocolVersion),
  host: OmpHostSummary,
  bridgeVersion: z.string().min(1).optional(),
  rawProtocol: z.number().int().positive().optional(),
  heartbeatMs: z.number().int().positive().optional(),
});
export type IpcHelloOk = z.infer<typeof IpcHelloOk>;

/** Sent whenever host summary fields change (session switch, model, run state), and as the heartbeat while running. */
export const IpcHost = z.strictObject({
  t: z.literal("ipc.host"),
  host: OmpHostSummary,
});
export type IpcHost = z.infer<typeof IpcHost>;

/** Queue retirement facts, not proof that a prompt was delivered. */
export const IpcRetireOk = z.strictObject({
  t: z.literal("ipc.retire.ok"),
  clientOperationId: ClientOperationId,
  /** Matching user-authored prompts removed; companion entries are excluded. */
  retired: z.number().int().nonnegative(),
  /** All entries remaining in both steering and followUp queues after removal. */
  remaining: z.number().int().nonnegative(),
  /** True iff no matching queued prompt was found; not delivery proof. */
  delivered_hint: z.boolean(),
});
export type IpcRetireOk = z.infer<typeof IpcRetireOk>;

/** Queue replacement facts; an absent match is not delivery proof. */
export const IpcReplaceOk = z.strictObject({
  t: z.literal("ipc.replace.ok"),
  clientOperationId: ClientOperationId,
  replaced: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  delivered_hint: z.boolean(),
});
export type IpcReplaceOk = z.infer<typeof IpcReplaceOk>;

/**
 * `admitted` means OMP took the request, not that it completed. `unknown` with code `sent` means the prompt was handed
 * to OMP but showed no receipt (run start, queueing, refusal) within the bridge's window; the companion reports `sent`.
 * Codes: `stale-session` (fenced `logicalSessionId` is not the current one), `slash-command-unsupported` (`/name` is
 * not a host command), `interaction-not-pending` (answer to a prompt that is already settled or unknown),
 * `answer-invalid` (label not among the options, or free text where none is allowed), `no-receipt` (`unknown`: no
 * observed resolution in the bridge's window), `command-unsupported` (OMP lacks the API), `command-failed` (OMP threw).
 * `detail` is a human-readable reason (e.g. OMP's error message).
 */
export const IpcResult = z.strictObject({
  t: z.literal("ipc.result"),
  clientOperationId: ClientOperationId,
  outcome: z.enum(["admitted", "rejected", "unknown"]),
  code: z.string().min(1).optional(),
  detail: z.string().optional(),
});
export type IpcResult = z.infer<typeof IpcResult>;

/** Reply to a frame the extension could not accept; the companion treats it as a protocol failure. */
export const IpcError = z.strictObject({
  t: z.literal("ipc.error"),
  code: z.enum(["invalid-message", "protocol-mismatch"]),
  detail: z.string(),
});
export type IpcError = z.infer<typeof IpcError>;

export const IpcCompanionMessage = z.discriminatedUnion("t", [
  IpcHello,
  IpcRawSnapshotRequest,
  IpcSubscribe,
  IpcPrompt,
  IpcAbort,
  IpcAnswer,
  IpcCommand,
  IpcRetire,
  IpcReplace,
  IpcDrain,
  IpcQueueClear,
  IpcSessionNew,
  IpcSessionSwitch,
]);
export type IpcCompanionMessage = z.infer<typeof IpcCompanionMessage>;

export const IpcExtensionMessage = z.discriminatedUnion("t", [
  IpcHelloOk,
  IpcRawSnapshotOk,
  IpcRawEvent,
  IpcHost,
  IpcResult,
  IpcRetireOk,
  IpcReplaceOk,
  IpcQueueClearOk,
  IpcError,
]);
export type IpcExtensionMessage = z.infer<typeof IpcExtensionMessage>;
