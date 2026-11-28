import {
  IpcExtensionMessage,
  parseIpcMessage,
  type IpcAbort,
  type IpcAnswer,
  type IpcCommand,
  type IpcCompanionMessage,
  type IpcRawEvent,
  type IpcRawSnapshotOk,
  type IpcHelloOk,
  type IpcHost,
  type IpcPrompt,
  type IpcResult,
  type IpcSessionNew,
  type IpcSessionSwitch,
} from "@omp-mobile/contracts";
import type { Logger } from "./log";
import type { WireGuard } from "./wire-guard";

export interface IpcClientHandlers {
  onEvent?(event: IpcRawEvent): void;
  /** A raw event this companion cannot read (e.g. a newer bridge's event kind): only its seq, so the stream stays contiguous. */
  onUnreadableEvent?(seq: number): void;
  onHost?(message: IpcHost): void;
  onClose?(reason: string): void;
}

interface Waiter<T> {
  resolve(value: T): void;
  reject(error: Error): void;
  timer: Timer;
}

export class IpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IpcError";
  }
}

/** The bridge did not answer in time; the request may still have run. */
export class IpcTimeout extends IpcError {
  constructor(message: string) {
    super(message);
    this.name = "IpcTimeout";
  }
}

const DEFAULT_TIMEOUT_MS = 5000;
/**
 * Longest unterminated line accepted from a bridge. `ipc.snapshot.ok` carries the whole projected transcript (entries
 * are capped individually, their count is not), so this is generous; it only stops a peer that never sends `\n`.
 */
export const MAX_IPC_LINE_CHARS = 16 * 1024 * 1024;

/** Companion → extension frames answered by `ipc.result`. */
export type IpcOperation = IpcPrompt | IpcAbort | IpcSessionNew | IpcSessionSwitch | IpcAnswer | IpcCommand;

/**
 * Companion side of the extension bridge: newline-delimited JSON over the Unix socket the extension listens on.
 * Replies to `ipc.hello`/`ipc.raw.snapshot` are matched FIFO (the extension answers in order); `ipc.result` is matched
 * by clientOperationId. Frames that fail `parseIpcMessage(raw, 'extension')` are dropped (logged once per
 * connection, then counted), so a missing event surfaces as a seq gap downstream instead of being guessed at.
 */
export class IpcClient {
  private socket: Bun.Socket<undefined> | null = null;
  private readonly decoder = new TextDecoder();
  private buffered = "";
  private outbox: Uint8Array[] = [];
  private closed = false;
  private readonly helloWaiters: Waiter<IpcHelloOk>[] = [];
  private readonly snapshotWaiters: Waiter<IpcRawSnapshotOk>[] = [];
  private invalidFrames = 0;
  private unknownFieldsLogged = 0;
  /** Raw event kinds of a newer bridge already logged on this connection (once per kind). */
  private readonly unknownKindsLogged = new Set<string>();
  private readonly resultWaiters = new Map<string, Waiter<IpcResult>>();
  handlers: IpcClientHandlers = {};

  private constructor(
    readonly socketPath: string,
    private readonly log: Logger,
    private readonly timeoutMs: number,
    private readonly wire: WireGuard,
    private readonly hostGeneration: string,
    private readonly ompVersion: string,
  ) {}

