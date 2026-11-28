import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  HostRegistration,
  KnownCapabilityIds,
  RawProtocolVersion,
  type RawEventBody,
  type IpcResult,
  type OmpConversationSnapshot,
  type OmpHostModel,
  type OmpHostSummary,
  type OmpTmuxLocation,
  type TerminalBridge,
  type OmpObservationEvent,
} from "@omp-mobile/contracts";
import { hostSupport } from "./capabilities";
import { realpathOrResolved } from "./config";
import { IpcClient, type IpcOperation } from "./ipc-client";
import type { Logger } from "./log";
import { WireGuard } from "./wire-guard";
import { readSessionDisplay, SessionReadError, type SessionDisplay } from "./projection/archive";
import { HostProjector, type HostCommands } from "./projection/host-projector";
import type { RecapLookup, RecapResult } from "./recaps";
import { sampleSessionUpdatedAt } from "./sessions";

/** Registrations younger than this are not deleted when the socket refuses: the extension may still be starting. */
const REGISTRATION_GRACE_MS = 3000;
/** Bridge connect, `ipc.hello` and `ipc.raw.snapshot`: answered from memory, so a slow reply means a stuck bridge. */
const HELLO_TIMEOUT_MS = 2_000;
/**
 * How long each `ipc.result` may take. A prompt is answered within the bridge's receipt window, but a session change
 * replies only once OMP has switched, which can take seconds on a large session. An abort is answered once OMP is
 * idle, or `unknown` after the bridge's 4 s receipt window; an answer once OMP ended the ask, or `unknown` after
 * the same 4 s window. A typed command (`ipc.command`) replies when OMP's API call returns: `compact` awaits OMP's
 * whole context summary, which can take well over 15 s.
 */
const PROMPT_TIMEOUT_MS = 30_000;
const ABORT_TIMEOUT_MS = 8_000;
const ANSWER_TIMEOUT_MS = 8_000;
const COMMAND_TIMEOUT_MS = 60_000;
const OPERATION_TIMEOUT_MS: Record<IpcOperation["t"], number> = {
  "ipc.prompt": PROMPT_TIMEOUT_MS,
  "ipc.session.new": PROMPT_TIMEOUT_MS,
  "ipc.session.switch": PROMPT_TIMEOUT_MS,
  "ipc.abort": ABORT_TIMEOUT_MS,
  "ipc.answer": ANSWER_TIMEOUT_MS,
  "ipc.command": COMMAND_TIMEOUT_MS,
};

/** A host whose bridge advertised `heartbeatMs` is marked unresponsive after this many beats without a frame. */
const MISSED_HEARTBEATS = 3;

export type ObservationEndReason = "generation-changed";

export interface ObservationSink {
  /**
   * Projected snapshot; `seq` is the last event it includes. Always delivered before any `event`. `host` is the
   * summary as of that moment: an observer waiting for its snapshot (a resnapshot after a `reset`) gets no `host`
   * calls, and the phone drops events until the snapshot, so a summary change in that window (the context after a
   * compaction) reaches it only here.
   */
  snapshot(snapshot: OmpConversationSnapshot, seq: number, host: OmpHostSummary): void;
  /** Projected event; `seq` is contiguous per host (companion-minted, not the bridge's raw seq). */
  event(seq: number, body: OmpObservationEvent): void;
  /** Host summary changed (model, session name, run state). Has no seq; the subscriber mints its own position. */
  host(summary: OmpHostSummary): void;
  /** The subscription is over (the bridge is gone); the client must resnapshot. */
  end(reason: ObservationEndReason, seq: number | null): void;
}

export interface ObservationHandle {
  close(): void;
}

interface Observer {
  sink: ObservationSink;
  /** Last seq delivered; null until the snapshot went out. */
  position: number | null;
  closed: boolean;
}

/** One position of a host's raw stream; `body` is null when this companion could not read the event. */
interface RawStreamItem {
  seq: number;
  body: RawEventBody | null;
}

