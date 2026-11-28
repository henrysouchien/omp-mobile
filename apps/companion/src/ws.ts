import { randomUUID } from "node:crypto";
import {
  AppProtocolVersion,
  CompanionRoutes,
  KnownCapabilityIds,
  parseMessage,
  probeAppProtocol,
  type ClientMessage,
  type Cursor,
  type HostAvailability,
  type OmpAbortRequest,
  type OmpAnswerRequest,
  type OmpCommandRequest,
  type OmpPromptRequest,
  type OmpSessionNew,
  type OmpSessionSwitch,
  type OmpSubscribe,
  type OmpSubagentTranscriptSubscribe,
  type RequestOutcome,
  type Scope,
  ServerMessage,
  type TerminalAttach,
  type TerminalCreate,
  type TerminalDetach,
  type TerminalInput,
  type TerminalResize,
  type TerminalStatus,
  type TerminalSummary,
  type TerminalTerminate,
} from "@omp-mobile/contracts";
import { TerminalError, type AttachmentExit, type TerminalAttachment, type TmuxAdapter } from "@omp-mobile/terminal";
import type { ServerWebSocket } from "bun";
import { companionCapabilities, hostSupport } from "./capabilities";
import type { HostRegistry, ObservationHandle } from "./hosts";
import { IpcTimeout, type IpcOperation } from "./ipc-client";
import type { Logger } from "./log";
import type { RefusalLog, RefusalReason } from "./refusals";
import type { WireGuard } from "./wire-guard";
import { isInSessionBucket } from "./sessions";
import type { DeviceRecord, DeviceStore } from "./state/devices";
import { SubagentTranscriptError, type SubagentTranscripts, type SubagentTranscriptHandle } from "./subagent-transcripts";

/** Raw bytes per `terminal.output` frame: 12 KiB encodes to exactly 16 KiB of base64. */
export const TERMINAL_FRAME_BYTES = 12 * 1024;
/** Pause terminal output when the socket has this much unsent data... */
export const BACKPRESSURE_PAUSE_BYTES = 1024 * 1024;
/** ...and resume once it drains below this. */
export const BACKPRESSURE_RESUME_BYTES = 256 * 1024;
/** Output held while paused or not yet ready; beyond it the backlog is dropped and tmux repaints the screen once it flows. */
const HELD_BACKLOG_LIMIT = 4 * 1024 * 1024;
const HELLO_TIMEOUT_MS = 10_000;
/** `connection.ping` cadence; clients treat two silent intervals as a dead link. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Largest frame accepted before `connection.hello` succeeds (a hello is a few hundred bytes). */
export const MAX_PRE_HELLO_FRAME_BYTES = 64 * 1024;
/** Unauthenticated sockets held at once; a new one beyond this closes the oldest. */
export const MAX_AWAITING_HELLO = 16;
/** CAN: aborts any escape sequence cut short by a dropped backlog before tmux repaints. */
const CANCEL_SEQUENCE = new Uint8Array([0x18]);

export const WS_CLOSE = {
  unauthenticated: 4401,
  revoked: 4403,
  invalid: 4400,
  helloTimeout: 4408,
  /** RFC 6455 "message too big". */
  tooLarge: 1009,
} as const;

export interface SocketData {
  connectionId: string;
  /** Device authenticated from the upgrade's bearer header, if one was sent. */
  upgradeDeviceId: string | null;
  session: WsSession | null;
}

export interface CompanionContext {
  log: Logger;
  /** Validates and repairs OMP-derived frames before they are sent. */
  wire: WireGuard;
  devices: DeviceStore;
  hosts: HostRegistry;
  subagentTranscripts: SubagentTranscripts;
  tmux: TmuxAdapter;
  sessions: Set<WsSession>;
  /** Sockets still waiting for `connection.hello`, oldest first. */
  awaitingHello: Set<WsSession>;
  /** Where a request or socket turned away before it authenticated is recorded. */
  refusals: RefusalLog;
  /** OMP's sessions root (config `sessionsDir` or OMP's default), re-read per use. */
  sessionsDir(): string;
  /** `connection.ping` cadence override (tests); default {@link HEARTBEAT_INTERVAL_MS}. */
  heartbeatMs?: number;
  /** Kills a tmux session and remembers the generation so attachments report `terminated`, not `exited`. */
  terminateTerminal(terminalId: string, generation: string): Promise<void>;
  wasTerminated(generation: string): boolean;
  /** tmux sessions with `owner: 'omp'` for the ones a live OMP host runs in. */
  listTerminals(): Promise<TerminalSummary[]>;
  getTerminal(terminalId: string): Promise<TerminalSummary | null>;
}

interface Subscription {
  attachmentId: string;
  handle: ObservationHandle;
  /**
   * Last cursor sent. Positions are minted per subscription, strictly increasing across every app.event
   * (host summaries included, which have no IPC seq of their own): each frame gets max(ipcSeq, last + 1).
   */
  cursor: Cursor;
  position: number;
}

