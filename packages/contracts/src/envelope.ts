import { z } from "zod";
import { AppSchemaVersion, AttachmentId, ClientOperationId, Cursor, Scope } from "./identity";
import {
  OmpAgentSnapshot, OmpConversationSnapshot, OmpHostSummary, OmpObservationEvent,
  OmpSubagentTranscriptSnapshot, OmpSubagentTranscriptStatus,
} from "./omp";

/**
 * Only observed stages are reported. `sent` is not a receipt; `unknown` disables automatic retry.
 * Nothing here claims persisted/settled unless the host proves it.
 */
export const RequestOutcome = z.enum(["sent", "accepted", "rejected", "unknown"]);
export type RequestOutcome = z.infer<typeof RequestOutcome>;

/** A stream that ended without an authoritative terminal event is `incomplete`/`unknown`, never success. */
export const ObservationCompleteness = z.enum(["settled-snapshot", "live-partial", "incomplete", "unknown"]);
export type ObservationCompleteness = z.infer<typeof ObservationCompleteness>;

/** Every body carries its own `ns`; unknown namespaces are rejected rather than passed through. */
export const EventBody = z.discriminatedUnion("ns", [
  OmpObservationEvent,
  OmpConversationSnapshot,
  OmpAgentSnapshot,
  OmpHostSummary,
  OmpSubagentTranscriptSnapshot,
  OmpSubagentTranscriptStatus,
]);
export type EventBody = z.infer<typeof EventBody>;

export const EventEnvelope = z.strictObject({
  t: z.literal("app.event"),
  schemaVersion: AppSchemaVersion,
  scope: Scope,
  attachmentId: AttachmentId,
  cursor: Cursor,
  completeness: ObservationCompleteness,
  body: EventBody,
}).superRefine((event, ctx) => {
  const child = event.body.ns === "omp.subagent-transcript-status" || event.body.ns === "omp.subagent-transcript";
  if (event.cursor.scope === "omp.subagent-transcript") {
    if (event.body.ns !== "omp.subagent-transcript-status") {
      ctx.addIssue({ code: "custom", message: "child events carry only transcript status", path: ["body", "ns"] });
    }
    if (event.cursor.retention !== "file-snapshot-replace" || !/^\d+$/.test(event.cursor.position)) {
      ctx.addIssue({ code: "custom", message: "child cursor requires a monotonic integer file-snapshot-replace position", path: ["cursor"] });
    }
  } else if (child) {
    ctx.addIssue({ code: "custom", message: "child bodies require a child transcript cursor", path: ["cursor", "scope"] });
  }
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

export const Snapshot = z.strictObject({
  t: z.literal("app.snapshot"),
  schemaVersion: AppSchemaVersion,
  scope: Scope,
  attachmentId: AttachmentId,
  cursor: Cursor,
  completeness: ObservationCompleteness,
  replacesCursor: Cursor.optional(),
  bodies: z.array(EventBody),
}).superRefine((snapshot, ctx) => {
  const child = snapshot.bodies.some((body) => body.ns === "omp.subagent-transcript" || body.ns === "omp.subagent-transcript-status");
  if (snapshot.cursor.scope === "omp.subagent-transcript") {
    if (snapshot.bodies.length !== 1 || snapshot.bodies[0]?.ns !== "omp.subagent-transcript") {
      ctx.addIssue({ code: "custom", message: "child snapshots carry exactly one replacement transcript", path: ["bodies"] });
    }
    if (snapshot.cursor.retention !== "file-snapshot-replace" || !/^\d+$/.test(snapshot.cursor.position)) {
      ctx.addIssue({ code: "custom", message: "child cursor requires a monotonic integer file-snapshot-replace position", path: ["cursor"] });
    }
  } else if (child) {
    ctx.addIssue({ code: "custom", message: "child bodies require a child transcript cursor", path: ["cursor", "scope"] });
  }
});
export type Snapshot = z.infer<typeof Snapshot>;

export const ResyncRequired = z.strictObject({
  t: z.literal("app.resync-required"),
  scope: Scope,
  cursor: Cursor,
  reason: z.enum(["cursor-invalid", "generation-changed", "gap"]),
});
export type ResyncRequired = z.infer<typeof ResyncRequired>;

/** Well-known rejection codes; adapters may add namespaced codes. */
export const RequestResultCode = {
  capabilityUnsupported: "capability-unsupported",
  forbidden: "forbidden",
  staleGeneration: "stale-generation",
  notFound: "not-found",
  invalidMessage: "invalid-message",
  hostUnavailable: "host-unavailable",
  /** `omp.session.switch`: the session file belongs to another cwd than the host's. */
  cwdMismatch: "cwd-mismatch",
  /** `omp.session.new`/`switch`: the host is running and cannot change session now. */
  hostBusy: "host-busy",
  /** `omp.answer`: the prompt is no longer pending (answered in the terminal, cancelled, or unknown id). */
  interactionNotPending: "interaction-not-pending",
  /** `omp.answer`: a label is not among the options, or free text was sent where none is allowed. */
  answerInvalid: "answer-invalid",
  /** `omp.command`: this OMP does not expose the API the command needs. */
  commandUnsupported: "command-unsupported",
  /** `omp.command`: OMP threw while applying the command; `detail` carries its message. */
  commandFailed: "command-failed",
} as const;

export const RequestResult = z.strictObject({
  t: z.literal("request.result"),
  clientOperationId: ClientOperationId,
  /** The host/terminal generation the request was fenced to; null when it addressed none (e.g. create, invalid). */
  targetGeneration: z.string().min(1).nullable(),
  outcome: RequestOutcome,
  code: z.string().min(1).optional(),
  detail: z.string().optional(),
});
export type RequestResult = z.infer<typeof RequestResult>;
