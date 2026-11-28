import {
  type ClientMessage,
  CompanionRoutes,
  type EventEnvelope,
  FileListResponse,
  FileReadResponse,
  type Handshake,
  HostModelsResponse,
  HostsResponse,
  LaunchRequest,
  LaunchResponse,
  MeResponse,
  type OmpHostSummary,
  OmpSubagentTranscriptListResponse,
  OmpSubagentTranscriptRoot,
  PairRequest,
  PairResponseCore,
  probeAppProtocol,
  ProjectSessionsResponse,
  ProjectsResponse,
  parseWith,
  type RequestResult,
  RequestResultCode,
  RevokeResponse,
  type Scope,
  type ServerMessage,
  TerminalsResponse,
  TerminalSummary,
  TerminateResponse,
  UsageResponse,
} from "@omp-mobile/contracts";
import type { z } from "zod";
import { clearCredentials, type Credentials, loadCredentials, normalizeBaseUrl, saveCredentials } from "./credentials";
import { APP_OUTDATED, ClientError, COMPANION_OUTDATED, isAuthFailure, PROTOCOL_MISMATCH } from "./errors";
import { httpRequest } from "./http";
import { WireReader } from "./wire";
import {
  beginSessionChange,
  emptyObservation,
  hostTerminalFor,
  markStale,
  reduceEvent,
  reduceEvents,
  reduceSnapshot,
} from "./observation";
import { type Preflight, SocketOwner } from "./socket";
import { createStore } from "./store";
import { SubagentSubscriptions } from "./subagent-subscriptions";
import { restoreView, serializeView } from "./view-cache";
import { TerminalRegistry } from "./terminal";
import type {
  Client,
  ClientState,
  Grants,
  ObservationState,
  PendingRequestKind,
  PlatformServices,
  TerminalAttachment,
  TerminalAttachOptions,
} from "./types";

interface Subscription {
  refs: number;
  /** clientOperationId of the live `omp.subscribe`, null when none is on the wire. */
  operationId: string | null;
  /** Deltas are ignored until the snapshot for the current subscription arrives. */
  awaitingSnapshot: boolean;
  /** The server ended it for good (host gone, forbidden); only a new observe() restarts it. */
  ended: boolean;
  /** Deltas received while the app is away from the foreground, committed (or discarded) on return. */
  held: EventEnvelope[];
}

interface InFlight {
  kind: PendingRequestKind;
  targetGeneration: string | null;
  /** Runs synchronously with the result, before any later frame is processed. */
  onResult?(result: RequestResult): void;
  resolve(result: RequestResult): void;
}

function initialState(credentialsLoaded: boolean): ClientState {
  return {
    connection: { kind: "unpaired" },
    credentialsLoaded,
    environment: null,
    hosts: { items: [], loadedAt: null },
    terminals: { items: [], loadedAt: null },
    projects: { items: [], loadedAt: null },
    observations: {},
    subagentObservations: {},
    pendingRequests: {},
  };
}

/** Longest the persisted view lags the live one. */
const VIEW_SAVE_MS = 1_000;

/**
 * Away from the foreground at least this long, the app returns to a fresh snapshot instead of the deltas it missed.
 * iOS suspends a backgrounded app within seconds while the companion keeps streaming into the socket; on
 * resume that backlog arrives frame by frame, before and after the `active` notification, and applying it replayed
 * the missed stream for about a second. Shorter absences keep the socket live: their few held deltas are committed
 * in one state change. It is also the longest deltas are held while the socket keeps delivering them: past it the
 * next delta resnapshots without waiting for the return, so a lost `active` notification cannot freeze the view.
 */
const FOREGROUND_RESNAPSHOT_MS = 2_000;

/**
 * Maps a platform app state (React Native `AppState`) to the client's foreground flag. Only `background` is away:
 * `inactive` (Control Center, notification shade, an incoming call, the share sheet) keeps the socket foreground
 * and deltas applying live.
 */
export function isForegroundAppState(state: string): boolean {
  return state !== "background";
}

/**
 * Shares one request among overlapping callers: while a run is pending, every call returns that run's promise
 * instead of starting another (Home polls faster than a slow link answers). `reset` forgets the pending run, so the
 * next call starts its own. `run` must not reject.
 */
function singleFlight(run: () => Promise<void>): { (): Promise<void>; reset(): void } {
  let pending: Promise<void> | null = null;
  const start = (): Promise<void> => {
    if (pending) return pending;
    const flight: Promise<void> = run().finally(() => {
      if (pending === flight) pending = null;
    });
    pending = flight;
    return flight;
  };
  return Object.assign(start, {
    reset() {
      pending = null;
    },
  });
}