interface LiveHost {
  registration: HostRegistration;
  file: string;
  client: IpcClient;
  summary: OmpHostSummary;
  observers: Set<Observer>;
  projector: HostProjector;
  /** Last raw event seq applied to the projector. */
  rawSeq: number;
  /** Raw events that arrived while a raw snapshot was outstanding. */
  buffered: RawStreamItem[];
  seeding: Promise<void> | null;
  /** Seq of the last projected event (companion-minted). */
  position: number;
  dropped: boolean;
  /** `heartbeatMs` from the bridge's hello; null for bridges that promise no heartbeat (never marked unresponsive). */
  heartbeatMs: number | null;
  /** When the last frame arrived from the bridge (epoch ms). */
  heardAt: number;
  /** `unresponsiveSince` on the summary: the last frame's time once {@link MISSED_HEARTBEATS} beats were missed. */
  unresponsiveSince: string | null;
  /** Fires when the beats would be overdue; armed only while the summary says running. */
  watchdog: Timer | null;
  /** Companion-owned facts; never retained across a logical-session, cwd or file change. */
  enrichment: { identity: string; latestRecap?: RecapResult; sessionUpdatedAt?: string } | null;
}

/** What a host summary says of its {@link HostCommands}: the model catalog is served by {@link HostRegistry.models}, not carried. */
function summaryCommands({ commands, thinkingLevels }: HostCommands): Pick<HostCommands, "commands" | "thinkingLevels"> {
  return { commands, thinkingLevels };
}

function enrichmentIdentity(summary: OmpHostSummary): string {
  return JSON.stringify([summary.logicalSessionId, summary.cwd, summary.sessionFile]);
}

/**
 * The bridge's summary plus what the companion's projection knows: whether OMP waits on a local prompt, the
 * commands and thinking levels from the raw stream, and whether the bridge stopped answering.
 */
function withProjection(host: LiveHost): OmpHostSummary {
  const { projector } = host;
  const enrichment = host.enrichment?.identity === enrichmentIdentity(host.summary) ? host.enrichment : null;
  const summary = {
    ...host.summary,
    ...summaryCommands(projector.hostCommands),
    ...(host.unresponsiveSince ? { unresponsiveSince: host.unresponsiveSince } : {}),
    ...(enrichment?.latestRecap !== undefined ? { latestRecap: enrichment.latestRecap } : {}),
    ...(enrichment?.sessionUpdatedAt !== undefined ? { sessionUpdatedAt: enrichment.sessionUpdatedAt } : {}),
  };
  return projector.ready ? { ...summary, awaitingInput: projector.awaitingInput } : summary;
}

export interface HostSnapshotResult {
  snapshot: OmpConversationSnapshot;
  /** Last event seq included in the snapshot. */
  seq: number;
}

export interface LastKnownHost {
  hostId: string;
  generation: string;
}

/** An OMP skipped for its bridge's raw protocol: the tmux pane it reported (null outside tmux) and which side is behind. */
export interface UnsupportedBridge {
  readonly tmux: OmpTmuxLocation | null;
  readonly bridge: TerminalBridge;
}

/**
 * Discovers OMP hosts from `$OMP_MOBILE_HOME/hosts/*.json`, verifies each with `ipc.hello`, and keeps one bridge
 * connection per live host. Registrations whose pid is dead, whose hello fails, or whose hello reports another
 * generation are deleted as stale.
 *
 * The bridge streams OMP's own raw data; each host's {@link HostProjector} mirrors it and projects the phone
 * contract, so every observer shares one projection and gets its snapshot from memory. The companion speaks one raw
 * protocol version ({@link RawProtocolVersion}): a host whose hello reports another (or none) is skipped — not
 * listed, logged once, not reconnected while its registration stays, and its registration file is left alone.
 */
export class HostRegistry {
  private readonly live = new Map<string, LiveHost>();
  private readonly connecting = new Set<string>();
  /**
   * Generations whose bridge speaks another raw protocol: skipped until their registration goes away. Kept with the
   * tmux pane their hello reported, so the terminal list can say why that OMP is not listed.
   */
  private readonly unsupported = new Map<string, UnsupportedBridge>();
  private scanning: Promise<void> | null = null;
  private timer: Timer | null = null;
  private lastKnown: LastKnownHost | null = null;