  static async connect(
    socketPath: string,
    opts: { log: Logger; timeoutMs?: number; wire: WireGuard; hostGeneration: string; ompVersion: string },
  ): Promise<IpcClient> {
    const client = new IpcClient(socketPath, opts.log, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.wire, opts.hostGeneration, opts.ompVersion);
    const connecting = Bun.connect({
      unix: socketPath,
      socket: {
        data: (_socket, chunk) => client.onData(chunk),
        drain: () => client.flush(),
        close: () => client.shutdown("socket closed"),
        error: (_socket, error) => client.shutdown(`socket error: ${error.message}`),
        end: () => client.shutdown("socket ended"),
      },
    });
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => timeout.reject(new IpcTimeout(`connect to ${socketPath} timed out`)), client.timeoutMs);
    try {
      client.socket = await Promise.race([connecting, timeout.promise]);
    } catch (error) {
      // A connect that completes after the timeout must not leak an orphan socket.
      void connecting.then((socket) => socket.end()).catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return client;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  hello(): Promise<IpcHelloOk> {
    return this.request(this.helloWaiters, { t: "ipc.hello", protocol: 1 }, "ipc.hello");
  }

  rawSnapshot(): Promise<IpcRawSnapshotOk> {
    return this.request(this.snapshotWaiters, { t: "ipc.raw.snapshot" }, "ipc.raw.snapshot");
  }

  subscribe(): void {
    this.send({ t: "ipc.subscribe" });
  }

  /**
   * Resolves with the extension's verdict, or rejects on close or after `timeoutMs` (`IpcTimeout`); the caller
   * reports `unknown` either way.
   */
  command(message: IpcOperation, timeoutMs: number): Promise<IpcResult> {
    if (this.closed) return Promise.reject(new IpcError("bridge closed"));
    if (this.resultWaiters.has(message.clientOperationId)) {
      return Promise.reject(new IpcError(`operation ${message.clientOperationId} already in flight`));
    }
    const { promise, resolve, reject } = Promise.withResolvers<IpcResult>();
    const timer = setTimeout(() => {
      this.resultWaiters.delete(message.clientOperationId);
      reject(new IpcTimeout(`${message.t} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    this.resultWaiters.set(message.clientOperationId, { resolve, reject, timer });
    this.send(message);
    return promise;
  }

  close(): void {
    this.shutdown("closed by companion");
  }

  private request<T>(queue: Waiter<T>[], message: IpcCompanionMessage, label: string): Promise<T> {
    if (this.closed) return Promise.reject(new IpcError("bridge closed"));
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const waiter: Waiter<T> = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        reject(new IpcTimeout(`${label} timed out`));
      }, this.timeoutMs),
    };
    queue.push(waiter);
    this.send(message);
    return promise;
  }

  private send(message: IpcCompanionMessage): void {
    if (this.closed) return;
    this.outbox.push(new TextEncoder().encode(`${JSON.stringify(message)}\n`));
    this.flush();
  }

  private flush(): void {
    const socket = this.socket;
    if (!socket) return;
    while (this.outbox.length > 0) {
      const head = this.outbox[0]!;
      const written = socket.write(head);
      if (written < 0) return;
      if (written < head.length) {
        this.outbox[0] = head.subarray(written);
        return;
      }
      this.outbox.shift();
    }
  }

  private onData(chunk: Uint8Array): void {
    this.buffered += this.decoder.decode(chunk, { stream: true });
    let newline = this.buffered.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffered.slice(0, newline).trim();
      this.buffered = this.buffered.slice(newline + 1);
      if (line) this.dispatchLine(line);
      if (this.closed) return;
      newline = this.buffered.indexOf("\n");
    }
    if (this.buffered.length > MAX_IPC_LINE_CHARS) {
      this.log.warn("ipc.frame-too-large", { socketPath: this.socketPath, pendingChars: this.buffered.length });
      this.buffered = "";
      this.shutdown("frame too large");
    }
  }

  private dispatchLine(line: string): void {
    let parsed = parseIpcMessage(line, "extension");
    // The bridge contract is additive-only: a newer bridge may send fields this companion does not know yet.
    // Drop exactly those and read the rest, rather than losing the host over a field it never needed.
    if (!parsed.ok && parsed.issues.every((issue) => issue.message === "unexpected field")) {
      const raw: unknown = JSON.parse(line);
      for (const issue of parsed.issues) {
        const path = issue.path.split(".");
        const key = path.pop()!;
        let parent: unknown = raw;
        for (const segment of path) parent = (parent as Record<string, unknown> | undefined)?.[segment];
        if (typeof parent === "object" && parent !== null) delete (parent as Record<string, unknown>)[key];
      }
      if (this.unknownFieldsLogged++ === 0) {
        this.log.info("ipc.frame-unknown-fields", { socketPath: this.socketPath, fields: parsed.issues.slice(0, 5).map((i) => i.path) });
      }
      parsed = parseIpcMessage(raw, "extension");
    }
    if (!parsed.ok) {
      let raw: { t?: unknown; seq?: unknown; body?: { kind?: unknown } } = {};
      try {
        raw = JSON.parse(line) as typeof raw;
      } catch {
        // Not JSON: nothing to keep.
      }
      // A newer bridge's event kind is additive, not a broken frame: its own info line, once per kind.
      const unknownKind =
        raw.t === "ipc.raw.event" && parsed.issues.length === 1 && parsed.issues[0]!.path === "body.kind" && typeof raw.body?.kind === "string"
          ? raw.body.kind
          : null;
      if (unknownKind !== null) {
        if (!this.unknownKindsLogged.has(unknownKind)) {
          this.unknownKindsLogged.add(unknownKind);
          this.log.info("ipc.event-unknown", { socketPath: this.socketPath, kind: unknownKind });
        }
      } else {
        // A value a newer OMP introduced (an enum member, a row) costs that field or row, not the frame (and so not the host).
        const repaired = typeof raw.t === "string" ? this.wire.decode(IpcExtensionMessage, raw, { source: `ipc:${raw.t}`, hostGeneration: this.hostGeneration, ompVersion: this.ompVersion }) : null;
        if (repaired) {
          this.dispatch(repaired);
          return;
        }
        if (this.invalidFrames++ === 0) {
          // One line per connection: a bridge sending frames this companion cannot read would otherwise flood the log.
          this.log.warn("ipc.frame-invalid", { socketPath: this.socketPath, issues: parsed.issues.slice(0, 5) });
        }
      }
      if (raw.t === "ipc.raw.event" && Number.isSafeInteger(raw.seq) && (raw.seq as number) > 0) this.handlers.onUnreadableEvent?.(raw.seq as number);
      return;
    }
    this.dispatch(parsed.message);
  }

  private dispatch(message: IpcExtensionMessage): void {
    switch (message.t) {
      case "ipc.hello.ok":
        this.settle(this.helloWaiters.shift(), message);
        return;
      case "ipc.raw.snapshot.ok":
        this.settle(this.snapshotWaiters.shift(), message);
        return;
      case "ipc.raw.event":
        this.handlers.onEvent?.(message);
        return;
      case "ipc.host":
        this.handlers.onHost?.(message);
        return;
      case "ipc.result": {
        const waiter = this.resultWaiters.get(message.clientOperationId);
        this.resultWaiters.delete(message.clientOperationId);
        this.settle(waiter, message);
        return;
      }
      case "ipc.error":
        this.log.warn("ipc.protocol-error", { socketPath: this.socketPath, code: message.code });
        this.shutdown(`extension reported ${message.code}`);
        return;
    }
  }

  private settle<T>(waiter: Waiter<T> | undefined, value: T): void {
    if (!waiter) return;
    clearTimeout(waiter.timer);
    waiter.resolve(value);
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const error = new IpcError(`bridge closed: ${reason}`);
    for (const waiter of [...this.helloWaiters.splice(0), ...this.snapshotWaiters.splice(0), ...this.resultWaiters.values()]) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.resultWaiters.clear();
    this.outbox = [];
    this.socket?.end();
    this.handlers.onClose?.(reason);
  }
}
