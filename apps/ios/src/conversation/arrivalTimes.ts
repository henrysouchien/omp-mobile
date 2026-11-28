import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";

import type { Client, ObservationState } from "@omp-mobile/client-core";

/**
 * Device-observed arrival times for transcript entries, per host generation and logical session.
 *
 * The fallback for entries without OMP's own `timestamp` (bridges older than the timestamp contract, untimed
 * messages): the time shown is then when this phone first saw the entry arrive live. Entries that arrive
 * inside a snapshot (opening the conversation, reconnecting, a session switch) are recorded as `null`: when
 * they were written is unknown, so no time is shown for them. Kept for the app process, so reopening a
 * conversation keeps the times this phone saw. Arrival also drives the fade-in of fresh rows. Entry ids
 * (`m<index>`) repeat across a host's sessions, so each session has its own map.
 */
const arrivalsBySession = new Map<string, Map<string, number | null>>();

function sessionKey(hostGeneration: string, logicalSessionId: string | null): string {
  return `${hostGeneration}\u0000${logicalSessionId ?? ""}`;
}

function timesFor(hostGeneration: string, logicalSessionId: string | null): Map<string, number | null> {
  const key = sessionKey(hostGeneration, logicalSessionId);
  let map = arrivalsBySession.get(key);
  if (!map) {
    map = new Map();
    arrivalsBySession.set(key, map);
  }
  return map;
}

function record(times: Map<string, number | null>, observation: ObservationState, at: number | null): void {
  for (const entry of observation.transcript) {
    if (!times.has(entry.id)) times.set(entry.id, at);
  }
}

/**
 * Arrival time (ms since epoch) per entry id of the host's current session, or `null` when it came in a
 * snapshot. Store updates are recorded synchronously, before React re-renders the transcript that contains them.
 */
export function useArrivalTimes(client: Client, hostGeneration: string): ReadonlyMap<string, number | null> {
  const logicalSessionId = useSyncExternalStore(
    client.store.subscribe,
    () => client.store.getState().observations[hostGeneration]?.logicalSessionId ?? null,
  );
  const times = useMemo(() => timesFor(hostGeneration, logicalSessionId), [hostGeneration, logicalSessionId]);

  useLayoutEffect(() => {
    let previous = client.store.getState().observations[hostGeneration];
    // Whatever is already shown was not watched arriving.
    if (previous) record(timesFor(hostGeneration, previous.logicalSessionId), previous, null);
    return client.store.subscribe((state) => {
      const observation = state.observations[hostGeneration];
      if (observation === previous) return;
      if (observation) {
        // A fresh view of the same session that grows was appended to live; a stale, new or switched view is
        // being replaced by a snapshot.
        const live = previous && !previous.stale && previous.logicalSessionId === observation.logicalSessionId;
        record(timesFor(hostGeneration, observation.logicalSessionId), observation, live ? Date.now() : null);
      }
      previous = observation;
    });
  }, [client, hostGeneration]);

  return times;
}
