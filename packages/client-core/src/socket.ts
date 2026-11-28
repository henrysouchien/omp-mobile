import {
  type AuthErrorCode,
  type ClientMessage,
  ClientMessage as ClientMessageSchema,
  type Handshake,
  type HandshakeOk,
  parseWith,
  RequestResult,
  type ServerMessage,
  ServerMessage as ServerMessageSchema,
} from "@omp-mobile/contracts";
import { APP_OUTDATED, ClientError, COMPANION_OUTDATED, PROTOCOL_MISMATCH } from "./errors";
import type {
  ConnectionState,
  PlatformServices,
  Timers,
  WebSocketCloseEventLike,
  WebSocketLike,
  WebSocketMessageEventLike,
} from "./types";
import { WireReader } from "./wire";

/**
 * Result of the HTTP credential probe that precedes every (re)connect attempt. `mismatch` is an unreadable answer;
 * the two `*_OUTDATED` codes are a readable one from a companion on another protocol version.
 */
export type Preflight = "ok" | "revoked" | "mismatch" | "retry" | typeof APP_OUTDATED | typeof COMPANION_OUTDATED;

export interface SocketOwnerOptions {
  services: PlatformServices;
  /** The client's reader of companion messages; one is made from `services.log` when absent. */
  reader?: WireReader;
  url(): string;
  headers(): Record<string, string>;
  hello(): Handshake;
  /**
   * `GET /v1/me`: a 401 (or an unreadable body) stops reconnecting for good instead of hammering the companion.
   * The signal aborts when the attempt is replaced or the owner stops.
   */
  preflight(signal: AbortSignal): Promise<Preflight>;
  onState(state: ConnectionState): void;
  onReady(ok: HandshakeOk): void;
  onMessage(msg: ServerMessage): void;
  /**
   * A frame after the handshake could not be read even tolerantly. `generation` is its `cursor.generation` when it
   * names one (an observation snapshot/event), so the owner can surface the failure on that session instead of
   * waiting forever for a snapshot that was dropped. Not called for an unreadable `request.result` (delivered to
   * `onMessage` as outcome `unknown`) or an unreadable event marked `advisory` (dropped).
   */
  onInvalidFrame?(frame: { t: string | null; generation: string | null; cursorScope: string | null; observationIds: string[]; issue: string }): void;
  /** A socket was lost (or closed by `stop`); `willReconnect` says whether a retry is scheduled. */
  onDrop(willReconnect: boolean): void;
}

/** Retry delays: the cap is 5 s while the app is in the foreground, 30 s in the background. */
export const BackoffMs = { initial: 500, foregroundMax: 5_000, backgroundMax: 30_000 } as const;
/** Covers both the transport opening and the companion accepting `connection.hello`. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Companion default, used before its first advertised `connection.ping` interval arrives. */
const DEFAULT_HEARTBEAT_MS = 15_000;
/** Added to two ping intervals before a silent socket is declared dead (timer drift, a slow frame). */
const HEARTBEAT_SLACK_MS = 2_000;

/** Exponential from 0.5 s up to `max` with ±25 % jitter, never above `max`; `attempt` starts at 1. */
export function backoffDelay(attempt: number, random: () => number, max: number): number {
  const base = Math.min(max, BackoffMs.initial * 2 ** Math.max(0, attempt - 1));
  return Math.min(max, Math.round(base * (0.75 + 0.5 * random())));
}

interface FrameIdentity {
  t: string | null;
  generation: string | null;
  cursorScope: string | null;
  observationIds: string[];
  /** An `app.event` its sender marked `advisory: true`: missing it leaves no gap. */
  advisory: boolean;
  /** The request a `request.result` answers, and the generation it was fenced to, when the frame names them. */
  operationId: string | null;
  targetGeneration: string | null;
}

