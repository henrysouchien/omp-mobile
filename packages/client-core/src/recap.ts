import { IsoTimestamp } from "@omp-mobile/contracts";
import type { ObservationState } from "./types";

export interface RecapFooterFlags {
  /** A local send or another in-flight composition operation not yet reflected by OMP. */
  readonly pendingSend: boolean;
  /** Composition-owned queued work, in addition to the authoritative host/observation queues. */
  readonly queuedWork: boolean;
}

function epochSecond(timestamp: string | undefined): number | null {
  if (timestamp === undefined || !IsoTimestamp.safeParse(timestamp).success) return null;
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? Math.floor(time / 1000) : null;
}

/**
 * Latest persisted context, not a transcript entry or proof of completion. Only a fresh,
 * session-matching observation with a known tail can establish that the recap follows all known content. Journal
 * timestamps have second precision: same-second ordering is ambiguous and therefore hidden.
 * A summary-only event marks completeness live-partial even with a fully known transcript tail;
 * the idle and per-entry guards below distinguish that from work still streaming.
 * This selector owns no cache or invalidation state; newer authoritative content suppresses an
 * older recap even after the main agent returns to idle. Offline composition must supply a stale
 * observation (or null), as with the other live conversation controls.
 */
export function deriveRecapFooter(
  observation: ObservationState | null | undefined,
  flags: RecapFooterFlags,
): string | null {
  if (!observation || flags.pendingSend || flags.queuedWork || observation.stale || observation.error !== null
    || observation.completeness === "unknown" || observation.completeness === "incomplete" || observation.runState !== "idle"
    || observation.pendingUi.length > 0 || observation.queued.length > 0) return null;
  const host = observation.host;
  const recap = host?.latestRecap;
  if (!host || !recap || !host.attached || host.unresponsiveSince !== undefined || host.runState !== "idle"
    || host.awaitingInput === true || (host.agentsRunning ?? 0) > 0 || host.queued.length > 0
    || !observation.logicalSessionId || host.logicalSessionId !== observation.logicalSessionId
    || observation.agents.some((agent) => agent.kind !== "advisor" && (agent.runState === "running" || agent.status === "running"))
    || /^compact/i.test(host.activity?.verb.trim() ?? "") || recap.text.trim().length === 0) return null;
  const recapTime = epochSecond(recap.createdAt);
  if (recapTime === null || observation.transcript.length === 0) return null;
  let newest = -Infinity;
  for (const entry of observation.transcript) {
    if (entry.partial || (entry.kind === "tool"
      && (entry.call.phase === "pending" || entry.call.phase === "running" || entry.call.phase === "partial"))) return null;
    const time = epochSecond(entry.timestamp);
    // An untimed entry could be newer than the recap; never infer its position from array order.
    if (time === null) return null;
    newest = Math.max(newest, time);
  }
  if (host.activity) {
    const time = epochSecond(host.activity.startedAt);
    if (time === null) return null;
    newest = Math.max(newest, time);
  }
  return recapTime > newest ? recap.text : null;
}