  /** Repairs unreadable bridge frames and, shared with the server, unreadable phone-bound messages. */
  readonly wire: WireGuard;

  constructor(
    private readonly hostsDir: string,
    private readonly log: Logger,
    private readonly opts: {
      helloTimeoutMs?: number;
      recaps?: RecapLookup;
      sampleSessionUpdatedAt?: (file: string) => string | undefined;
    } = {},
  ) {
    this.wire = new WireGuard({ log, ompVersionOf: (generation) => this.get(generation)?.ompVersion ?? null });
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    void this.scan();
    this.timer = setInterval(() => void this.scan(), intervalMs);
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
    for (const host of this.live.values()) {
      host.dropped = true;
      clearTimeout(host.watchdog ?? undefined);
      host.projector.dispose();
      host.client.close();
    }
    this.live.clear();
  }

  /** Single-flight rescan of the registration directory. */
  scan(): Promise<void> {
    if (!this.scanning) {
      this.scanning = this.scanOnce().finally(() => {
        this.scanning = null;
      });
    }
    return this.scanning;
  }

  list(): OmpHostSummary[] {
    return [...this.live.values()].map(withProjection).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(hostGeneration: string): OmpHostSummary | null {
    const host = this.live.get(hostGeneration);
    return host ? withProjection(host) : null;
  }

  /** The models this live host's OMP can switch to (empty when its bridge cannot enumerate them); null when the host is not live. */
  models(hostGeneration: string): OmpHostModel[] | null {
    return this.live.get(hostGeneration)?.projector.hostCommands.models ?? null;
  }

  /** Current in-memory roster only: file observers never launch, restore, or wait on a bridge. */
  agents(hostGeneration: string): OmpConversationSnapshot["agents"] {
    const projector = this.live.get(hostGeneration)?.projector;
    return projector?.ready ? projector.snapshot().agents : [];
  }

  /** The most recently seen host, if any has ever been live during this process. */
  lastKnownHost(): LastKnownHost | null {
    return this.lastKnown;
  }

  /** OMPs skipped for their bridge's raw protocol, with where they run and which side is behind. */
  unsupportedBridges(): UnsupportedBridge[] {
    return [...this.unsupported.values()];
  }

  /** The projected conversation; null when the host is not live. Rejects if the bridge fails to answer. */
  async snapshot(hostGeneration: string): Promise<HostSnapshotResult | null> {
    const host = this.live.get(hostGeneration);
    if (!host) return null;
    const { projector } = host;
    while (!projector.ready || host.seeding) {
      await this.reseed(host);
      if (host.dropped) return null;
    }
    return { snapshot: projector.snapshot(), seq: host.position };
  }

  /**
   * Forwards prompt/abort/session/answer/command ops; null when the host is not live. Rejects on bridge close or
   * timeout (`IpcTimeout`). Sent to an unresponsive host too: OMP may resume and act on it.
   */
  async command(hostGeneration: string, message: IpcOperation): Promise<IpcResult | null> {
    const host = this.live.get(hostGeneration);
    if (!host) return null;
    const result = await host.client.command(message, OPERATION_TIMEOUT_MS[message.t]);
    // The reply is a frame from the bridge like any other.
    if (!host.dropped && this.heard(host)) this.publishHost(host);
    return result;
  }

  /**
   * Starts an observation: the projected snapshot first (on a later microtask, once the mirror is seeded), then
   * every projected event after it, in order. Null when the host is not live. Losing the
   * bridge ends it with `generation-changed`.
   */
  observe(hostGeneration: string, sink: ObservationSink): ObservationHandle | null {
    const host = this.live.get(hostGeneration);
    if (!host) return null;
    const observer: Observer = { sink, position: null, closed: false };
    host.observers.add(observer);
    // Callers wire the handle up after this returns; the snapshot must not reach them before that.
    queueMicrotask(() => this.startObserver(host, observer));
    return {
      close: () => {
        observer.closed = true;
        host.observers.delete(observer);
      },
    };
  }

  private startObserver(host: LiveHost, observer: Observer): void {
    if (observer.closed || observer.position !== null || host.dropped) return;
    // Not seeded (a reset is being reseeded): the reseed delivers the snapshot.
    if (!host.projector.ready || host.seeding) return;
    observer.position = host.position;
    observer.sink.snapshot(host.projector.snapshot(), host.position, withProjection(host));
  }

  /** Sends the current host summary to every observer that already has its snapshot. */
  private publishHost(host: LiveHost): void {
    for (const observer of host.observers) {
      if (!observer.closed && observer.position !== null) observer.sink.host(withProjection(host));
    }
  }

  /** Delivers one projected event to every observer that already has its snapshot. */
  private publish(host: LiveHost, body: OmpObservationEvent): void {
    host.position += 1;
    for (const observer of [...host.observers]) {
      if (observer.closed || observer.position === null) continue;
      observer.position = host.position;
      observer.sink.event(host.position, body);
      // `awaitingInput` on the summary follows the pending-UI list.
      if (body.kind === "pending-ui") observer.sink.host(withProjection(host));
    }
  }

  /** `body` is null for an event this companion cannot read: it only advances the seq. */
  private onRawEvent(host: LiveHost, event: RawStreamItem): void {
    const { projector } = host;
    if (host.dropped) return;
    if (host.seeding || !projector.ready) {
      host.buffered.push(event);
      if (!host.seeding) void this.reseed(host).catch(() => undefined);
      return;
    }
    if (event.seq <= host.rawSeq) return;
    if (event.seq !== host.rawSeq + 1) {
      // Lost raw data: the mirror cannot be trusted. Observers resnapshot; the mirror is rebuilt from the bridge.
      this.log.warn("host.raw-gap", { hostGeneration: host.registration.hostGeneration, expected: host.rawSeq + 1, got: event.seq });
      projector.invalidate("gap");
      host.buffered.push(event);
      void this.reseed(host).catch(() => undefined);
      return;
    }
    host.rawSeq = event.seq;
    if (!event.body) return;
    const commandsBefore = event.body.kind === "commands" ? JSON.stringify(summaryCommands(projector.hostCommands)) : null;
    if (projector.apply(event.body)) void this.reseed(host).catch(() => undefined);
    // Home and the composer's command palette read commands off the host summary.
    else if (commandsBefore !== null && JSON.stringify(summaryCommands(projector.hostCommands)) !== commandsBefore) this.publishHost(host);
  }

  /**
   * Single-flight: takes an `ipc.raw.snapshot`, seeds the projector, replays raw events newer than it and hands
   * waiting observers their snapshot. A bridge that cannot answer is dropped (the next scan reconnects it).
   */
  private reseed(host: LiveHost): Promise<void> {
    if (host.seeding) return host.seeding;
    const projector = host.projector;
    const generation = host.registration.hostGeneration;
    host.seeding = host.client
      .rawSnapshot()
      .then(async (raw) => {
        // What OMP's display transcript shows beyond `session.messages`: compacted history above the window and
        // turns the context rebuild dropped (retried errors), read from the session file.
        const sessionFile = host.summary.sessionFile;
        let display: SessionDisplay = { archived: [], branch: [] };
        if (sessionFile) {
          try { display = await readSessionDisplay(sessionFile); }
          catch (error) {
            // The live bridge remains authoritative; optional archive failure is recorded, never confused with a read.
            this.log.warn("host.archive-unavailable", { hostGeneration: generation, code: error instanceof SessionReadError ? error.code : "read-failed" });
          }
        }
        const archive = raw.start === 0 && raw.messages[0]?.role === "compactionSummary" ? display.archived : [];
        host.seeding = null;
        if (host.dropped) return;
        const commandsBefore = JSON.stringify(summaryCommands(projector.hostCommands));
        projector.seed(raw, archive, display.branch);
        host.rawSeq = raw.seq;
        if (JSON.stringify(summaryCommands(projector.hostCommands)) !== commandsBefore) this.publishHost(host);
        const buffered = host.buffered;
        host.buffered = [];
        for (const event of buffered) if (event.seq > raw.seq) this.onRawEvent(host, event);
        for (const observer of [...host.observers]) this.startObserver(host, observer);
      })
      .catch((error: unknown) => {
        host.seeding = null;
        this.log.warn("host.snapshot-failed", { hostGeneration: generation, error: String(error) });
        this.drop(host, "raw snapshot failed");
        throw error;
      });
    return host.seeding;
  }

  private async scanOnce(): Promise<void> {
    let names: string[];
    try {
      names = readdirSync(this.hostsDir);
    } catch {
      names = [];
    }
    const present = new Set<string>();
    const attempts: Promise<void>[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = join(this.hostsDir, name);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        continue;
      }
      const parsed = HostRegistration.safeParse(raw);
      if (!parsed.success) {
        this.log.warn("host.registration-invalid", { file: name });
        continue;
      }
      const registration = parsed.data;
      // Bridges listen inside the hosts directory; a registration naming any other socket is not one of ours.
      if (realpathOrResolved(dirname(registration.socketPath)) !== realpathOrResolved(this.hostsDir)) {
        this.log.warn("host.registration-foreign-socket", { file: name });
        continue;
      }
      present.add(registration.hostGeneration);
      if (this.live.has(registration.hostGeneration) || this.connecting.has(registration.hostGeneration)) continue;
      if (!pidAlive(registration.pid)) {
        this.log.info("host.stale-removed", { hostGeneration: registration.hostGeneration, reason: "pid-dead" });
        this.removeStale(file, registration, true);
        continue;
      }
      if (this.unsupported.has(registration.hostGeneration)) continue;
      attempts.push(this.connectHost(file, registration));
    }
    await Promise.all(attempts);
    for (const host of [...this.live.values()]) {
      if (!present.has(host.registration.hostGeneration)) this.drop(host, "registration removed");
    }
    for (const generation of this.unsupported.keys()) if (!present.has(generation)) this.unsupported.delete(generation);
    this.refreshEnrichment();
  }

