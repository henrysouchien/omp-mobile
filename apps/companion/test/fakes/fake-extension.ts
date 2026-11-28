import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseIpcMessage,
  type CapabilitiesManifest,
  type HostRegistration,
  type IpcAbort,
  type IpcAnswer,
  type IpcCommand,
  type IpcCompanionMessage,
  type IpcExtensionMessage,
  type IpcPrompt,
  type IpcRawSnapshotOk,
  type IpcSessionNew,
  type IpcSessionSwitch,
  type OmpHostSummary,
  type OmpTmuxLocation,
  type RawEventBody,
  type RawMessage,
} from "@omp-mobile/contracts";

export function fakeCapabilities(hostGeneration: string): CapabilitiesManifest {
  return {
    schema: "omp-mobile.capabilities",
    schemaVersion: 1,
    product: "omp",
    hostGeneration,
    protocol: { companion: 1 },
    operations: [
      { id: "omp.observe.conversation", support: "supported" },
      { id: "omp.observe.agents", support: "supported" },
      { id: "omp.prompt", support: "supported" },
      { id: "omp.prompt.steer", support: "supported" },
      { id: "omp.prompt.followUp", support: "unsupported", reason: "fake extension" },
      { id: "omp.abort", support: "unsupported", reason: "fake extension" },
      { id: "omp.session.new", support: "supported" },
      { id: "omp.session.switch", support: "supported" },
      { id: "omp.answer-ui", support: "supported" },
      { id: "omp.command", support: "supported" },
    ],
    authRequirements: ["paired-device"],
    historyScope: "live-host-session",
    replay: { scope: "join-snapshot", retention: "in-memory-host" },
    disconnect: "host-continues",
    concurrentClients: "unverified",
    interactionRecovery: "none",
    submissionGuarantees: "none",
    rendererAvailable: false,
  };
}

export interface FakeExtensionOptions {
  hostsDir: string;
  hostGeneration?: string;
  /** Generation the fake reports in `ipc.hello.ok` (defaults to the registered one). */
  reportedGeneration?: string;
  pid?: number;
  logicalSessionId?: string;
  /** Raw OMP `session.messages` (defaults to one timed user prompt). */
  messages?: RawMessage[];
  /** `rawProtocol` reported in `ipc.hello.ok` (default 1); null omits it and `bridgeVersion`. */
  rawProtocol?: number | null;
  /** `heartbeatMs` reported in `ipc.hello.ok` (omitted by default, like an older bridge); beats are sent with `beat()`. */
  heartbeatMs?: number;
  /** Answer to `ipc.prompt`/`ipc.session.*`/`ipc.answer`/`ipc.command` (`ipc.abort` is always refused). */
  outcome?: "admitted" | "rejected" | "unknown";
  /** `code` sent with `outcome`. */
  code?: string;
  /** `detail` sent with `outcome`. */
  detail?: string;
  /** Delay before answering `ipc.prompt`/`ipc.session.*`/`ipc.answer`/`ipc.command`. */
  resultDelayMs?: number;
  cwd?: string;
  tmux?: OmpTmuxLocation | null;
  sessionFile?: string | null;
  /** Where the fake listens (and what it registers); defaults to `<hostsDir>/<gen>.sock`. */
  socketPath?: string;
}

interface Conn {
  socket: Bun.Socket<undefined>;
  buffered: string;
  subscribed: boolean;
}

/**
 * Test double for a raw OMP bridge (ipc-raw.ts): listens on `<hostsDir>/<gen>.sock`, writes `<gen>.json`, answers
 * `ipc.raw.snapshot` from `messages`, and streams raw events. Tests drive it with `appendMessage()`/`emitRaw()` and
 * inspect `prompts`, `answers`, `typedCommands` and `received` (every frame type the companion sent).
 */