interface ChildSubscription {
  attachmentId: string;
  handle: SubagentTranscriptHandle | null;
  position: number;
}

/**
 * Per-socket terminal attachment: coalesces PTY output into ≤16 KiB base64 frames and holds output while the
 * socket is backpressured (see BACKPRESSURE_*).
 */
class TerminalStream {
  seq = 0;
  paused = false;
  /** Output is held until `terminal.status` announced the attachment. */
  ready = false;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private overflowed = false;
  private flushScheduled = false;
  terminating = false;
  attachment: TerminalAttachment | null = null;

  constructor(
    private readonly session: WsSession,
    readonly terminalId: string,
    public generation: string,
    readonly readOnly: boolean,
  ) {}

  push(bytes: Uint8Array): void {
    this.pending.push(bytes);
    this.pendingBytes += bytes.length;
    if (this.paused || !this.ready) {
      if (this.pendingBytes > HELD_BACKLOG_LIMIT) {
        this.pending = [];
        this.pendingBytes = 0;
        this.overflowed = true;
      }
      return;
    }
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setImmediate(() => {
        this.flushScheduled = false;
        this.flush();
      });
    }
  }

  flush(): void {
    if (!this.ready || this.paused || this.pendingBytes === 0 || this.session.isClosed) return;
    const data = Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    let offset = 0;
    while (offset < data.length) {
      const end = Math.min(offset + TERMINAL_FRAME_BYTES, data.length);
      this.session.send({
        t: "terminal.output",
        terminalId: this.terminalId,
        generation: this.generation,
        seq: this.seq++,
        bytes: data.subarray(offset, end).toString("base64"),
      });
      offset = end;
      if (this.session.bufferedAmount() > BACKPRESSURE_PAUSE_BYTES) {
        this.paused = true;
        if (offset < data.length) {
          const rest = data.subarray(offset);
          this.pending = [rest];
          this.pendingBytes = rest.length;
        }
        this.session.log.debug("terminal.paused", { terminalId: this.terminalId });
        this.session.watchBackpressure();
        return;
      }
    }
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.session.log.debug("terminal.resumed", { terminalId: this.terminalId, overflowed: this.overflowed });
    this.release();
  }

  /** `terminal.status` announced the attachment: held output may flow. */
  start(): void {
    this.ready = true;
    this.release();
  }

  private release(): void {
    if (this.paused || !this.ready) return;
    if (this.overflowed) {
      this.overflowed = false;
      this.push(CANCEL_SEQUENCE);
      void this.attachment?.redraw();
    }
    this.flush();
  }
}

export class WsSession {
  device: DeviceRecord | null = null;
  scope: Scope | null = null;
  grants = { ompObserve: false, terminal: false };
  private state: "awaiting-hello" | "ready" | "closed" = "awaiting-hello";
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly childSubscriptions = new Map<string, ChildSubscription>();
  private readonly terminals = new Map<string, TerminalStream>();
  private helloTimer: Timer | null;
  private resumeTimer: Timer | null = null;
  private heartbeatTimer: Timer | undefined;
  /** Pings sent since the client last answered one. */
  private unansweredPings = 0;
  private pingCount = 0;

  constructor(
    private readonly ws: ServerWebSocket<SocketData>,
    private readonly ctx: CompanionContext,
  ) {
    this.helloTimer = setTimeout(() => this.refuse("no-hello", "unauthenticated", "no connection.hello received", WS_CLOSE.helloTimeout), HELLO_TIMEOUT_MS);
    ctx.awaitingHello.add(this);
    if (ctx.awaitingHello.size > MAX_AWAITING_HELLO) {
      const oldest = ctx.awaitingHello.values().next().value!;
      oldest.refuse("no-hello", "unauthenticated", "too many connections waiting for connection.hello", WS_CLOSE.helloTimeout);
    }
  }

  get log(): Logger {
    return this.ctx.log;
  }

  get isClosed(): boolean {
    return this.state === "closed";
  }

  get connectionId(): string {
    return this.ws.data.connectionId;
  }

  bufferedAmount(): number {
    return this.ws.getBufferedAmount();
  }