  /** One lookup per distinct session/cwd and one metadata sample per distinct file in this scan. */
  private refreshEnrichment(): void {
    const recaps = new Map<string, RecapResult>();
    const files = new Map<string, string | undefined>();
    for (const host of this.live.values()) {
      const { logicalSessionId, cwd, sessionFile } = host.summary;
      const identity = enrichmentIdentity(host.summary);
      const next: NonNullable<LiveHost["enrichment"]> = { identity };
      if (this.opts.recaps) {
        const key = JSON.stringify([logicalSessionId, realpathOrResolved(cwd)]);
        if (!recaps.has(key)) recaps.set(key, this.opts.recaps.latest(logicalSessionId, cwd));
        const recap = recaps.get(key);
        if (recap !== undefined) next.latestRecap = recap;
      }
      if (sessionFile) {
        const key = realpathOrResolved(sessionFile);
        if (!files.has(key)) files.set(key, (this.opts.sampleSessionUpdatedAt ?? sampleSessionUpdatedAt)(sessionFile));
        const updatedAt = files.get(key);
        if (updatedAt !== undefined) next.sessionUpdatedAt = updatedAt;
      }
      if (host.dropped || enrichmentIdentity(host.summary) !== identity) continue;
      const changed = JSON.stringify(host.enrichment) !== JSON.stringify(next);
      host.enrichment = next;
      if (changed) this.publishHost(host);
    }
  }