/** Which side is behind when the companion's app-protocol number differs from this build's; null when it is the same or unreadable. */
function versionMismatch(companionProtocol: unknown): typeof APP_OUTDATED | typeof COMPANION_OUTDATED | null {
  const probe = probeAppProtocol(companionProtocol);
  return probe === "peer-newer" ? APP_OUTDATED : probe === "peer-older" ? COMPANION_OUTDATED : null;
}

function versionMismatchText(code: typeof APP_OUTDATED | typeof COMPANION_OUTDATED): string {
  return code === APP_OUTDATED
    ? "the companion speaks a newer protocol than this app: update the app"
    : "the companion speaks an older protocol than this app: update the companion on the Mac";
}

/** Instantiate once per app process; it is the only owner of the companion connection. */
export function createClient(services: PlatformServices): Client {
  const store = createStore<ClientState>(initialState(false));
  const random = services.random ?? Math.random;
  // Every HTTP body and socket frame from the companion is read through this one reader.
  const reader = new WireReader((event, detail) => services.log?.(event, detail));
  let creds: Credentials | null = null;
  /** Set while the companion is known to speak another app-protocol version; every action waits on it. */
  let versionGate: typeof APP_OUTDATED | typeof COMPANION_OUTDATED | null = null;
  let grants: Grants = { ompObserve: true, terminal: false };
  let counter = 0;
  const subs = new Map<string, Subscription>();
  const inFlight = new Map<string, InFlight>();
  /** Start of the current held-delta window; restarted by a resnapshot while still backgrounded. */
  let awaySince: number | null = null;
  /** Actual background entry, unaffected by frames queued around resume. */
  let backgroundSince: number | null = null;

  const update = (fn: (s: ClientState) => ClientState) => store.setState(fn);

  // Last known view, persisted while paired: written at most once per VIEW_SAVE_MS after the lists
  // or conversations change, restored when stored credentials load.
  const viewCache = services.viewCache;
  const timers = services.timers ?? { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as number) };
  let viewSaveTimer: unknown = null;
  let savedView: Pick<ClientState, "hosts" | "terminals" | "observations"> | null = null;
  if (viewCache) {
    store.subscribe((s) => {
      if (viewSaveTimer !== null || !s.credentialsLoaded) return;
      if (savedView && s.hosts === savedView.hosts && s.terminals === savedView.terminals && s.observations === savedView.observations) return;
      viewSaveTimer = timers.setTimeout(() => {
        viewSaveTimer = null;
        const current = store.getState();
        savedView = current;
        const json = serializeView(current);
        if (json !== null) viewCache.save(json);
      }, VIEW_SAVE_MS);
    });
  }
  const clearViewCache = () => {
    if (viewSaveTimer !== null) timers.clearTimeout(viewSaveTimer);
    viewSaveTimer = null;
    savedView = null;
    viewCache?.clear();
  };
  const setObservation = (gen: string, fn: (o: ObservationState) => ObservationState) =>
    update((s) => {
      const current = s.observations[gen];
      if (!current) return s;
      const next = fn(current);
      return next === current ? s : { ...s, observations: { ...s.observations, [gen]: next } };
    });

  const nextOperationId = (): string => {
    counter += 1;
    const device = (creds?.deviceId ?? "unpaired").slice(0, 80);
    const nonce = Math.floor(random() * 0x100000000).toString(36);
    return `${device}-${counter}-${nonce}`;
  };

  const scope = (): Scope | null =>
    creds ? { product: "omp", environment: creds.baseUrl, principal: creds.deviceId } : null;

  const authed = async <S extends z.ZodType>(
    method: "GET" | "POST",
    path: string,
    schema: S,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<z.output<S>> => {
    if (!creds) throw new ClientError("client.unpaired", "no paired companion");
    // A known version mismatch stops every action, not just the socket. Ask again first: the other side may have
    // been updated since, and then the connection comes back by itself.
    if (versionGate !== null) {
      const again = await preflight(new AbortController().signal);
      if (versionGate !== null) throw new ClientError(versionGate, versionMismatchText(versionGate));
      if (again === "ok" && !socket.isRunning) void socket.start().catch(() => {});
    }
    try {
      const result = await httpRequest(services.fetch, creds, method, path, schema, body, { timers: services.timers, timeoutMs, reader });
      // The companion is reachable again: don't sit out the rest of the socket's backoff.
      socket.retryNow();
      return result;
    } catch (error) {
      if (isAuthFailure(error)) markRevoked();
      throw error;
    }
  };

  const markRevoked = () => {
    socket.stop("revoked");
    subagents.clear();
    update((s) => ({ ...s, connection: { kind: "revoked" } }));
  };

  const addPending = (id: string, kind: PendingRequestKind, targetGeneration: string | null) =>
    update((s) => ({
      ...s,
      pendingRequests: { ...s.pendingRequests, [id]: { kind, startedAt: services.now(), targetGeneration } },
    }));

  const removePending = (id: string) =>
    update((s) => {
      if (!(id in s.pendingRequests)) return s;
      const { [id]: _removed, ...rest } = s.pendingRequests;
      return { ...s, pendingRequests: rest };
    });

  const settle = (result: RequestResult): boolean => {
    const entry = inFlight.get(result.clientOperationId);
    if (!entry) return false;
    inFlight.delete(result.clientOperationId);
    removePending(result.clientOperationId);
    entry.onResult?.(result);
    entry.resolve(result);
    return true;
  };

  /** Sends a request answered by `request.result`. Never retried: a drop mid-flight yields `unknown`. */
  const sendRequest = (
    kind: PendingRequestKind,
    targetGeneration: string,
    build: (id: string, scope: Scope) => ClientMessage,
    onResult?: (result: RequestResult) => void,
  ): Promise<RequestResult> => {
    const id = nextOperationId();
    const rejected = (code: string, detail: string): RequestResult => ({
      t: "request.result",
      clientOperationId: id,
      targetGeneration,
      outcome: "rejected",
      code,
      detail,
    });
    const currentScope = scope();
    if (!currentScope || !socket.isReady) {
      return Promise.resolve(rejected("client.not-connected", "not connected; nothing was sent"));
    }
    let message: ClientMessage;
    try {
      message = build(id, currentScope);
      socket.send(message);
    } catch (error) {
      const code = error instanceof ClientError ? error.code : RequestResultCode.invalidMessage;
      return Promise.resolve(rejected(code, error instanceof Error ? error.message : String(error)));
    }
    return new Promise<RequestResult>((resolve) => {
      inFlight.set(id, { kind, targetGeneration, onResult, resolve });
      addPending(id, kind, targetGeneration);
    });
  };

  /** The observed (else listed) logical session of a host, for requests fenced to it. */
  const knownSessionId = (gen: string): string | null | undefined => {
    const state = store.getState();
    return (
      state.observations[gen]?.logicalSessionId ??
      state.hosts.items.find((h) => h.hostGeneration === gen)?.logicalSessionId
    );
  };

  /** Throws inside a `sendRequest` build, so an unknown session is rejected locally and nothing is sent. */
  const requireSession = (sessionId: string | null | undefined): string => {
    if (!sessionId) throw new ClientError("client.unknown-session", "no known logical session for this host");
    return sessionId;
  };

  /** new/switch session: once accepted, the observed view is the old session's; clear it and resnapshot. */
  const sessionChangeRequest = (
    kind: "session-new" | "session-switch",
    gen: string,
    build: (id: string, scope: Scope) => ClientMessage,
  ): Promise<RequestResult> =>
    sendRequest(kind, gen, build, (result) => {
      if (result.outcome !== "accepted") return;
      const sub = subs.get(gen);
      if (!sub || sub.ended) return;
      setObservation(gen, beginSessionChange);
      sendSubscribe(gen, true);
    });

  const sendSubscribe = (gen: string, unsubscribeFirst: boolean) => {
    const sub = subs.get(gen);
    const currentScope = scope();
    if (!sub || !currentScope || !socket.isReady) return;
    if (unsubscribeFirst && sub.operationId !== null) {
      socket.send({ t: "omp.unsubscribe", clientOperationId: nextOperationId(), hostGeneration: gen });
    }
    sub.operationId = nextOperationId();
    sub.awaitingSnapshot = true;
    sub.ended = false;
    sub.held = [];
    socket.send({ t: "omp.subscribe", clientOperationId: sub.operationId, scope: currentScope, hostGeneration: gen });
  };

  const endSubscription = (gen: string, reason: string) => {
    const sub = subs.get(gen);
    if (!sub) return;
    sub.ended = true;
    sub.operationId = null;
    sub.awaitingSnapshot = false;
    sub.held = [];
    setObservation(gen, (o) => ({ ...o, stale: true, completeness: "unknown", error: reason }));
  };

  /** Back after a short blip: every held delta lands in one state change, never as a visible replay. */
  const commitHeld = () => {
    const next = new Map<string, ObservationState>();
    const resnapshot: string[] = [];
    const observations = store.getState().observations;
    for (const [gen, sub] of subs) {
      if (sub.held.length === 0) continue;
      const held = sub.held;
      sub.held = [];
      const current = observations[gen];
      if (!current) continue;
      const outcome = reduceEvents(current, held);
      if (outcome.state !== current) next.set(gen, outcome.state);
      if (outcome.resnapshot) resnapshot.push(gen);
    }
    if (next.size > 0) update((s) => ({ ...s, observations: { ...s.observations, ...Object.fromEntries(next) } }));
    for (const gen of resnapshot) sendSubscribe(gen, true);
  };

  /**
   * Back after a real absence: the held deltas, and the rest of the socket's backlog still to arrive, are dropped
   * (the subscription awaits its snapshot) and the fresh snapshot replaces the last view in one step. Until then
   * the view is the last one, flagged stale.
   */
  const resnapshotAll = () => {
    // Everything on screen is the view from before the absence: flag it stale at once (working timers and Stop
    // require a live view), then fetch fresh snapshots for the subscriptions that are not already awaiting one.
    update((s) => {
      const observations = { ...s.observations };
      for (const [gen, sub] of subs) {
        const o = observations[gen];
        if (o && !sub.ended) observations[gen] = markStale(o);
      }
      return { ...s, observations };
    });
    for (const [gen, sub] of subs) {
      if (sub.ended || sub.awaitingSnapshot) continue;
      sendSubscribe(gen, true);
    }
    subagents.resume();
  };

  const preflight = async (signal: AbortSignal): Promise<Preflight> => {
    if (!creds) return "revoked";
    try {
      const me = await httpRequest(services.fetch, creds, "GET", CompanionRoutes.me, MeResponse, undefined, {
        signal,
        timers: services.timers,
        reader,
        // The number is read before the body is validated: a companion on another version is not an "unreadable" one.
        probe: (body) => {
          const code = versionMismatch(typeof body === "object" && body !== null && "protocol" in body ? body.protocol : undefined);
          if (code !== null) throw new ClientError(code, versionMismatchText(code));
        },
      });
      versionGate = null;
      grants = me.grants;
      return "ok";
    } catch (error) {
      if (error instanceof ClientError && (error.code === APP_OUTDATED || error.code === COMPANION_OUTDATED)) {
        versionGate = error.code;
        return error.code;
      }
      if (error instanceof ClientError && error.code === PROTOCOL_MISMATCH) return "mismatch";
      return isAuthFailure(error) ? "revoked" : "retry";
    }
  };

  const hello = (): Handshake => {
    if (!creds) throw new ClientError("client.unpaired", "no paired companion");
    return {
      t: "connection.hello",
      schemaVersion: 1,
      scope: { product: "omp", environment: creds.baseUrl, principal: creds.deviceId },
      authSessionId: creds.deviceId,
      deviceCredential: creds.token,
      want: grants.terminal ? ["omp.observe", "terminal"] : ["omp.observe"],
    };
  };

  const onMessage = (msg: ServerMessage) => {
    if (subagents.handleMessage(msg)) return;
    switch (msg.t) {
      case "app.snapshot": {
        const gen = msg.cursor.generation;
        const sub = subs.get(gen);
        if (!sub || sub.ended) return;
        sub.awaitingSnapshot = false;
        setObservation(gen, (o) => reduceSnapshot(o, msg));
        return;
      }
      case "app.event": {
        const gen = msg.cursor.generation;
        const sub = subs.get(gen);
        if (!sub || sub.ended || sub.awaitingSnapshot) return;
        // Away from the foreground (backgrounded or suspended) apply nothing: the delta is committed with the
        // others in one step, or superseded by a snapshot, on return. Held longer than
        // FOREGROUND_RESNAPSHOT_MS while the socket is still delivering, the return was missed or is long overdue:
        // resnapshot now instead of freezing the view, and keep holding (the window restarts) in case the app
        // really is away.
        if (awaySince !== null) {
          if (services.now() - awaySince >= FOREGROUND_RESNAPSHOT_MS) {
            awaySince = services.now();
            resnapshotAll();
            return;
          }
          sub.held.push(msg);
          return;
        }
        const current = store.getState().observations[gen];
        if (!current) return;
        const outcome = reduceEvent(current, msg);
        setObservation(gen, () => outcome.state);
        if (outcome.resnapshot) sendSubscribe(gen, true);
        return;
      }
      case "app.resync-required": {
        const gen = msg.cursor.generation;
        const sub = subs.get(gen);
        if (!sub) return;
        setObservation(gen, markStale);
        if (msg.reason === "generation-changed") {
          // A new incarnation is a different host; the user picks it from the refreshed list.
          endSubscription(gen, "generation-changed");
          void refreshHosts();
          return;
        }
        sub.operationId = null;
        sendSubscribe(gen, false);
        return;
      }
      case "request.result":
        routeResult(msg);
        return;
      case "connection.error":
        if (msg.clientOperationId !== undefined) {
          routeResult({
            t: "request.result",
            clientOperationId: msg.clientOperationId,
            targetGeneration: null,
            outcome: "rejected",
            code: msg.code,
            detail: msg.detail,
          });
        }
        return;
      case "terminal.output":
        terminals.handleOutput(msg);
        return;
      case "terminal.status":
        terminals.handleStatus(msg);
        return;
      case "terminal.stale":
        if (!settle({
          t: "request.result",
          clientOperationId: msg.clientOperationId,
          targetGeneration: msg.generation,
          outcome: "rejected",
          code: RequestResultCode.staleGeneration,
        })) {
          terminals.handleStale(msg);
        }
        return;
      case "connection.ready":
        return;
    }
  };

  const routeResult = (result: RequestResult) => {
    if (settle(result)) return;
    if (terminals.handleResult(result)) return;
    if (subagents.handleResult(result)) return;
    for (const [gen, sub] of subs) {
      if (sub.operationId === result.clientOperationId) {
        if (result.outcome === "rejected") endSubscription(gen, result.code ?? "rejected");
        return;
      }
    }
  };

  const socket = new SocketOwner({
    services,
    reader,
    url: () => (creds ? creds.baseUrl.replace(/^http/i, "ws") + CompanionRoutes.socket : ""),
    headers: (): Record<string, string> => (creds ? { Authorization: `Bearer ${creds.token}` } : {}),
    hello,
    preflight,
    onState: (connection) => {
      if (connection.kind === "revoked" || (connection.kind === "disconnected" &&
        (connection.reason === "stale-host" || connection.reason === "scope-mismatch"))) subagents.clear();
      update((s) => {
        if (connection.kind === "revoked" || s.connection.kind !== "revoked") return { ...s, connection };
        return s;
      });
    },
    onReady: (ok) => {
      update((s) => ({
        ...s,
        connection: { kind: "connected", grants: ok.grants, operations: ok.capabilities.operations },
      }));
      for (const [gen, sub] of subs) if (!sub.ended) sendSubscribe(gen, false);
      subagents.resume();
      terminals.resume();
    },
    onMessage,
    onInvalidFrame: ({ t, generation, cursorScope, observationIds, issue }) => {
      if (cursorScope === "omp.subagent-transcript" || observationIds.length > 0) {
        subagents.invalidFrame({ generation, observationIds, issue });
        return;
      }
      const sub = generation === null ? undefined : subs.get(generation);
      if (generation === null || !sub || sub.ended) return;
      if (t === "app.snapshot") {
        // The snapshot was dropped; waiting for it would show "Loading" forever. Say why instead: a frame
        // that does not match this client's contracts means the bridge or companion is another version.
        sub.awaitingSnapshot = false;
        setObservation(generation, (o) => ({ ...o, stale: true, error: `${PROTOCOL_MISMATCH}: ${issue}` }));
      } else if (t === "app.event") {
        // A skipped event leaves a gap: take a fresh snapshot (which reports itself if it is unreadable too).
        setObservation(generation, markStale);
        sendSubscribe(generation, true);
      }
    },
    onDrop: (willReconnect) => {
      for (const [id, entry] of [...inFlight]) {
        settle({
          t: "request.result",
          clientOperationId: id,
          targetGeneration: entry.targetGeneration,
          outcome: "unknown",
          code: "client.connection-lost",
          detail: "the connection dropped before the companion answered; the request may or may not have run",
        });
      }
      terminals.dropped(willReconnect);
      subagents.dropped();
      for (const sub of subs.values()) {
        sub.operationId = null;
        sub.awaitingSnapshot = !sub.ended;
        sub.held = [];
      }
      update((s) => {
        const observations: Record<string, ObservationState> = {};
        for (const [gen, o] of Object.entries(s.observations)) observations[gen] = markStale(o);
        return { ...s, observations };
      });
    },
  });

  const terminals = new TerminalRegistry({
    isReady: () => socket.isReady,
    send: (msg) => socket.send(msg),
    nextOperationId,
    scope,
    knownGeneration: (terminalId) =>
      store.getState().terminals.items.find((t) => t.terminalId === terminalId)?.generation,
    // Home's "N attached" comes from the list: re-read it once the companion has let go of the attachment.
    detached: () => void refreshTerminals(),
  });

  const subagents = new SubagentSubscriptions({
    isReady: () => socket.isReady,
    scope,
    send: (message) => { socket.send(message); },
    nextOperationId,
    getState: store.getState,
    update,
  });

  /** Drops every in-memory trace of the previous environment/principal. */
  const resetSession = () => {
    versionGate = null;
    socket.stop();
    terminals.detachAll();
    subs.clear();
    subagents.clear();
    grants = { ompObserve: true, terminal: false };
    // A request in flight belongs to the previous principal: the next call must start its own.
    refreshHosts.reset();
    refreshTerminals.reset();
  };

  const ready = (async () => {
    let loaded: Credentials | null = null;
    try {
      loaded = await loadCredentials(services.secureStore);
    } catch (error) {
      services.log?.("credentials.load-failed", { message: error instanceof Error ? error.message : String(error) });
    }
    creds = loaded;
    let cached: string | null = null;
    if (loaded && viewCache) {
      try {
        cached = await viewCache.load();
      } catch (error) {
        services.log?.("view-cache.load-failed", { message: error instanceof Error ? error.message : String(error) });
      }
    }
    update((s) =>
      restoreView(
        {
          ...s,
          credentialsLoaded: true,
          environment: loaded ? { baseUrl: loaded.baseUrl, deviceId: loaded.deviceId } : null,
          connection: loaded ? { kind: "disconnected" } : { kind: "unpaired" },
        },
        cached,
      ),
    );
  })();

  const refreshHosts = singleFlight(async (): Promise<void> => {
    try {
      const { hosts } = await authed("GET", CompanionRoutes.hosts, HostsResponse);
      const byGen = new Map<string, OmpHostSummary>(hosts.map((h) => [h.hostGeneration, h]));
      update((s) => {
        const observations = { ...s.observations };
        for (const [gen, o] of Object.entries(observations)) {
          const host = byGen.get(gen);
          if (host) observations[gen] = { ...o, host };
          // A retained last view of a host that is gone can never be refreshed: drop it.
          else if (!subs.has(gen)) delete observations[gen];
        }
        return { ...s, observations, hosts: { items: hosts, loadedAt: services.now() } };
      });
    } catch (error) {
      update((s) => ({ ...s, hosts: { ...s.hosts, error: describe(error) } }));
    }
  });

  const refreshTerminals = singleFlight(async (): Promise<void> => {
    try {
      const { terminals: items } = await authed("GET", CompanionRoutes.terminals, TerminalsResponse);
      update((s) => ({ ...s, terminals: { items, loadedAt: services.now() } }));
    } catch (error) {
      update((s) => ({ ...s, terminals: { ...s.terminals, error: describe(error) } }));
    }
  });

  const refreshProjects = async (): Promise<void> => {
    try {
      const { projects } = await authed("GET", CompanionRoutes.projects, ProjectsResponse);
      update((s) => ({ ...s, projects: { items: projects, loadedAt: services.now() } }));
    } catch (error) {
      update((s) => ({ ...s, projects: { ...s.projects, error: describe(error) } }));
    }
  };

  const forget = async (): Promise<void> => {
    await ready;
    resetSession();
    creds = null;
    store.setState(initialState(true));
    clearViewCache();
    await clearCredentials(services.secureStore);
  };

  const withPending = async <T>(kind: PendingRequestKind, gen: string | null, run: (id: string) => Promise<T>) => {
    const id = nextOperationId();
    addPending(id, kind, gen);
    try {
      return await run(id);
    } finally {
      removePending(id);
    }
  };

  return {
    store: { getState: store.getState, subscribe: store.subscribe },
    ready,

    async pair(baseUrl, code, deviceName) {
      await ready;
      const origin = normalizeBaseUrl(baseUrl);
      if (!origin) throw new ClientError("client.invalid-base-url", "companion address must be an http(s) URL");
      const request = parseWith(PairRequest, { code: code.trim(), deviceName: deviceName.trim() });
      if (!request.ok) throw new ClientError("invalid-request", request.error, null);
      // Read with the version-independent part of the response: the code is spent, so the credential is kept
      // even when the companion turns out to speak another protocol version.
      const paired = await httpRequest(services.fetch, { baseUrl: origin }, "POST", CompanionRoutes.pair, PairResponseCore, request.message, { timers: services.timers, reader });
      const mismatch = versionMismatch(paired.companion.protocol);
      // New principal (and maybe a new environment): nothing from the previous one survives.
      resetSession();
      // Re-pair: the previous credential must not stay valid on its companion. Revoke it with its own
      // token before the new one replaces it; an unreachable or already-revoked old companion does not
      // undo the new pairing, which has already been issued.
      const previous = creds;
      if (previous && !(previous.baseUrl === origin && previous.deviceId === paired.deviceId)) {
        try {
          await httpRequest(services.fetch, previous, "POST", CompanionRoutes.revokeDevice(previous.deviceId), RevokeResponse, {}, { timers: services.timers, reader });
        } catch (error) {
          services.log?.("pair.revoke-previous-failed", { message: error instanceof Error ? error.message : String(error) });
        }
      }
      const next: Credentials = { baseUrl: origin, deviceId: paired.deviceId, token: paired.token };
      await saveCredentials(services.secureStore, next);
      creds = next;
      clearViewCache();
      store.setState({
        ...initialState(true),
        environment: { baseUrl: origin, deviceId: paired.deviceId },
        connection: mismatch === null ? { kind: "disconnected" } : { kind: "disconnected", reason: mismatch },
      });
    },

    async connect() {
      await ready;
      if (!creds) throw new ClientError("client.unpaired", "pair with a companion first");
      await socket.start();
    },

    disconnect() {
      if (!socket.isRunning) return;
      socket.stop();
      update((s) => (s.connection.kind === "revoked" || !creds ? s : { ...s, connection: { kind: "disconnected" } }));
    },

    setForeground(foreground) {
      const awayMs = awaySince === null ? 0 : services.now() - awaySince;
      const backgroundMs = backgroundSince === null ? 0 : services.now() - backgroundSince;
      socket.setForeground(foreground, backgroundMs >= FOREGROUND_RESNAPSHOT_MS);
      if (!foreground) {
        awaySince ??= services.now();
        backgroundSince ??= services.now();
        return;
      }
      backgroundSince = null;
      if (awaySince === null) return;
      awaySince = null;
      // A longer return recycles the socket: onDrop discarded its backlog and onReady will resubscribe.
      if (awayMs < FOREGROUND_RESNAPSHOT_MS) commitHeld();
    },

    forget,

    async revokeSelf() {
      await ready;
      if (!creds) throw new ClientError("client.unpaired", "no paired companion");
      try {
        await authed("POST", CompanionRoutes.revokeDevice(creds.deviceId), RevokeResponse, {});
      } catch (error) {
        // Already revoked/unknown on the companion: the local credential is dead either way.
        if (!isAuthFailure(error)) throw error;
      }
      await forget();
    },

    refreshHosts,
    refreshTerminals,
    refreshProjects,

    async listSavedSessions(cwd) {
      const { sessions } = await authed("GET", CompanionRoutes.projectSessions(cwd), ProjectSessionsResponse);
      return sessions;
    },

    subagentTranscripts: {
      list(root) {
        const request = parseWith(OmpSubagentTranscriptRoot, root);
        if (!request.ok) throw new ClientError("invalid-request", request.error, null);
        return authed("GET", CompanionRoutes.subagentTranscripts(request.message), OmpSubagentTranscriptListResponse);
      },
    },

    files: {
      read: (root, path, session) => authed("GET", CompanionRoutes.fileRead(root, path, session), FileReadResponse),
      list: (root, query) => authed("GET", CompanionRoutes.fileList(root, query), FileListResponse),
    },

    usage: {
      // Allow the companion's 30 s subprocess deadline to return its safe usage-timeout response.
      read: () => authed("GET", CompanionRoutes.usage, UsageResponse, undefined, 40_000),
    },

    async hostModels(hostGeneration) {
      const { models } = await authed("GET", CompanionRoutes.hostModels(hostGeneration), HostModelsResponse);
      return models;
    },

    async launch(req) {
      const request = parseWith(LaunchRequest, req);
      if (!request.ok) throw new ClientError("invalid-request", request.error, null);
      const launched = await withPending("launch", null, () =>
        authed("POST", CompanionRoutes.hostLaunch, LaunchResponse, request.message),
      );
      const refreshes = [refreshHosts(), refreshTerminals()];
      if (store.getState().projects.loadedAt !== null) refreshes.push(refreshProjects());
      await Promise.all(refreshes);
      return launched;
    },

    hostTerminalFor(hostGeneration) {
      return hostTerminalFor(store.getState(), hostGeneration);
    },

    observe(hostGeneration) {
      const existing = subs.get(hostGeneration);
      if (existing) {
        existing.refs += 1;
        if (existing.ended) sendSubscribe(hostGeneration, false);
      } else {
        subs.set(hostGeneration, { refs: 1, operationId: null, awaitingSnapshot: true, ended: false, held: [] });
        const listed = store.getState().hosts.items.find((h) => h.hostGeneration === hostGeneration) ?? null;
        // The last view kept since the previous observer stopped stays on screen (stale) until the snapshot.
        update((s) => {
          const retained = s.observations[hostGeneration];
          const next = retained
            ? { ...retained, stale: true, error: null, host: listed ?? retained.host }
            : emptyObservation(listed);
          return { ...s, observations: { ...s.observations, [hostGeneration]: next } };
        });
        sendSubscribe(hostGeneration, false);
      }
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        const sub = subs.get(hostGeneration);
        if (!sub) return;
        sub.refs -= 1;
        if (sub.refs > 0) return;
        if (sub.operationId !== null && socket.isReady) {
          socket.send({ t: "omp.unsubscribe", clientOperationId: nextOperationId(), hostGeneration });
        }
        subs.delete(hostGeneration);
        // Keep the last view (flagged stale) so reopening offline still shows the transcript.
        setObservation(hostGeneration, markStale);
      };
    },

    observeSubagentTranscript: (target) => subagents.observe(target),

    omp: {
      prompt(hostGeneration, logicalSessionId, text, mode = "auto") {
        return sendRequest("prompt", hostGeneration, (clientOperationId, scope) => ({
          t: "omp.prompt",
          clientOperationId,
          scope,
          hostGeneration,
          logicalSessionId,
          text,
          mode,
        }));
      },
      abort(hostGeneration, logicalSessionId) {
        const sessionId = logicalSessionId ?? knownSessionId(hostGeneration);
        return sendRequest("abort", hostGeneration, (clientOperationId, scope) => ({
          t: "omp.abort",
          clientOperationId,
          scope,
          hostGeneration,
          logicalSessionId: requireSession(sessionId),
        }));
      },
      answer(hostGeneration, interactionId, answer, logicalSessionId) {
        const sessionId = logicalSessionId ?? knownSessionId(hostGeneration);
        return sendRequest("answer", hostGeneration, (clientOperationId, scope) => ({
          t: "omp.answer",
          clientOperationId,
          scope,
          hostGeneration,
          logicalSessionId: requireSession(sessionId),
          interactionId,
          answer,
        }));
      },
      command(hostGeneration, command, logicalSessionId) {
        const sessionId = logicalSessionId ?? knownSessionId(hostGeneration);
        return sendRequest("command", hostGeneration, (clientOperationId, scope) => ({
          t: "omp.command",
          clientOperationId,
          scope,
          hostGeneration,
          logicalSessionId: requireSession(sessionId),
          command,
        }));
      },
      newSession(hostGeneration) {
        return sessionChangeRequest("session-new", hostGeneration, (clientOperationId, scope) => ({
          t: "omp.session.new",
          clientOperationId,
          scope,
          hostGeneration,
        }));
      },
      switchSession(hostGeneration, sessionFile) {
        return sessionChangeRequest("session-switch", hostGeneration, (clientOperationId, scope) => ({
          t: "omp.session.switch",
          clientOperationId,
          scope,
          hostGeneration,
          sessionFile,
        }));
      },
    },

    terminal: {
      async create(name) {
        const currentScope = scope();
        if (!currentScope) throw new ClientError("client.unpaired", "no paired companion");
        const summary = await withPending("terminal-create", null, (clientOperationId) =>
          authed("POST", CompanionRoutes.terminals, TerminalSummary, {
            t: "terminal.create",
            clientOperationId,
            scope: currentScope,
            ...(name ? { name } : {}),
          }),
        );
        update((s) => ({
          ...s,
          terminals: {
            ...s.terminals,
            items: [...s.terminals.items.filter((t) => t.terminalId !== summary.terminalId), summary],
          },
        }));
        return summary;
      },
      attach(terminalId: string, opts: TerminalAttachOptions): TerminalAttachment {
        return terminals.attach(terminalId, opts);
      },
      async terminate(terminalId, generation) {
        await withPending("terminal-terminate", generation, (clientOperationId) =>
          authed("POST", CompanionRoutes.terminalTerminate(terminalId), TerminateResponse, {
            t: "terminal.terminate",
            clientOperationId,
            terminalId,
            generation,
            confirm: true,
          }),
        );
        update((s) => ({
          ...s,
          terminals: { ...s.terminals, items: s.terminals.items.filter((t) => t.terminalId !== terminalId) },
        }));
      },
    },
  };
}

function describe(error: unknown): string {
  if (error instanceof ClientError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