  /**
   * Every frame goes through the wire guard (terminal output excepted: tmux bytes, never OMP data, and the hot path):
   * a frame the app's parser would reject is repaired, or dropped and never sent. A dropped OMP event leaves the
   * client's view behind, so it is told to resubscribe (the same `app.resync-required` a lost raw event causes);
   * a dropped host summary is not worth one, the next one or the Home poll carries it.
   */
  send(message: ServerMessage): void {
    if (this.state === "closed") return;
    if (message.t === "terminal.output") {
      this.ws.send(JSON.stringify(message));
      return;
    }
    const encoded = this.ctx.wire.encode(ServerMessage, message, { source: message.t, hostGeneration: wireGeneration(message) });
    if (encoded) {
      this.ws.send(encoded.text);
    } else if (message.t === "app.snapshot" && message.cursor.scope === "omp.subagent-transcript") {
      const snapshot = message.bodies.find((body) => body.ns === "omp.subagent-transcript");
      if (snapshot?.ns === "omp.subagent-transcript") this.send({
        t: "app.event", schemaVersion: 1, scope: message.scope, attachmentId: message.attachmentId,
        cursor: message.cursor, completeness: "live-partial",
        body: { ns: "omp.subagent-transcript-status", observationId: snapshot.observationId, state: "incomplete", code: "read-failed", detail: "the companion could not encode the transcript snapshot" },
      });
    } else if (message.t === "app.event" && message.body.ns !== "omp.host") {
      this.send({ t: "app.resync-required", scope: message.scope, cursor: message.cursor, reason: "gap" });
    }
  }

  /** Sends `connection.error` and closes the socket. */
  fail(code: "unauthenticated" | "revoked" | "forbidden" | "invalid-message" | "unsupported-schema" | "scope-mismatch", detail: string, closeCode: number): void {
    if (this.state === "closed") return;
    this.send({ t: "connection.error", code, detail });
    this.ws.close(closeCode, code);
    this.dispose();
  }

  /** Turns away a socket that has not completed `connection.hello`: logs why, then fails it. */
  private refuse(reason: RefusalReason, code: "unauthenticated" | "revoked" | "invalid-message" | "scope-mismatch" | "unsupported-schema", detail: string, closeCode: number, deviceId: string | null = null): void {
    if (this.state === "closed") return;
    this.ctx.refusals.record({ reason, route: CompanionRoutes.socket, deviceId });
    this.fail(code, detail, closeCode);
  }

  async onMessage(raw: string | Buffer): Promise<void> {
    if (this.state === "closed") return;
    if (this.state === "awaiting-hello" && (typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength) > MAX_PRE_HELLO_FRAME_BYTES) {
      this.refuse("bad-hello", "invalid-message", `frames before connection.hello are limited to ${MAX_PRE_HELLO_FRAME_BYTES} bytes`, WS_CLOSE.tooLarge);
      return;
    }
    const text = typeof raw === "string" ? raw : raw.toString("utf8");
    const parsed = parseMessage(text, "client");
    if (!parsed.ok) {
      if (this.state === "awaiting-hello") {
        // An app on another protocol version is told so, and which side to update, not that its hello is malformed.
        const version = helloVersion(text);
        const probe = version === undefined ? "malformed" : probeAppProtocol(version);
        if (probe === "peer-older" || probe === "peer-newer") {
          this.refuse(
            "wrong-version",
            "unsupported-schema",
            `this companion speaks app protocol ${AppProtocolVersion} and the app sent ${String(version)}: update the ${probe === "peer-older" ? "app" : "companion"}`,
            WS_CLOSE.invalid,
          );
          return;
        }
        this.refuse("bad-hello", "invalid-message", `first frame must be a valid connection.hello: ${parsed.error}`, WS_CLOSE.invalid);
        return;
      }
      const clientOperationId = extractOperationId(text);
      if (clientOperationId) this.result(clientOperationId, null, "rejected", "invalid-message", parsed.error);
      else this.send({ t: "connection.error", code: "invalid-message", detail: parsed.error });
      return;
    }
    const message = parsed.message;
    if (this.state === "awaiting-hello") {
      if (message.t !== "connection.hello") {
        this.refuse("bad-hello", "unauthenticated", "the first frame must be connection.hello", WS_CLOSE.unauthenticated);
        return;
      }
      await this.onHello(message);
      return;
    }
    try {
      await this.dispatch(message);
    } catch (error) {
      this.log.error("ws.dispatch-failed", { type: message.t, error: String(error) });
      if ("clientOperationId" in message) this.result(message.clientOperationId, null, "unknown", "internal", "companion error");
    }
  }