  private async connectHost(file: string, registration: HostRegistration): Promise<void> {
    const generation = registration.hostGeneration;
    this.connecting.add(generation);
    let client: IpcClient | null = null;
    try {
      try {
        client = await IpcClient.connect(registration.socketPath, {
          log: this.log,
          timeoutMs: this.opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
          wire: this.wire,
          hostGeneration: generation,
          ompVersion: registration.ompVersion,
        });
      } catch (error) {
        this.helloFailed(file, registration, error);
        return;
      }
      let hello;
      try {
        hello = await client.hello();
      } catch (error) {
        client.close();
        this.helloFailed(file, registration, error);
        return;
      }
      if (hello.host.hostGeneration !== generation) {
        this.log.info("host.stale-removed", { hostGeneration: generation, reason: "generation-mismatch" });
        client.close();
        this.removeStale(file, registration, false);
        return;
      }
      if (hello.rawProtocol !== RawProtocolVersion) {
        client.close();
        const bridge: TerminalBridge = (hello.rawProtocol ?? 0) > RawProtocolVersion ? "newer" : "older";
        this.unsupported.set(generation, { tmux: hello.host.tmux, bridge });
        this.log.info("host.bridge-unsupported", {
          hostGeneration: generation,
          pid: registration.pid,
          bridgeVersion: hello.bridgeVersion ?? null,
          rawProtocol: hello.rawProtocol ?? null,
        });
        return;
      }
      // `attached` and `unresponsiveSince` are the companion's to say, never the bridge's.
      const summary = (next: OmpHostSummary): OmpHostSummary => {
        const own = { ...next, attached: true };
        delete own.unresponsiveSince;
        delete own.latestRecap;
        delete own.sessionUpdatedAt;
        return own;
      };
      const host: LiveHost = {
        registration,
        file,
        client,
        summary: summary(hello.host),
        observers: new Set(),
        projector: new HostProjector(
          generation,
          (body) => this.publish(host, body),
          () => sessionChildIds(host.summary.sessionFile),
          () => hostSupport(host.summary, KnownCapabilityIds.ompAnswerUi) === "supported",
        ),
        rawSeq: 0,
        buffered: [],
        seeding: null,
        position: 0,
        dropped: false,
        heartbeatMs: hello.heartbeatMs ?? null,
        heardAt: Date.now(),
        unresponsiveSince: null,
        watchdog: null,
        enrichment: null,
      };
      client.handlers = {
        onEvent: (event) => {
          if (this.heard(host)) this.publishHost(host);
          this.onRawEvent(host, event);
        },
        onUnreadableEvent: (seq) => {
          if (this.heard(host)) this.publishHost(host);
          this.onRawEvent(host, { seq, body: null });
        },
        onHost: (message) => {
          if (message.host.hostGeneration !== generation) {
            this.drop(host, "ipc.host reported another hostGeneration");
            return;
          }
          const next = summary(message.host);
          const changed = JSON.stringify(next) !== JSON.stringify(host.summary);
          if (enrichmentIdentity(next) !== enrichmentIdentity(host.summary)) host.enrichment = null;
          host.summary = next;
          // A heartbeat repeats an unchanged summary: nothing to tell observers unless it ends a silence.
          if (!this.heard(host) && !changed) return;
          this.publishHost(host);
          // `answerable` follows the host's `omp.answer-ui`: a flip re-emits the pending-UI list.
          host.projector.refreshAnswerable();
        },
        onClose: (reason) => this.drop(host, reason),
      };
      this.armWatchdog(host);
      client.subscribe();
      try {
        await this.reseed(host);
      } catch {
        // Logged and closed by reseed; the registration stays and the next scan retries.
        return;
      }
      if (host.dropped) return;
      this.live.set(generation, host);
      this.lastKnown = { hostId: host.summary.hostId, generation };
      this.log.info("host.connected", {
        hostGeneration: generation,
        pid: registration.pid,
        bridgeVersion: hello.bridgeVersion ?? null,
        rawProtocol: hello.rawProtocol,
      });
    } finally {
      this.connecting.delete(generation);
    }
  }

