import type {
  Cursor,
  EventBody,
  EventEnvelope,
  OmpAgentSnapshot,
  OmpHostSummary,
  PendingUiEntry,
  Snapshot,
  TranscriptEntry,
} from "@omp-mobile/contracts";
import type { ClientState, HostTerminal, ObservationState } from "./types";

export function emptyObservation(host: OmpHostSummary | null): ObservationState {
  return {
    completeness: "unknown",
    stale: true,
    host,
    logicalSessionId: host?.logicalSessionId ?? null,
    title: null,
    transcript: [],
    agents: [],
    runState: host?.runState ?? "unknown",
    pendingUi: [],
    queued: host?.queued ?? [],
    cursor: null,
    error: null,
  };
}

/** `app.snapshot` replaces the whole projection; the view is fresh again. */
export function reduceSnapshot(prev: ObservationState, msg: Snapshot): ObservationState {
  let state: ObservationState = {
    ...prev,
    transcript: [],
    agents: [],
    pendingUi: [],
    queued: [],
    title: null,
  };
  for (const body of msg.bodies) state = applyBody(state, body).state;
  return { ...state, completeness: msg.completeness, stale: false, error: null, cursor: msg.cursor };
}

export interface EventOutcome {
  state: ObservationState;
  /** The client must drop this subscription's view and resubscribe for a fresh snapshot. */
  resnapshot: boolean;
}

/**
 * Applies one `app.event`. Envelopes at or before the current cursor are duplicates and are ignored, so a
 * snapshot followed by overlapping deltas yields the same projection with no repeated records.
 */
export function reduceEvent(prev: ObservationState, msg: EventEnvelope): EventOutcome {
  if (isAtOrBefore(msg.cursor, prev.cursor)) return { state: prev, resnapshot: false };
  const outcome = applyBody({ ...prev, cursor: msg.cursor }, msg.body);
  if (outcome.resnapshot) return outcome;
  return { state: { ...outcome.state, completeness: msg.completeness }, resnapshot: false };
}

/**
 * Applies a run of `app.event`s in order as one transition (the caller commits only the result), stopping at the
 * first that asks for a resnapshot: later deltas would be dropped until the fresh snapshot anyway.
 */
export function reduceEvents(prev: ObservationState, msgs: readonly EventEnvelope[]): EventOutcome {
  let state = prev;
  for (const msg of msgs) {
    const outcome = reduceEvent(state, msg);
    if (outcome.resnapshot) return outcome;
    state = outcome.state;
  }
  return { state, resnapshot: false };
}

/** Disconnect / resync: keep the last view for display but flag it as not authoritative. */
export function markStale(prev: ObservationState): ObservationState {
  return prev.stale ? prev : { ...prev, stale: true };
}

const staleUi = new WeakMap<PendingUiEntry[], PendingUiEntry[]>();

/**
 * The pending interactions to render, with `answerable` as the phone may act on it: a stale view (offline,
 * resyncing, restored from the view cache) is only the last known one, so none of its entries is answerable.
 * Referentially stable per `pendingUi` array, so it is safe in a store selector.
 */
export function answerablePendingUi(observation: ObservationState): PendingUiEntry[] {
  const entries = observation.pendingUi;
  if (!observation.stale || !entries.some((e) => e.answerable)) return entries;
  let locked = staleUi.get(entries);
  if (!locked) {
    locked = entries.map((e) => (e.answerable ? { ...e, answerable: false } : e));
    staleUi.set(entries, locked);
  }
  return locked;
}