  private async onHello(hello: Extract<ClientMessage, { t: "connection.hello" }>): Promise<void> {
    const auth = this.ctx.devices.authenticate(hello.deviceCredential);
    if (!auth.ok) {
      if (auth.code === "revoked") this.refuse("revoked", "revoked", "device revoked", WS_CLOSE.revoked, auth.deviceId);
      else this.refuse("unknown-token", "unauthenticated", "invalid device credential", WS_CLOSE.unauthenticated);
      return;
    }
    const device = auth.device;
    const upgradeDeviceId = this.ws.data.upgradeDeviceId;
    if (hello.authSessionId !== device.deviceId || (upgradeDeviceId !== null && upgradeDeviceId !== device.deviceId)) {
      this.refuse("wrong-device", "unauthenticated", "credential does not belong to this device", WS_CLOSE.unauthenticated, device.deviceId);
      return;
    }
    if (hello.scope.product !== "omp") {
      this.refuse("wrong-product", "scope-mismatch", "this companion serves product omp only", WS_CLOSE.invalid, device.deviceId);
      return;
    }
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;
    this.ctx.awaitingHello.delete(this);
    this.device = device;
    this.scope = hello.scope;
    this.grants = {
      ompObserve: hello.want.includes("omp.observe"),
      terminal: hello.want.includes("terminal") && device.terminalAllowed,
    };
    await this.ctx.hosts.scan();
    const selected = this.ctx.hosts.list()[0] ?? null;
    const lastKnown = this.ctx.hosts.lastKnownHost();
    const host: HostAvailability = selected
      ? { available: true, hostId: selected.hostId, generation: selected.hostGeneration }
      : lastKnown
        ? { available: false, unavailableReason: "stopped", hostId: lastKnown.hostId, generation: lastKnown.generation }
        : { available: false, unavailableReason: "unprepared-host" };
    this.state = "ready";
    this.ctx.sessions.add(this);
    const beatMs = this.ctx.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => this.beat(beatMs), beatMs);
    this.send({
      t: "connection.ready",
      scope: hello.scope,
      attachmentId: this.connectionId,
      host,
      capabilities: companionCapabilities(selected),
      grants: this.grants,
    });
    this.log.info("ws.ready", { connectionId: this.connectionId, deviceId: device.deviceId, grants: this.grants });
  }

  /**
   * One heartbeat: a client that left two pings unanswered is gone without a close (sleep, dead route); its socket
   * is closed so its subscriptions and attachments are released. Clients that predate pongs never answer, so the
   * close only applies once this client has answered at least one ping.
   */
  private beat(intervalMs: number): void {
    if (this.state !== "ready") return;
    if (this.unansweredPings >= 2 && this.pingCount > this.unansweredPings) {
      this.log.info("ws.heartbeat-timeout", { connectionId: this.connectionId, deviceId: this.device?.deviceId ?? null });
      this.ws.close(1001, "heartbeat timeout");
      this.dispose();
      return;
    }
    this.pingCount += 1;
    this.unansweredPings += 1;
    this.send({ t: "connection.ping", id: `beat-${this.pingCount}`, intervalMs });
  }

  private async dispatch(message: ClientMessage): Promise<void> {
    switch (message.t) {
      case "connection.hello":
        this.send({ t: "connection.error", code: "invalid-message", detail: "already connected" });
        return;
      case "connection.pong":
        this.unansweredPings = 0;
        return;
      case "omp.subscribe":
        this.subscribe(message);
        return;
      case "omp.unsubscribe": {
        const sub = this.subscriptions.get(message.hostGeneration);
        sub?.handle.close();
        this.subscriptions.delete(message.hostGeneration);
        this.result(message.clientOperationId, message.hostGeneration, sub ? "accepted" : "rejected", sub ? undefined : "not-found");
        return;
      }
      case "omp.subagent-transcript.subscribe":
        await this.subscribeChild(message);
        return;
      case "omp.subagent-transcript.unsubscribe": {
        const sub = this.childSubscriptions.get(message.observationId);
        sub?.handle?.close();
        this.childSubscriptions.delete(message.observationId);
        this.result(message.clientOperationId, null, sub ? "accepted" : "rejected", sub ? undefined : "not-found");
        return;
      }
      case "omp.prompt":
      case "omp.abort":
      case "omp.session.new":
      case "omp.session.switch":
      case "omp.answer":
      case "omp.command":
        await this.forwardCommand(message);
        return;
      case "terminal.create":
        await this.terminalCreate(message);
        return;
      case "terminal.attach":
        await this.terminalAttach(message);
        return;
      case "terminal.input":
        this.terminalInput(message);
        return;
      case "terminal.resize":
        await this.terminalResize(message);
        return;
      case "terminal.detach":
        await this.terminalDetach(message);
        return;
      case "terminal.terminate":
        await this.terminalTerminate(message);
        return;
    }
  }

  private result(
    clientOperationId: string,
    targetGeneration: string | null,
    outcome: RequestOutcome,
    code?: string,
    detail?: string,
  ): void {
    this.send({
      t: "request.result",
      clientOperationId,
      targetGeneration,
      outcome,
      ...(code ? { code } : {}),
      ...(detail ? { detail } : {}),
    });
  }

  // ── OMP observation ────────────────────────────────────────────────────────────────────────────────

  private subscribe(message: OmpSubscribe): void {
    const generation = message.hostGeneration;
    if (!this.grants.ompObserve) {
      this.result(message.clientOperationId, generation, "rejected", "forbidden", "omp.observe was not requested in connection.hello");
      return;
    }
    const host = this.ctx.hosts.get(generation);
    if (!host) {
      this.result(message.clientOperationId, generation, "rejected", "stale-generation", "no live host with this generation");
      return;
    }
    // One subscription per host per socket: a repeat subscribe replaces it with a fresh snapshot.
    this.subscriptions.get(generation)?.handle.close();
    this.subscriptions.delete(generation);
    const scope = this.scope!;
    const attachmentId = `obs_${randomUUID()}`;
    const moveTo = (sub: Subscription, position: number): Cursor => {
      sub.position = position;
      sub.cursor = {
        scope: "omp.observation",
        generation,
        position: String(position),
        retention: "host-snapshot-plus-deltas",
      };
      return sub.cursor;
    };
    const handle = this.ctx.hosts.observe(generation, {
      snapshot: (snapshot, seq, summary) => {
        const sub = this.subscriptions.get(generation);
        if (sub?.handle !== handle) return;
        this.send({
          t: "app.snapshot",
          schemaVersion: 1,
          scope,
          attachmentId,
          // The snapshot always comes first, so its seq is the subscription's starting position.
          cursor: moveTo(sub, seq),
          completeness: "settled-snapshot",
          // The summary rides along: the phone ignores events until the snapshot, so a change meanwhile is only here.
          bodies: [snapshot, summary],
        });
      },
      event: (seq, body) => {
        const sub = this.subscriptions.get(generation);
        if (sub?.handle !== handle) return;
        this.send({ t: "app.event", schemaVersion: 1, scope, attachmentId, cursor: moveTo(sub, Math.max(seq, sub.position + 1)), completeness: "live-partial", body });
      },
      host: (summary) => {
        const sub = this.subscriptions.get(generation);
        if (sub?.handle !== handle) return;
        this.send({ t: "app.event", schemaVersion: 1, scope, attachmentId, cursor: moveTo(sub, sub.position + 1), completeness: "live-partial", body: summary });
      },
      end: (reason) => {
        const sub = this.subscriptions.get(generation);
        if (sub?.handle !== handle) return;
        this.subscriptions.delete(generation);
        this.send({ t: "app.resync-required", scope, cursor: sub.cursor, reason });
      },
    });
    if (!handle) {
      this.result(message.clientOperationId, generation, "rejected", "stale-generation", "no live host with this generation");
      return;
    }
    this.subscriptions.set(generation, {
      attachmentId,
      handle,
      cursor: { scope: "omp.observation", generation, position: "0", retention: "host-snapshot-plus-deltas" },
      position: 0,
    });
  }

  /** Independent child attachments never reuse or replace the main host subscription. */
  private async subscribeChild(message: OmpSubagentTranscriptSubscribe): Promise<void> {
    if (!this.grants.ompObserve) {
      this.result(message.clientOperationId, null, "rejected", "forbidden", "omp.observe was not requested in connection.hello");
      return;
    }
    const scope = this.scope!;
    if (message.scope.product !== scope.product || message.scope.environment !== scope.environment || message.scope.principal !== scope.principal) {
      this.result(message.clientOperationId, null, "rejected", "scope-mismatch", "the child subscription scope does not match this connection");
      return;
    }
    const observationId = message.observationId;
    this.childSubscriptions.get(observationId)?.handle?.close();
    const sub: ChildSubscription = { attachmentId: `child_obs_${randomUUID()}`, handle: null, position: 0 };
    this.childSubscriptions.set(observationId, sub);
    const cursor = (): Cursor => ({
      scope: "omp.subagent-transcript",
      generation: sub.handle!.generation,
      position: String(++sub.position),
      retention: "file-snapshot-replace",
    });
    try {
      const handle = await this.ctx.subagentTranscripts.observe(message.target, {
        snapshot: (snapshot) => {
          if (this.childSubscriptions.get(observationId) !== sub || !sub.handle) return;
          this.send({
            t: "app.snapshot", schemaVersion: 1, scope, attachmentId: sub.attachmentId, cursor: cursor(),
            completeness: "settled-snapshot",
            bodies: [{ ...snapshot, observationId, target: message.target }],
          });
        },
        status: (status) => {
          if (this.childSubscriptions.get(observationId) !== sub || !sub.handle) return;
          this.send({
            t: "app.event", schemaVersion: 1, scope, attachmentId: sub.attachmentId, cursor: cursor(),
            completeness: "live-partial", body: { ...status, observationId },
          });
        },
      });
      if (this.isClosed || this.childSubscriptions.get(observationId) !== sub) { handle.close(); return; }
      sub.handle = handle;
      this.result(message.clientOperationId, null, "accepted");
      handle.start();
    } catch (error) {
      if (this.childSubscriptions.get(observationId) !== sub) return;
      this.childSubscriptions.delete(observationId);
      this.result(message.clientOperationId, null, "rejected", error instanceof SubagentTranscriptError ? error.code : "read-failed", error instanceof SubagentTranscriptError ? error.message : "the session journal could not be read");
    }
  }

  private async forwardCommand(message: OmpForwarded): Promise<void> {
    const generation = message.hostGeneration;
    if (!this.grants.ompObserve) {
      this.result(message.clientOperationId, generation, "rejected", "forbidden", "omp.observe was not requested in connection.hello");
      return;
    }
    const host = this.ctx.hosts.get(generation);
    if (!host) {
      this.result(message.clientOperationId, generation, "rejected", "stale-generation", "no live host with this generation");
      return;
    }
    if ("logicalSessionId" in message && host.logicalSessionId !== message.logicalSessionId) {
      this.result(message.clientOperationId, generation, "rejected", "stale-generation", "the host switched to another logical session");
      return;
    }
    if (message.t === "omp.session.switch" && !isInSessionBucket(this.ctx.sessionsDir(), host.cwd, message.sessionFile)) {
      this.result(message.clientOperationId, generation, "rejected", "forbidden", "sessionFile is not one of this host's project sessions");
      return;
    }
    // A bridge answers frames it does not know with ipc.error, which ends the connection: only forward operations the
    // host advertises (plain prompts and aborts predate the manifest entries and are always forwarded).
    const required = requiredCapability(message);
    if (required && hostSupport(host, required) === "unsupported") {
      this.result(message.clientOperationId, generation, "rejected", "capability-unsupported", `this OMP bridge does not support ${required}`);
      return;
    }
    try {
      const reply = await this.ctx.hosts.command(generation, ipcFrame(message));
      if (!reply) {
        this.result(message.clientOperationId, generation, "rejected", "stale-generation", "no live host with this generation");
        return;
      }
      // The bridge answers `unknown`/`sent` when OMP took the prompt but has shown no receipt within its window.
      if (reply.outcome === "unknown" && reply.code === "sent") this.result(message.clientOperationId, generation, "sent");
      else this.result(message.clientOperationId, generation, reply.outcome === "admitted" ? "accepted" : reply.outcome, reply.code, reply.detail);
    } catch (error) {
      this.log.warn("omp.command-unknown", { type: message.t, hostGeneration: generation, error: String(error) });
      if (error instanceof IpcTimeout) this.result(message.clientOperationId, generation, "unknown", "timeout", "the bridge did not answer in time");
      else this.result(message.clientOperationId, generation, "unknown", "host-unavailable", "the bridge did not answer");
    }
  }

  // ── Terminal channel ───────────────────────────────────────────────────────────────────────────────

  private requireTerminalGrant(clientOperationId: string, target: string | null): boolean {
    if (this.grants.terminal) return true;
    this.result(clientOperationId, target, "rejected", "forbidden", "terminal permission is not granted to this device");
    return false;
  }

  private stale(clientOperationId: string, terminalId: string, generation: string, currentGeneration: string | null): void {
    this.send({ t: "terminal.stale", clientOperationId, terminalId, generation, currentGeneration, outcome: "rejected" });
  }

  /** Current live generation of a terminal (null if gone), for `terminal.stale` replies. */
  private async currentGeneration(terminalId: string): Promise<string | null> {
    return (await this.ctx.tmux.get(terminalId))?.generation ?? null;
  }

  private async terminalCreate(message: TerminalCreate): Promise<void> {
    if (!this.requireTerminalGrant(message.clientOperationId, null)) return;
    try {
      const summary = await this.ctx.tmux.create({ name: message.name, cols: message.grid?.cols, rows: message.grid?.rows });
      this.result(message.clientOperationId, summary.generation, "accepted", undefined, `created ${summary.terminalId}`);
    } catch (error) {
      const code = error instanceof TerminalError && error.code === "invalid-request" ? "invalid-message" : "internal";
      this.result(message.clientOperationId, null, "rejected", code, error instanceof Error ? error.message : String(error));
    }
  }

  private async terminalAttach(message: TerminalAttach): Promise<void> {
    if (!this.requireTerminalGrant(message.clientOperationId, message.expectedGeneration ?? null)) return;
    const previous = this.terminals.get(message.terminalId);
    if (previous) {
      this.terminals.delete(message.terminalId);
      await previous.attachment?.detach();
    }
    const grid = message.grid ?? { cols: 80, rows: 24 };
    const stream = new TerminalStream(this, message.terminalId, message.expectedGeneration ?? "pending", message.readOnly);
    this.terminals.set(message.terminalId, stream);
    let attachment: TerminalAttachment;
    try {
      attachment = await this.ctx.tmux.attach(message.terminalId, {
        cols: grid.cols,
        rows: grid.rows,
        expectedGeneration: message.expectedGeneration,
        readOnly: message.readOnly,
        onData: (bytes) => stream.push(bytes),
        onExit: (exit) => void this.onAttachmentExit(stream, exit),
      });
    } catch (error) {
      if (this.terminals.get(message.terminalId) === stream) this.terminals.delete(message.terminalId);
      if (error instanceof TerminalError && (error.code === "stale-generation" || error.code === "not-found")) {
        this.stale(message.clientOperationId, message.terminalId, message.expectedGeneration ?? "unknown", error.currentGeneration);
        return;
      }
      this.log.warn("terminal.attach-failed", { terminalId: message.terminalId, error: String(error) });
      this.result(message.clientOperationId, message.expectedGeneration ?? null, "rejected", "internal", "tmux attach failed");
      return;
    }
    stream.generation = attachment.generation;
    stream.attachment = attachment;
    if (this.state === "closed" || this.terminals.get(message.terminalId) !== stream) {
      await attachment.detach();
      return;
    }
    const summary = await this.ctx.getTerminal(message.terminalId);
    this.send({
      t: "terminal.status",
      terminalId: message.terminalId,
      generation: attachment.generation,
      status: "attached",
      grid,
      owner: summary?.owner ?? "unknown",
      managedController: "phone",
      independentLocalInputPossible: true,
    });
    this.log.info("terminal.attached", { connectionId: this.connectionId, terminalId: message.terminalId, readOnly: message.readOnly });
    stream.start();
  }

  private async onAttachmentExit(stream: TerminalStream, exit: AttachmentExit): Promise<void> {
    stream.flush();
    if (this.terminals.get(stream.terminalId) === stream) this.terminals.delete(stream.terminalId);
    if (this.state === "closed") return;
    let status: TerminalStatus = "detached";
    if (!exit.requested) {
      if (stream.terminating || this.ctx.wasTerminated(stream.generation)) status = "terminated";
      else if ((await this.currentGeneration(stream.terminalId)) !== stream.generation) status = "exited";
    }
    const summary = await this.ctx.getTerminal(stream.terminalId);
    this.send({
      t: "terminal.status",
      terminalId: stream.terminalId,
      generation: stream.generation,
      status,
      owner: summary?.owner ?? "unknown",
      managedController: "none",
      independentLocalInputPossible: true,
      exit: { code: exit.code, signal: exit.signal },
    });
  }

  /** Resolves the attachment addressed by a fenced message, replying `terminal.stale`/`request.result` otherwise. */
  private async fenced(message: TerminalInput | TerminalResize | TerminalDetach): Promise<TerminalStream | null> {
    if (!this.requireTerminalGrant(message.clientOperationId, message.generation)) return null;
    const stream = this.terminals.get(message.terminalId);
    if (stream?.attachment && stream.generation === message.generation && !stream.attachment.closed) return stream;
    if (stream?.attachment && stream.generation !== message.generation) {
      this.stale(message.clientOperationId, message.terminalId, message.generation, stream.generation);
      return null;
    }
    const current = await this.currentGeneration(message.terminalId);
    if (current !== message.generation) {
      this.stale(message.clientOperationId, message.terminalId, message.generation, current);
      return null;
    }
    this.result(message.clientOperationId, message.generation, "rejected", "not-found", "this socket is not attached to the terminal");
    return null;
  }

  private terminalInput(message: TerminalInput): void {
    // Synchronous fast path so keystrokes keep their order; the async fence only runs on a miss.
    const stream = this.terminals.get(message.terminalId);
    if (!(this.grants.terminal && stream?.attachment && stream.generation === message.generation && !stream.attachment.closed)) {
      void this.fenced(message);
      return;
    }
    if (stream.readOnly) {
      this.result(message.clientOperationId, message.generation, "rejected", "forbidden", "attachment is read-only");
      return;
    }
    stream.attachment.write(Buffer.from(message.bytes, "base64"));
    this.result(message.clientOperationId, message.generation, "accepted");
  }

  private async terminalResize(message: TerminalResize): Promise<void> {
    const stream = await this.fenced(message);
    if (!stream?.attachment) return;
    await stream.attachment.resize(message.grid.cols, message.grid.rows, message.role);
    this.result(message.clientOperationId, message.generation, "accepted");
  }

  private async terminalDetach(message: TerminalDetach): Promise<void> {
    const stream = await this.fenced(message);
    if (!stream?.attachment) return;
    await stream.attachment.detach();
    this.result(message.clientOperationId, message.generation, "accepted");
  }

  private async terminalTerminate(message: TerminalTerminate): Promise<void> {
    if (!this.requireTerminalGrant(message.clientOperationId, message.generation)) return;
    const stream = this.terminals.get(message.terminalId);
    if (stream?.generation === message.generation) stream.terminating = true;
    try {
      await this.ctx.terminateTerminal(message.terminalId, message.generation);
    } catch (error) {
      if (stream) stream.terminating = false;
      if (error instanceof TerminalError && (error.code === "stale-generation" || error.code === "not-found")) {
        this.stale(message.clientOperationId, message.terminalId, message.generation, error.currentGeneration);
        return;
      }
      throw error;
    }
    this.result(message.clientOperationId, message.generation, "accepted");
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────────────────────────────

  /** Called from the websocket `drain` handler and while any stream is paused. */
  onDrain(): void {
    if (this.bufferedAmount() >= BACKPRESSURE_RESUME_BYTES) return;
    for (const stream of this.terminals.values()) stream.resume();
  }

  /** Polls the send buffer while output is paused (drain alone may not fire again below the resume mark). */
  watchBackpressure(): void {
    const anyPaused = [...this.terminals.values()].some((s) => s.paused);
    if (anyPaused && !this.resumeTimer) {
      this.resumeTimer = setInterval(() => {
        this.onDrain();
        if (![...this.terminals.values()].some((s) => s.paused) && this.resumeTimer) {
          clearInterval(this.resumeTimer);
          this.resumeTimer = null;
        }
      }, 20);
    }
  }

  /** Socket closed: end subscriptions and detach every attachment (tmux sessions keep running). */
  dispose(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.ctx.sessions.delete(this);
    this.ctx.awaitingHello.delete(this);
    if (this.helloTimer) clearTimeout(this.helloTimer);
    if (this.resumeTimer) clearInterval(this.resumeTimer);
    clearInterval(this.heartbeatTimer);
    for (const sub of this.subscriptions.values()) sub.handle.close();
    this.subscriptions.clear();
    for (const sub of this.childSubscriptions.values()) sub.handle?.close();
    this.childSubscriptions.clear();
    for (const stream of this.terminals.values()) void stream.attachment?.detach();
    this.terminals.clear();
    this.log.info("ws.closed", { connectionId: this.connectionId, deviceId: this.device?.deviceId ?? null });
  }
}