  /**
   * A failed hello deletes the registration only when nothing can answer it any more: the socket file is gone (past
   * the startup grace). A live OMP whose socket exists (busy event loop, slow start, version skew) keeps its
   * registration and is retried on the next scan; deleting it would hide that OMP until it restarts.
   */
  private helloFailed(file: string, registration: HostRegistration, error: unknown): void {
    const age = registrationAgeMs(file);
    this.log.info("host.hello-failed", { hostGeneration: registration.hostGeneration, error: String(error), ageMs: age });
    if (age >= REGISTRATION_GRACE_MS && !existsSync(registration.socketPath)) this.removeStale(file, registration, false);
  }

  private drop(host: LiveHost, reason: string): void {
    if (host.dropped) return;
    host.dropped = true;
    clearTimeout(host.watchdog ?? undefined);
    host.watchdog = null;
    host.projector.dispose();
    host.client.close();
    const generation = host.registration.hostGeneration;
    if (this.live.get(generation) !== host) return;
    this.live.delete(generation);
    this.log.info("host.disconnected", { hostGeneration: generation, reason });
    for (const observer of [...host.observers]) {
      observer.closed = true;
      observer.sink.end("generation-changed", observer.position);
    }
    host.observers.clear();
  }

  /** A frame arrived: the bridge is alive. True when that ends an unresponsive spell (the summary changed). */
  private heard(host: LiveHost): boolean {
    host.heardAt = Date.now();
    this.armWatchdog(host);
    if (host.unresponsiveSince === null) return false;
    this.log.info("host.responsive", { hostGeneration: host.registration.hostGeneration, silentMs: host.heardAt - Date.parse(host.unresponsiveSince) });
    host.unresponsiveSince = null;
    return true;
  }

