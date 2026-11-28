import type { Cursor, EventEnvelope, OmpSubagentTranscriptTarget, Snapshot } from "@omp-mobile/contracts";
import type { SubagentObservationState } from "./types";

/** Ordered tuples avoid ambiguous separators, dotted-name splitting and collisions between roots. */
export function subagentTranscriptKey(target: OmpSubagentTranscriptTarget): string {
  const { cwd, rootSessionFile, rootLogicalSessionId } = target.root;
  return JSON.stringify([cwd, rootSessionFile, rootLogicalSessionId, target.agentPath]);
}

export function emptySubagentObservation(target: OmpSubagentTranscriptTarget, observationId: string): SubagentObservationState {
  return { target, observationId, snapshot: null, stale: true, status: null, cursor: null, attachmentId: null };
}

/** A new subscription fences late frames while keeping the last readable view on screen. */
export function beginSubagentObservation(prev: SubagentObservationState, observationId: string): SubagentObservationState {
  return { ...prev, observationId, stale: true, status: null, cursor: null, attachmentId: null };
}

export function markSubagentStale(prev: SubagentObservationState): SubagentObservationState {
  return prev.stale ? prev : { ...prev, stale: true };
}

function advances(prev: SubagentObservationState, cursor: Cursor, attachmentId: string): boolean {
  if (cursor.scope !== "omp.subagent-transcript" || cursor.retention !== "file-snapshot-replace" || !/^\d+$/.test(cursor.position)) return false;
  if (prev.attachmentId !== null && prev.attachmentId !== attachmentId) return false;
  if (prev.cursor === null) return true;
  return prev.cursor.generation === cursor.generation && BigInt(cursor.position) > BigInt(prev.cursor.position);
}

/** Every update replaces the bounded file view. A snapshot never implies that execution completed. */
export function reduceSubagentSnapshot(prev: SubagentObservationState, msg: Snapshot): SubagentObservationState {
  if (!advances(prev, msg.cursor, msg.attachmentId)) return prev;
  const body = msg.bodies.find((body) => body.ns === "omp.subagent-transcript");
  if (!body || body.ns !== "omp.subagent-transcript" || body.observationId !== prev.observationId ||
    subagentTranscriptKey(body.target) !== subagentTranscriptKey(prev.target)) return prev;
  return {
    ...prev,
    snapshot: body,
    stale: body.availability === "unavailable",
    status: null,
    cursor: msg.cursor,
    attachmentId: msg.attachmentId,
  };
}

/** Source errors preserve the full last snapshot, including session context for file links. */
export function reduceSubagentStatus(prev: SubagentObservationState, msg: EventEnvelope): SubagentObservationState {
  const body = msg.body;
  if (body.ns !== "omp.subagent-transcript-status" || body.observationId !== prev.observationId ||
    !advances(prev, msg.cursor, msg.attachmentId)) return prev;
  return {
    ...prev,
    stale: true,
    status: { state: body.state, code: body.code, ...(body.detail === undefined ? {} : { detail: body.detail }) },
    cursor: msg.cursor,
    attachmentId: msg.attachmentId,
  };
}