/** The `schemaVersion` of a frame that says it is a `connection.hello`, whatever else it holds; undefined otherwise. */
function helloVersion(text: string): unknown {
  try {
    const raw: unknown = JSON.parse(text);
    return typeof raw === "object" && raw !== null && "t" in raw && raw.t === "connection.hello" && "schemaVersion" in raw ? raw.schemaVersion : undefined;
  } catch {
    return undefined;
  }
}

function extractOperationId(text: string): string | null {
  try {
    const value = JSON.parse(text) as { clientOperationId?: unknown };
    return typeof value.clientOperationId === "string" && value.clientOperationId.length > 0 && value.clientOperationId.length <= 128
      ? value.clientOperationId
      : null;
  } catch {
    return null;
  }
}

/** The host generation a frame concerns, for the wire guard's log lines. */
function wireGeneration(message: ServerMessage): string | null {
  switch (message.t) {
    case "app.snapshot":
    case "app.event":
    case "app.resync-required":
      return message.cursor.generation;
    case "request.result":
      return message.targetGeneration;
    case "connection.ready":
      return message.host.generation ?? null;
    default:
      return null;
  }
}

/** WS requests the companion forwards to the host's bridge as one `ipc.*` frame answered by `ipc.result`. */
type OmpForwarded = OmpPromptRequest | OmpAbortRequest | OmpSessionNew | OmpSessionSwitch | OmpAnswerRequest | OmpCommandRequest;