function applyBody(state: ObservationState, body: EventBody): EventOutcome {
  const generation = state.host?.hostGeneration ?? state.cursor?.generation ?? null;
  switch (body.ns) {
    case "omp.conversation":
      return {
        state: {
          ...state,
          host: state.host && state.host.logicalSessionId !== body.logicalSessionId
            ? { ...state.host, logicalSessionId: body.logicalSessionId, runState: body.runState }
            : state.host,
          logicalSessionId: body.logicalSessionId,
          title: body.title ?? null,
          runState: body.runState,
          agents: body.agents,
          transcript: body.transcript,
          pendingUi: body.pendingUi,
          queued: body.queued,
        },
        resnapshot: false,
      };
    case "omp.host":
      // A rename (`/rename`, auto-title) reaches the phone only on the host tick; the header follows it live.
      return {
        state: {
          ...state,
          host: body,
          title: body.sessionName ?? state.title,
          logicalSessionId: state.logicalSessionId ?? body.logicalSessionId,
        },
        resnapshot: false,
      };
    case "omp.agent":
      return { state: { ...state, agents: upsertAgent(state.agents, body) }, resnapshot: false };
    case "omp.subagent-transcript":
    case "omp.subagent-transcript-status":
      return { state, resnapshot: false };
    case "omp.observation":
      break;
  }

  // Never apply another host incarnation's events to this projection.
  if (generation !== null && body.hostGeneration !== generation) return { state, resnapshot: false };

  switch (body.kind) {
    case "transcript-append":
      if (state.logicalSessionId !== null && body.logicalSessionId !== state.logicalSessionId) {
        return { state: switchedSession(state, body.logicalSessionId), resnapshot: true };
      }
      return { state: { ...state, transcript: upsertEntry(state.transcript, body.entry) }, resnapshot: false };
    case "agent-roster":
      return { state: { ...state, agents: body.agents }, resnapshot: false };
    case "run-state":
      if (state.logicalSessionId !== null && body.logicalSessionId !== state.logicalSessionId) {
        return { state: switchedSession(state, body.logicalSessionId), resnapshot: true };
      }
      return {
        state: {
          ...state,
          runState: body.runState,
          host: state.host ? { ...state.host, runState: body.runState } : null,
        },
        resnapshot: false,
      };
    case "pending-ui":
      if (state.logicalSessionId !== null && body.logicalSessionId !== state.logicalSessionId) {
        return { state: switchedSession(state, body.logicalSessionId), resnapshot: true };
      }
      return { state: { ...state, pendingUi: body.entries }, resnapshot: false };
    case "queue-changed":
      if (state.logicalSessionId !== null && body.logicalSessionId !== state.logicalSessionId) {
        return { state: switchedSession(state, body.logicalSessionId), resnapshot: true };
      }
      return {
        state: { ...state, queued: body.queued, host: state.host ? { ...state.host, queued: body.queued } : null },
        resnapshot: false,
      };
    case "session-switched":
      return { state: switchedSession(state, body.logicalSessionId), resnapshot: true };
    case "incomplete":
      return { state: { ...state, completeness: "incomplete" }, resnapshot: true };
  }
}

/** The previous session's records never leak into the new one; the view is incomplete until resnapshot. */
function switchedSession(state: ObservationState, logicalSessionId: string): ObservationState {
  const next = beginSessionChange(state);
  return { ...next, logicalSessionId, host: next.host ? { ...next.host, logicalSessionId } : null };
}

/**
 * The host accepted a new/switched session but the new id is not known yet: drop the old session's records and
 * mark the view incomplete. The logical session id stays, so prompts fenced to it are rejected until resnapshot.
 */
export function beginSessionChange(state: ObservationState): ObservationState {
  return {
    ...state,
    host: state.host ? { ...state.host, queued: [] } : null,
    title: null,
    transcript: [],
    agents: [],
    pendingUi: [],
    queued: [],
    runState: "unknown",
    completeness: "incomplete",
  };
}

/**
 * The listed tmux session hosting this OMP TUI: the host's `tmux.sessionId` (`$N`) is the companion's
 * `terminalId`. The terminal must be `owner: "omp"`, which the companion only sets for sessions on the host's
 * tmux server, so a `$N` from another server never maps. Null when the host is unknown, not in tmux, or its
 * session is not in `terminals.items`.
 */
export function hostTerminalFor(state: ClientState, hostGeneration: string): HostTerminal | null {
  const host =
    state.observations[hostGeneration]?.host ?? state.hosts.items.find((h) => h.hostGeneration === hostGeneration);
  const sessionId = host?.tmux?.sessionId;
  if (!sessionId) return null;
  const terminal = state.terminals.items.find((t) => t.terminalId === sessionId && t.owner === "omp");
  return terminal ? { terminalId: terminal.terminalId, generation: terminal.generation } : null;
}

/** A new entry appends; an entry with a known id (a streaming partial) is replaced in place. */
export function upsertEntry(entries: TranscriptEntry[], entry: TranscriptEntry): TranscriptEntry[] {
  const index = entries.findIndex((e) => e.id === entry.id);
  if (index === -1) return [...entries, entry];
  const next = entries.slice();
  next[index] = entry;
  return next;
}

function upsertAgent(agents: OmpAgentSnapshot[], agent: OmpAgentSnapshot): OmpAgentSnapshot[] {
  const index = agents.findIndex((a) => a.agentId === agent.agentId);
  if (index === -1) return [...agents, agent];
  const next = agents.slice();
  next[index] = agent;
  return next;
}

const integer = /^\d+$/;

/** True when `cursor` does not advance past `current` (same scope/generation, integer positions). */
function isAtOrBefore(cursor: Cursor, current: Cursor | null): boolean {
  if (!current || current.scope !== cursor.scope || current.generation !== cursor.generation) return false;
  if (!integer.test(cursor.position) || !integer.test(current.position)) return false;
  return BigInt(cursor.position) <= BigInt(current.position);
}