  /** Arms the watchdog for a running host whose bridge promised a heartbeat (no-op when armed or not applicable). */
  private armWatchdog(host: LiveHost): void {
    if (host.watchdog || host.dropped || host.heartbeatMs === null || host.summary.runState !== "running") return;
    host.watchdog = setTimeout(() => this.checkWatchdog(host), host.heartbeatMs * MISSED_HEARTBEATS);
  }

  /** Marks the host unresponsive once {@link MISSED_HEARTBEATS} beats are overdue; otherwise re-arms for the rest. */
  private checkWatchdog(host: LiveHost): void {
    host.watchdog = null;
    if (host.dropped || host.heartbeatMs === null || host.summary.runState !== "running" || host.unresponsiveSince !== null) return;
    const remaining = host.heardAt + host.heartbeatMs * MISSED_HEARTBEATS - Date.now();
    if (remaining > 0) {
      host.watchdog = setTimeout(() => this.checkWatchdog(host), remaining);
      return;
    }
    host.unresponsiveSince = new Date(host.heardAt).toISOString();
    this.log.warn("host.unresponsive", { hostGeneration: host.registration.hostGeneration, lastFrameAt: host.unresponsiveSince });
    this.publishHost(host);
  }

  private removeStale(file: string, registration: HostRegistration, pidDead: boolean): void {
    tryUnlink(file);
    // Only a dead process's socket is ours to clean up, and only inside the hosts directory.
    if (pidDead && resolve(dirname(registration.socketPath)) === resolve(this.hostsDir)) tryUnlink(registration.socketPath);
  }
}


/**
 * Transcripts OMP persisted for `sessionFile`, by file stem: each subagent's is `<session>/<agentId>.jsonl`, an
 * advisor's `__advisor.jsonl` / `__advisor.<slug>.jsonl` (OMP registers those as its `advisor` kind, see
 * `HostProjector`). Backups are skipped, as OMP's own listing does. A session with no transcripts yet has no
 * directory: empty. Null when the host has no session file (nothing to filter by).
 */
export function sessionChildIds(sessionFile: string | null): ReadonlySet<string> | null {
  if (!sessionFile?.endsWith(".jsonl")) return null;
  let names: string[];
  try {
    names = readdirSync(sessionFile.slice(0, -".jsonl".length));
  } catch {
    return new Set();
  }
  return new Set(names.filter((name) => name.endsWith(".jsonl") && !name.includes(".bak")).map((name) => name.slice(0, -".jsonl".length)));
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function registrationAgeMs(file: string): number {
  try {
    return Date.now() - statSync(file).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function tryUnlink(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}