function requiredCapability(message: OmpForwarded): string | null {
  switch (message.t) {
    case "omp.prompt":
      return message.mode === "steer" ? KnownCapabilityIds.ompPromptSteer : message.mode === "followUp" ? KnownCapabilityIds.ompPromptFollowUp : null;
    case "omp.abort":
      return null;
    case "omp.session.new":
      return KnownCapabilityIds.ompSessionNew;
    case "omp.session.switch":
      return KnownCapabilityIds.ompSessionSwitch;
    case "omp.answer":
      return KnownCapabilityIds.ompAnswerUi;
    case "omp.command":
      return KnownCapabilityIds.ompCommand;
  }
}

/** The bridge frame for a forwarded WS request (same operation id; the bridge answers with `ipc.result`). */
function ipcFrame(message: OmpForwarded): IpcOperation {
  const { clientOperationId } = message;
  switch (message.t) {
    case "omp.prompt":
      return { t: "ipc.prompt", clientOperationId, logicalSessionId: message.logicalSessionId, text: message.text, mode: message.mode };
    case "omp.abort":
      return { t: "ipc.abort", clientOperationId, logicalSessionId: message.logicalSessionId };
    case "omp.session.new":
      return { t: "ipc.session.new", clientOperationId };
    case "omp.session.switch":
      return { t: "ipc.session.switch", clientOperationId, sessionFile: message.sessionFile };
    case "omp.answer":
      return { t: "ipc.answer", clientOperationId, logicalSessionId: message.logicalSessionId, interactionId: message.interactionId, answer: message.answer };
    case "omp.command":
      return { t: "ipc.command", clientOperationId, logicalSessionId: message.logicalSessionId, command: message.command };
  }
}