/** Best-effort routing identity only; unreadable bodies never enter either observation reducer. */
function frameIdentity(data: unknown): FrameIdentity {
  const empty: FrameIdentity = { t: null, generation: null, cursorScope: null, observationIds: [], advisory: false, operationId: null, targetGeneration: null };
  try {
    const raw: unknown = JSON.parse(typeof data === "string" ? data : String(data));
    if (typeof raw !== "object" || raw === null) return empty;
    const t = "t" in raw ? raw.t : null;
    const cursor = "cursor" in raw && typeof raw.cursor === "object" && raw.cursor !== null ? raw.cursor : null;
    const body = "body" in raw ? raw.body : null;
    const bodies = "bodies" in raw ? raw.bodies : null;
    const candidates = Array.isArray(bodies) ? bodies : [body];
    const observationIds = candidates.flatMap((candidate) => {
      if (typeof candidate !== "object" || candidate === null || !("observationId" in candidate)) return [];
      const id = candidate.observationId;
      return typeof id === "string" ? [id] : [];
    });
    const isResult = t === "request.result";
    return {
      t: typeof t === "string" ? t : null,
      generation: cursor && "generation" in cursor && typeof cursor.generation === "string" ? cursor.generation : null,
      cursorScope: cursor && "scope" in cursor && typeof cursor.scope === "string" ? cursor.scope : null,
      observationIds,
      advisory: t === "app.event" && "advisory" in raw && raw.advisory === true,
      operationId: isResult && "clientOperationId" in raw && typeof raw.clientOperationId === "string" ? raw.clientOperationId : null,
      targetGeneration: isResult && "targetGeneration" in raw && typeof raw.targetGeneration === "string" && raw.targetGeneration !== "" ? raw.targetGeneration : null,
    };
  } catch {
    return empty;
  }
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  // The handle is whatever this object's setTimeout returned; the platform accepts it back unchanged.
  clearTimeout: (handle) => clearTimeout(handle as number),
};

interface Deferred {
  resolve(): void;
  reject(error: ClientError): void;
}

/** The single WebSocket owner for one environment: handshake, reconnect with backoff, frame validation. */
export class SocketOwner {
  private readonly opts: SocketOwnerOptions;
  private readonly timers: Timers;
  private readonly random: () => number;
  private running = false;
  private ws: WebSocketLike | null = null;
  private handshakeDone = false;
  private attempt = 0;
  private timer: unknown = null;
  private foreground = true;
  /** Bumped for each attempt and when abandoning one: stale async continuations compare against it. */
  private epoch = 0;
  private preflightAbort: AbortController | null = null;
  private first: Deferred | null = null;
  private firstPromise: Promise<void> | null = null;
  /** Bounds the transport open and hello/ready exchange together. */
  private deadline: unknown = null;
  /** Armed at ready, then refreshed by every valid frame. */
  private watchdog: unknown = null;
  /** Starts with the companion default, then follows its advertised ping interval. */
  private beatMs = DEFAULT_HEARTBEAT_MS;

  private readonly reader: WireReader;

  constructor(opts: SocketOwnerOptions) {
    this.opts = opts;
    this.reader = opts.reader ?? new WireReader(opts.services.log);
    this.timers = opts.services.timers ?? defaultTimers;
    this.random = opts.services.random ?? Math.random;
  }

