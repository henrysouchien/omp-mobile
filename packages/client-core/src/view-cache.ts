import {
  OmpAgentSnapshot,
  OmpHostSummary,
  OmpRunState,
  PendingUiEntry,
  QueuedPrompt,
  TerminalSummary,
  TranscriptEntry,
  parseWith,
} from "@omp-mobile/contracts";
import { z } from "zod";
import type { ClientState, ObservationState } from "./types";

/**
 * The last known Home lists and conversations, persisted by the platform (`PlatformServices.viewCache`) so
 * a cold launch while the Mac is unreachable shows them, labeled stale, instead of an empty app.
 * Scoped to one paired environment + device; anything else is ignored. Never used for sending: a restored
 * view is stale until its host is listed and snapshotted again, and a host refresh drops unlisted ones.
 */

/** Newest transcript entries kept per conversation; older ones are dropped from the cache only. */
export const VIEW_CACHE_TRANSCRIPT_MAX = 200;

const CachedObservation = z.object({
  host: OmpHostSummary.nullable(),
  logicalSessionId: z.string().nullable(),
  title: z.string().nullable(),
  transcript: z.array(TranscriptEntry),
  agents: z.array(OmpAgentSnapshot),
  runState: OmpRunState,
  pendingUi: z.array(PendingUiEntry),
  queued: z.array(QueuedPrompt),
});

const CachedView = z.object({
  version: z.literal(1),
  baseUrl: z.string(),
  deviceId: z.string(),
  hosts: z.object({ items: z.array(OmpHostSummary), loadedAt: z.number() }),
  terminals: z.object({ items: z.array(TerminalSummary), loadedAt: z.number() }),
  observations: z.record(z.string(), CachedObservation),
});
type CachedView = z.infer<typeof CachedView>;

/** The cacheable part of `state`, or null when there is nothing worth keeping (unpaired, never loaded). */
export function serializeView(state: ClientState): string | null {
  const env = state.environment;
  if (!env?.deviceId || state.hosts.loadedAt === null) return null;
  const observations: CachedView["observations"] = {};
  for (const [gen, o] of Object.entries(state.observations)) {
    // Only views that were loaded; a pending subscribe has nothing to show later.
    if (o.completeness === "unknown" && o.transcript.length === 0) continue;
    observations[gen] = {
      host: o.host,
      logicalSessionId: o.logicalSessionId,
      title: o.title,
      transcript: o.transcript.slice(-VIEW_CACHE_TRANSCRIPT_MAX),
      agents: o.agents,
      runState: o.runState,
      pendingUi: o.pendingUi,
      queued: o.queued,
    };
  }
  const view: CachedView = {
    version: 1,
    baseUrl: env.baseUrl,
    deviceId: env.deviceId,
    hosts: { items: state.hosts.items, loadedAt: state.hosts.loadedAt },
    terminals: { items: state.terminals.items, loadedAt: state.terminals.loadedAt ?? state.hosts.loadedAt },
    observations,
  };
  return JSON.stringify(view);
}

/**
 * Restores a cached view into `state` for the same environment and device: lists keep their original
 * `loadedAt` (so Home says "Last seen …"), and each conversation comes back as a stale settled view.
 * Returns `state` unchanged for a missing, unreadable or foreign cache.
 */
export function restoreView(state: ClientState, raw: string | null): ClientState {
  if (raw === null || !state.environment) return state;
  const parsed = parseWith(CachedView, raw);
  if (!parsed.ok) return state;
  const view = parsed.message;
  if (view.baseUrl !== state.environment.baseUrl || view.deviceId !== state.environment.deviceId) return state;
  const observations: Record<string, ObservationState> = {};
  for (const [gen, o] of Object.entries(view.observations)) {
    observations[gen] = { ...o, completeness: "settled-snapshot", stale: true, cursor: null, error: null };
  }
  return { ...state, hosts: view.hosts, terminals: view.terminals, observations };
}