export class FakeExtension {
  readonly registration: HostRegistration;
  readonly registrationFile: string;
  host: OmpHostSummary;
  seq = 0;
  readonly prompts: IpcPrompt[] = [];
  readonly aborts: IpcAbort[] = [];
  readonly answers: IpcAnswer[] = [];
  readonly typedCommands: IpcCommand[] = [];
  /** Host commands, models and thinking levels the raw snapshot carries; `setCommands()` streams a change. */
  hostCommands: Pick<IpcRawSnapshotOk, "commands" | "models" | "thinkingLevels"> = { commands: [], models: [], thinkingLevels: [] };
  /** `t` of every frame the companion sent, in order. */
  readonly received: IpcCompanionMessage["t"][] = [];
  /** Sockets the fake has accepted (the companion's connection attempts). */
  connections = 0;
  readonly sessionOps: (IpcSessionNew | IpcSessionSwitch)[] = [];
  readonly messages: RawMessage[];
  private readonly conns = new Set<Conn>();
  private listener: Bun.UnixSocketListener<undefined> | null = null;

  private constructor(private readonly opts: FakeExtensionOptions) {
    const hostGeneration = opts.hostGeneration ?? `${process.pid}-${crypto.getRandomValues(new Uint32Array(1))[0]!.toString(16).padStart(8, "0")}`;
    const logicalSessionId = opts.logicalSessionId ?? "session-1";
    // Timed like a real OMP message, so the companion's projection carries `timestamp` through.
    this.messages = [...(opts.messages ?? [{ role: "user", content: "hello", timestamp: Date.parse("2026-09-28T12:00:00.000Z") }])];
    this.registration = {
      hostId: "fake-mac",
      hostGeneration,
      pid: opts.pid ?? process.pid,
      socketPath: opts.socketPath ?? join(opts.hostsDir, `${hostGeneration}.sock`),
      ompVersion: "18.3.5",
      cwd: opts.cwd ?? "/tmp/fake-project",
      startedAt: new Date().toISOString(),
    };
    this.registrationFile = join(opts.hostsDir, `${hostGeneration}.json`);
    const reported = opts.reportedGeneration ?? hostGeneration;
    this.host = {
      ns: "omp.host",
      hostId: this.registration.hostId,
      hostGeneration: reported,
      pid: this.registration.pid,
      ompVersion: this.registration.ompVersion,
      cwd: this.registration.cwd,
      startedAt: this.registration.startedAt,
      attached: false,
      logicalSessionId,
      sessionName: "Fake session",
      model: "fake-model",
      runState: "idle",
      capabilities: fakeCapabilities(reported),
      tmux: opts.tmux ?? null,
      sessionFile: opts.sessionFile ?? null,
      blocked_since: null,
      queued: [],
      commands: [],
      thinkingLevels: [],
    };
  }

  static start(opts: FakeExtensionOptions): FakeExtension {
    const fake = new FakeExtension(opts);
    fake.listen();
    fake.writeRegistration();
    return fake;
  }

  get hostGeneration(): string {
    return this.registration.hostGeneration;
  }

  writeRegistration(): void {
    writeFileSync(this.registrationFile, JSON.stringify(this.registration), { mode: 0o600 });
  }

  rawSnapshot(): IpcRawSnapshotOk {
    return {
      t: "ipc.raw.snapshot.ok",
      seq: this.seq,
      logicalSessionId: this.host.logicalSessionId,
      sessionName: "Fake session",
      runState: this.host.runState,
      start: 0,
      messages: [...this.messages],
      streamMessage: null,
      tools: [],
      bus: [],
      approvals: [],
      agents: [
        {
          ns: "omp.agent",
          agentId: "root",
          parentAgentId: null,
          logicalSessionId: this.host.logicalSessionId,
          role: "root",
          runState: this.host.runState,
        },
      ],
      blocked_since: null,
      queued: [],
      ...this.hostCommands,
    };
  }

  /** Appends (or, with `index`, replaces) a finished message and streams its raw `message_end` as the next seq. */
  appendMessage(message: RawMessage, index = this.messages.length): number {
    this.messages[index] = message;
    return this.emitRaw({ kind: "session", event: { type: "message_end", message }, index });
  }

  emitRaw(body: RawEventBody): number {
    this.seq += 1;
    this.broadcast({ t: "ipc.raw.event", seq: this.seq, body });
    return this.seq;
  }

  /** Replaces the host's commands (as a plugin reload does) and streams the raw `commands` body. */
  setCommands(next: FakeExtension["hostCommands"]): number {
    this.hostCommands = next;
    return this.emitRaw({ kind: "commands", ...next });
  }