  get isReady(): boolean {
    return this.ws !== null && this.handshakeDone;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Resolves at the first `connection.ready`; rejects if the first attempt fails (retries continue unless fatal). */
  start(): Promise<void> {
    if (this.running && this.firstPromise) return this.firstPromise;
    if (this.running) return Promise.resolve();
    this.running = true;
    this.attempt = 0;
    this.firstPromise = new Promise<void>((resolve, reject) => {
      this.first = { resolve, reject };
    });
    this.opts.onState({ kind: "connecting" });
    void this.runAttempt();
    return this.firstPromise;
  }

  /** Closes the socket and cancels retries; state is left to the caller. */
  stop(reason = "client.disconnected"): void {
    if (!this.running) return;
    this.running = false;
    this.epoch++;
    this.cancelPreflight();
    this.clearRetry();
    if (this.discardSocket(1000, "client closing")) this.opts.onDrop(false);
    this.settleFirst(new ClientError(reason, "connection stopped before it was ready"));
  }

  /**
   * Foreground accelerates backoff. After real background, abandon an unfinished attempt immediately;
   * the client may preserve a ready socket after a brief absence by passing `recycleReady = false`.
   */
  setForeground(foreground: boolean, recycleReady = true): void {
    const returning = foreground && !this.foreground;
    this.foreground = foreground;
    if (!foreground || !this.running) return;
    if (returning && (recycleReady || !this.isReady)) {
      this.epoch++;
      this.cancelPreflight();
      this.clearRetry();
      this.attempt = 0;
      if (this.discardSocket()) this.opts.onDrop(true);
      this.opts.onState({ kind: "connecting" });
      void this.runAttempt();
      return;
    }
    this.retryNow();
  }

  /**
   * Skips the remaining backoff wait (e.g. the companion answered HTTP, or the app came to the foreground).
   * No-op unless a retry is scheduled: an attempt in flight, a live socket, or a stopped owner stay as they are.
   */
  retryNow(): void {
    if (!this.running || this.timer === null) return;
    this.clearRetry();
    void this.runAttempt();
  }

  /** Sends a validated client frame. Returns false when there is no ready socket (nothing is queued). */
  send(msg: ClientMessage): boolean {
    const checked = parseWith(ClientMessageSchema, msg);
    if (!checked.ok) throw new ClientError("client.invalid-message", `refusing to send ${msg.t}: ${checked.error}`);
    if (!this.ws || !this.handshakeDone) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private async runAttempt(): Promise<void> {
    const epoch = ++this.epoch;
    const controller = new AbortController();
    this.preflightAbort = controller;
    let pre: Preflight;
    try {
      pre = await this.opts.preflight(controller.signal);
    } catch {
      pre = "retry";
    }
    if (epoch !== this.epoch || !this.running) return;
    this.preflightAbort = null;
    if (pre === "revoked") return this.fatal({ kind: "revoked" }, "revoked");
    if (pre === APP_OUTDATED || pre === COMPANION_OUTDATED) {
      return this.fatal({ kind: "disconnected", reason: pre }, pre, `the companion speaks ${pre === APP_OUTDATED ? "a newer" : "an older"} app protocol`);
    }
    if (pre === "mismatch") {
      return this.fatal({ kind: "disconnected", reason: PROTOCOL_MISMATCH }, PROTOCOL_MISMATCH, "unreadable /v1/me response");
    }
    if (pre === "retry") return this.scheduleRetry(epoch, "client.network");
    this.open(epoch);
  }

  private open(epoch: number): void {
    let ws: WebSocketLike;
    try {
      ws = new this.opts.services.WebSocket(this.opts.url(), undefined, { headers: this.opts.headers() });
    } catch {
      return this.scheduleRetry(epoch, "client.network");
    }
    this.ws = ws;
    this.handshakeDone = false;
    ws.onopen = () => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      try {
        ws.send(JSON.stringify(this.opts.hello()));
      } catch {
        this.lost(ws);
      }
    };
    ws.onmessage = (event: WebSocketMessageEventLike) => {
      if (epoch === this.epoch && this.ws === ws) this.receive(ws, event.data);
    };
    ws.onclose = (_event: WebSocketCloseEventLike) => {
      if (epoch === this.epoch) this.lost(ws);
    };
    ws.onerror = () => {
      if (epoch === this.epoch) this.lost(ws);
    };
    this.deadline = this.timers.setTimeout(() => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      this.deadline = null;
      this.opts.services.log?.("socket.handshake-timeout", { timeoutMs: HANDSHAKE_TIMEOUT_MS });
      this.lost(ws);
    }, HANDSHAKE_TIMEOUT_MS);
  }

  private receive(ws: WebSocketLike, data: unknown): void {
    const text = typeof data === "string" ? data : String(data);
    const parsed = this.reader.read(ServerMessageSchema, text, "socket");
    if (!parsed.ok) {
      this.opts.services.log?.("socket.invalid-frame", { error: parsed.error });
      const first = parsed.issues[0];
      const issue = first ? `${first.path || "(frame)"}: ${first.message}` : parsed.error;
      // Before the handshake an unreadable frame means the companion speaks another protocol version:
      // retrying the same hello cannot heal that, so stop and say so instead of reconnecting forever.
      if (!this.handshakeDone) return this.fatal({ kind: "disconnected", reason: PROTOCOL_MISMATCH }, PROTOCOL_MISMATCH, issue);
      const frame = frameIdentity(text);
      // The sender marked it as safe to miss: no gap, nothing to resync.
      if (frame.advisory) return;
      // A receipt this app cannot read is not a success and not a refusal: the request's outcome is unknown.
      const receipt = frame.operationId === null ? null : parseWith(RequestResult, {
        t: "request.result",
        clientOperationId: frame.operationId,
        targetGeneration: frame.targetGeneration,
        outcome: "unknown",
        code: PROTOCOL_MISMATCH,
        detail: issue,
      });
      if (receipt?.ok) this.opts.onMessage(receipt.message);
      else this.opts.onInvalidFrame?.({ t: frame.t, generation: frame.generation, cursorScope: frame.cursorScope, observationIds: frame.observationIds, issue });
      return;
    }
    const msg = parsed.message;
    if (!this.handshakeDone) {
      if (msg.t === "connection.ready") {
        this.handshakeDone = true;
        this.disarmDeadline();
        this.beatMs = DEFAULT_HEARTBEAT_MS;
        this.armWatchdog(ws);
        this.attempt = 0;
        this.opts.onReady(msg);
        this.settleFirst(null);
        return;
      }
      if (msg.t === "connection.error") return this.connectionError(msg.code, msg.detail);
      this.opts.services.log?.("socket.unexpected-before-ready", { t: msg.t });
      this.lost(ws);
      return;
    }
    if (msg.t === "connection.error" && msg.clientOperationId === undefined) {
      return this.connectionError(msg.code, msg.detail);
    }
    if (msg.t === "connection.ping") {
      this.beatMs = msg.intervalMs;
      this.armWatchdog(ws);
      try {
        ws.send(JSON.stringify({ t: "connection.pong", id: msg.id } satisfies ClientMessage));
      } catch {
        this.lost(ws);
      }
      return;
    }
    this.armWatchdog(ws);
    this.opts.onMessage(msg);
  }