  /** Skips `count` sequence numbers (simulates a lost frame). */
  skipSeq(count = 1): void {
    this.seq += count;
  }

  updateHost(patch: Partial<OmpHostSummary>): void {
    this.host = { ...this.host, ...patch };
    this.broadcast({ t: "ipc.host", host: this.host });
  }

  /** A heartbeat: re-sends the unchanged summary. */
  beat(): void {
    this.broadcast({ t: "ipc.host", host: this.host });
  }

  /** Crash-style stop: closes the listener and sockets; the registration stays behind unless `cleanup`. */
  stop(opts: { cleanup?: boolean } = {}): void {
    this.listener?.stop(true);
    this.listener = null;
    for (const conn of this.conns) conn.socket.end();
    this.conns.clear();
    try {
      unlinkSync(this.registration.socketPath);
    } catch {
      // Already gone.
    }
    if (opts.cleanup) {
      try {
        unlinkSync(this.registrationFile);
      } catch {
        // Already gone.
      }
    }
  }

  private listen(): void {
    this.listener = Bun.listen<undefined>({
      unix: this.registration.socketPath,
      socket: {
        open: (socket) => {
          this.connections += 1;
          this.conns.add({ socket, buffered: "", subscribed: false });
        },
        data: (socket, chunk) => {
          const conn = [...this.conns].find((c) => c.socket === socket);
          if (!conn) return;
          conn.buffered += chunk.toString();
          let newline = conn.buffered.indexOf("\n");
          while (newline >= 0) {
            const line = conn.buffered.slice(0, newline);
            conn.buffered = conn.buffered.slice(newline + 1);
            this.handle(conn, line);
            newline = conn.buffered.indexOf("\n");
          }
        },
        close: (socket) => {
          for (const conn of this.conns) if (conn.socket === socket) this.conns.delete(conn);
        },
      },
    });
  }

  private handle(conn: Conn, line: string): void {
    const parsed = parseIpcMessage(line, "companion");
    if (!parsed.ok) {
      this.send(conn, { t: "ipc.error", code: "invalid-message", detail: parsed.error });
      return;
    }
    const message = parsed.message;
    this.received.push(message.t);
    switch (message.t) {
      case "ipc.hello":
        this.send(
          conn,
          this.opts.rawProtocol === null
            ? { t: "ipc.hello.ok", protocol: 1, host: this.host }
            : {
                t: "ipc.hello.ok",
                protocol: 1,
                host: this.host,
                bridgeVersion: "0.1.0+fake",
                rawProtocol: this.opts.rawProtocol ?? 1,
                ...(this.opts.heartbeatMs ? { heartbeatMs: this.opts.heartbeatMs } : {}),
              },
        );
        return;
      case "ipc.raw.snapshot":
        this.send(conn, this.rawSnapshot());
        return;
      case "ipc.subscribe":
        conn.subscribed = true;
        return;
      case "ipc.prompt":
      case "ipc.session.new":
      case "ipc.session.switch":
      case "ipc.answer":
      case "ipc.command": {
        if (message.t === "ipc.prompt") this.prompts.push(message);
        else if (message.t === "ipc.answer") this.answers.push(message);
        else if (message.t === "ipc.command") this.typedCommands.push(message);
        else this.sessionOps.push(message);
        const { outcome = "admitted", code, detail, resultDelayMs = 0 } = this.opts;
        const result: IpcExtensionMessage = {
          t: "ipc.result",
          clientOperationId: message.clientOperationId,
          outcome,
          ...(code ? { code } : {}),
          ...(detail ? { detail } : {}),
        };
        if (resultDelayMs > 0) setTimeout(() => this.send(conn, result), resultDelayMs);
        else this.send(conn, result);
        return;
      }
      case "ipc.abort":
        this.aborts.push(message);
        this.send(conn, { t: "ipc.result", clientOperationId: message.clientOperationId, outcome: "rejected", code: "capability-unsupported" });
        return;
    }
  }

  private broadcast(message: IpcExtensionMessage): void {
    for (const conn of this.conns) if (conn.subscribed) this.send(conn, message);
  }

  private send(conn: Conn, message: IpcExtensionMessage): void {
    conn.socket.write(`${JSON.stringify(message)}\n`);
  }
}