  /**
   * Any frame proves the link is alive. Two ping intervals of silence (plus slack for timer drift) mean a half-open
   * socket — sleep, a dead Wi-Fi route, a stalled companion — that would otherwise look live forever: drop it and
   * reconnect, which marks observations stale until the resnapshot.
   */
  private armWatchdog(ws: WebSocketLike): void {
    this.disarmWatchdog();
    const silenceMs = 2 * this.beatMs + HEARTBEAT_SLACK_MS;
    const epoch = this.epoch;
    this.watchdog = this.timers.setTimeout(() => {
      if (epoch !== this.epoch || this.ws !== ws) return;
      this.watchdog = null;
      this.opts.services.log?.("socket.heartbeat-timeout", { silenceMs });
      this.lost(ws);
    }, silenceMs);
  }

  private disarmWatchdog(): void {
    if (this.watchdog === null) return;
    this.timers.clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private cancelPreflight(): void {
    this.preflightAbort?.abort();
    this.preflightAbort = null;
  }

  private disarmDeadline(): void {
    if (this.deadline === null) return;
    this.timers.clearTimeout(this.deadline);
    this.deadline = null;
  }

  private clearRetry(): void {
    if (this.timer === null) return;
    this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private discardSocket(code?: number, reason?: string): boolean {
    const ws = this.ws;
    this.ws = null;
    this.handshakeDone = false;
    this.disarmDeadline();
    this.disarmWatchdog();
    this.beatMs = DEFAULT_HEARTBEAT_MS;
    if (!ws) return false;
    detachHandlers(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
    return true;
  }

  private connectionError(code: AuthErrorCode, detail: string): void {
    if (code === "revoked" || code === "unauthenticated") return this.fatal({ kind: "revoked" }, code, detail);
    if (code === "unsupported-schema") {
      return this.fatal({ kind: "disconnected", reason: PROTOCOL_MISMATCH }, PROTOCOL_MISMATCH, detail);
    }
    // Scope/authorization errors do not heal by retrying the same hello.
    this.fatal({ kind: "disconnected", reason: code }, code, detail);
  }

  private fatal(state: ConnectionState, code: string, detail = code): void {
    const error = new ClientError(code, detail, code === "revoked" || code === "unauthenticated" ? 401 : null);
    this.settleFirst(error);
    this.stop(code);
    this.opts.onState(state);
  }

  private lost(ws: WebSocketLike): void {
    if (this.ws !== ws) return;
    this.discardSocket();
    if (!this.running) return;
    this.opts.onDrop(true);
    this.scheduleRetry(this.epoch, "client.connection-lost");
  }

  private scheduleRetry(epoch: number, code: string): void {
    if (epoch !== this.epoch || !this.running) return;
    this.settleFirst(new ClientError(code, "could not reach the companion; retrying"));
    this.attempt++;
    this.opts.onState({ kind: "reconnecting", attempt: this.attempt });
    const delay = backoffDelay(this.attempt, this.random, this.foreground ? BackoffMs.foregroundMax : BackoffMs.backgroundMax);
    this.timer = this.timers.setTimeout(() => {
      if (epoch !== this.epoch || !this.running) return;
      this.timer = null;
      void this.runAttempt();
    }, delay);
  }

  private settleFirst(error: ClientError | null): void {
    const first = this.first;
    if (!first) return;
    this.first = null;
    this.firstPromise = null;
    if (error) first.reject(error);
    else first.resolve();
  }
}

function detachHandlers(ws: WebSocketLike): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onclose = null;
  ws.onerror = null;
}
