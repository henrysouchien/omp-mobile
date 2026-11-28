import type { TerminalOwner, TerminalSummary } from "@omp-mobile/contracts";

/** Sessions whose name starts with this prefix were created by the companion (`owner: 'companion'`). */
export const COMPANION_SESSION_PREFIX = "ompm-";

export type TerminalErrorCode = "not-found" | "stale-generation" | "invalid-request" | "tmux-failed" | "closed";

export class TerminalError extends Error {
  readonly code: TerminalErrorCode;
  /** For `stale-generation`/`not-found`: the terminal's live generation, or null if it no longer exists. */
  readonly currentGeneration: string | null;

  constructor(code: TerminalErrorCode, message: string, currentGeneration: string | null = null) {
    super(message);
    this.name = "TerminalError";
    this.code = code;
    this.currentGeneration = currentGeneration;
  }
}

export interface TmuxAdapterOptions {
  /** `tmux -L <socketName>`; omit for the user's default server. Tests use a private `ompm-test-<pid>` server. */
  socketName?: string;
  /** `tmux -f <file>`; only consulted when a command starts a new server (tests pass `/dev/null`). */
  configFile?: string;
  /** tmux executable; defaults to `tmux` on PATH. */
  tmuxPath?: string;
  /** Extra environment for tmux invocations (e.g. `SHELL` for the default shell of a fresh server). */
  env?: Record<string, string | undefined>;
}

export type ResizeRole = "viewer-fit" | "active-controller";

export interface AttachOptions {
  cols: number;
  rows: number;
  /** Fence: attach fails with `stale-generation` when the live session has another generation. */
  expectedGeneration?: string;
  readOnly?: boolean;
  onData(bytes: Uint8Array): void;
  onExit(exit: AttachmentExit): void;
}

export interface AttachmentExit {
  /** Exit code of the `tmux attach` client (any exit means the client is gone; the session may survive). */
  code: number | null;
  signal: string | null;
  /** True when `detach()` ended the attachment. */
  requested: boolean;
}

export interface TerminalAttachment {
  readonly terminalId: string;
  readonly generation: string;
  readonly readOnly: boolean;
  /** tmux client tty (`/dev/ttysNNN`) of the attach process. */
  readonly clientTty: string;
  readonly clientPid: number;
  readonly closed: boolean;
  /** Size of the attach PTY; while `active-controller`, also the size of the session's window (minus the status line). */
  readonly grid: { cols: number; rows: number };
  /** Last size reported by a `viewer-fit` resize (recorded only). */
  readonly viewerGrid: { cols: number; rows: number } | null;
  /** Read-only attachments stay `viewer-fit`: they never resize the window. */
  readonly role: ResizeRole;
  write(bytes: Uint8Array): void;
  resize(cols: number, rows: number, role: ResizeRole): Promise<void>;
  /** Forces tmux to repaint this client (used after output was dropped under backpressure). */
  redraw(): Promise<void>;
  detach(): Promise<void>;
  readonly exited: Promise<AttachmentExit>;
}

const SESSION_FORMAT = "#{session_id}\t#{session_windows}\t#{session_attached}\t#{session_created}\t#{session_name}";
const CLIENT_FORMAT = "#{client_pid}\t#{client_tty}\t#{session_id}\t#{session_created}\t#{client_flags}";
const NO_SERVER = /no server running|error connecting to|No such file or directory|server exited unexpectedly/i;

/**
 * Session user option holding the `mouse` value to put back when the last phone detaches: the session's own value, or
 * `default` when it only inherited the global one. Kept in tmux so a restarted companion still restores it.
 */
const MOUSE_RESTORE_OPTION = "@ompm-mouse-restore";
const MOUSE_STATE_FORMAT = `#{session_id}-#{session_created}\t#{mouse}\t#{${MOUSE_RESTORE_OPTION}}`;

/**
 * Window user option holding the `window-size` value to put back when the last controlling phone lets go: the window's
 * own value, or `default` when it only inherited the global one. Kept in tmux so a restarted companion still restores it.
 */
const SIZE_RESTORE_OPTION = "@ompm-size-restore";
const FIT_STATE_FORMAT = `#{session_id}-#{session_created}\t#{window_id}\t#{status}\t#{${SIZE_RESTORE_OPTION}}`;
const SIZE_HELD_FORMAT = `#{session_id}-#{session_created}\t#{window_id}\t#{${SIZE_RESTORE_OPTION}}`;

/** Rows a client's status line takes for the session option `status` (`off`, `on` or a line count). */
function statusLines(status: string): number {
  if (status === "off") return 0;
  const lines = Number(status);
  return Number.isInteger(lines) && lines > 0 ? lines : 1;
}

export function terminalGeneration(sessionId: string, createdEpoch: number | string): string {
  return `${sessionId}-${createdEpoch}`;
}

export function ownerOf(name: string): TerminalOwner {
  return name.startsWith(COMPANION_SESSION_PREFIX) ? "companion" : "external";
}

function parseSessionLine(line: string, owners?: ReadonlyMap<string, TerminalOwner>): TerminalSummary | null {
  const [id, windows, attached, created, ...nameParts] = line.split("\t");
  const name = nameParts.join("\t");
  if (!id || !id.startsWith("$") || !created || !name) return null;
  const createdEpoch = Number(created);
  const attachedClients = Number(attached);
  if (!Number.isFinite(createdEpoch)) return null;
  return {
    terminalId: id,
    generation: terminalGeneration(id, createdEpoch),
    name,
    kind: "tmux-session",
    windows: Number(windows) || 0,
    attachedClients: Number.isFinite(attachedClients) ? attachedClients : 0,
    created: new Date(createdEpoch * 1000).toISOString(),
    status: attachedClients > 0 ? "attached" : "detached",
    owner: owners?.get(id) ?? ownerOf(name),
  };
}

/** Session names for `createCommandSession`: used verbatim (no companion prefix), so they must already be valid. */
function validateSessionName(name: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new TerminalError("invalid-request", `tmux session name must match [A-Za-z0-9_-]{1,64}: ${JSON.stringify(name)}`);
  }
  return name;
}

/** tmux session names cannot contain `.` or `:`; whitespace is replaced too so the name stays one shell word. */
function sanitizeName(name: string): string {
  const cleaned = name.replace(/[.:\s]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned) throw new TerminalError("invalid-request", "terminal name is empty after sanitizing");
  const prefixed = cleaned.startsWith(COMPANION_SESSION_PREFIX) ? cleaned : `${COMPANION_SESSION_PREFIX}${cleaned}`;
  if (prefixed.length > 64) throw new TerminalError("invalid-request", "terminal name is longer than 64 characters");
  return prefixed;
}

function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Output that arrives between spawning `tmux attach` and handing the attachment to the caller. Bounded to `limit`
 * bytes, keeping the newest chunks; once anything was dropped the replay would start mid-stream, so the caller
 * repaints with `redraw()` instead of replaying.
 */
export class EarlyOutputBuffer {
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private droppedAny = false;

  constructor(private readonly limit: number) {}

  get dropped(): boolean {
    return this.droppedAny;
  }

  get size(): number {
    return this.bytes;
  }

  push(bytes: Uint8Array): void {
    this.chunks.push(bytes.slice());
    this.bytes += bytes.byteLength;
    while (this.bytes > this.limit) {
      const oldest = this.chunks.shift();
      if (!oldest) break;
      this.bytes -= oldest.byteLength;
      this.droppedAny = true;
    }
  }

  /** Buffered chunks, oldest first; empties the buffer. */
  take(): Uint8Array[] {
    const out = this.chunks;
    this.chunks = [];
    this.bytes = 0;
    return out;
  }
}

type AttachedClient = { tty: string; generation: string; flags: string };

export interface CommandSessionOptions {
  /** Exact tmux session name (`[A-Za-z0-9_-]{1,64}`); not prefixed. */
  name: string;
  cwd: string;
  /** Shell command line run by the server's default shell (`sh -c`); `exec` it so the pane's pid is the program. */
  command: string;
  cols?: number;
  rows?: number;
  /** Set in the session environment with `new-session -e` (tmux ≥ 3.2). */
  env?: Record<string, string>;
  /**
   * Keep the pane (dead) after the command exits so its output and exit status can still be read; applied in the
   * same tmux invocation as `new-session`, before the server can reap the command. Turn it off with `setRemainOnExit`.
   */
  remainOnExit?: boolean;
}

export interface CommandSession {
  summary: TerminalSummary;
  /** tmux pane id (`%N`) of the session's only pane. */
  paneId: string;
  /** pid of the pane's process (the shell, or the program it `exec`ed). */
  panePid: number;
}

export interface PaneState {
  dead: boolean;
  /** Exit status of a dead pane (null while alive or when killed by a signal). */
  exitStatus: number | null;
}

export class TmuxAdapter {
  private readonly tmux: string;
  private readonly baseArgs: string[];
  private readonly childEnv: Record<string, string | undefined>;
  /** Max attach output held before hand-off (tmux's initial paint is far smaller). Protected as a test seam. */
  protected readonly earlyOutputLimit: number = 256 * 1024;
  /** Writable attachments per session generation; the first turns tmux `mouse` on, the last restores it. */
  private readonly mouseHolds = new Map<string, number>();
  /** `active-controller` attachments per session generation; the last one to let go restores the window size. */
  private readonly sizeHolds = new Map<string, number>();
  /** Serializes mouse and size holds so an attach and a detach racing on one session never interleave their tmux commands. */
  private holdQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: TmuxAdapterOptions = {}) {
    this.tmux = options.tmuxPath ?? "tmux";
    this.baseArgs = [];
    if (options.socketName) this.baseArgs.push("-L", options.socketName);
    if (options.configFile) this.baseArgs.push("-f", options.configFile);
    const env: Record<string, string | undefined> = { ...process.env, ...options.env, TERM: "xterm-256color" };
    // A companion started inside tmux must not make its attach clients refuse to nest.
    delete env.TMUX;
    delete env.TMUX_PANE;
    if (!/UTF-8/i.test(env.LC_ALL ?? env.LC_CTYPE ?? env.LANG ?? "")) env.LANG = "en_US.UTF-8";
    this.childEnv = env;
  }

  get socketName(): string | undefined {
    return this.options.socketName;
  }

  /** Full argv for one tmux invocation on the configured server; every spawn goes through here (test seam). */
  protected argv(args: string[]): string[] {
    return [this.tmux, ...this.baseArgs, ...args];
  }

  /** Runs one tmux command against the configured server. */
  async run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(this.argv(args), {
      env: this.childEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  /**
   * Sessions on this server. `owners` overrides the name-derived owner per session id (`$N`); the caller decides
   * which sessions belong to, e.g., a live OMP host.
   */
  async list(owners?: ReadonlyMap<string, TerminalOwner>): Promise<TerminalSummary[]> {
    const res = await this.run(["list-sessions", "-F", SESSION_FORMAT]);
    if (res.code !== 0) {
      if (NO_SERVER.test(res.stderr)) return [];
      throw new TerminalError("tmux-failed", `tmux list-sessions failed: ${res.stderr.trim()}`);
    }
    const out: TerminalSummary[] = [];
    for (const line of res.stdout.split("\n")) {
      const summary = parseSessionLine(line, owners);
      if (summary) out.push(summary);
    }
    return out;
  }

  async get(terminalId: string, owners?: ReadonlyMap<string, TerminalOwner>): Promise<TerminalSummary | null> {
    return (await this.list(owners)).find((t) => t.terminalId === terminalId) ?? null;
  }

  /** Absolute path of this server's socket (tmux's own `#{socket_path}`); null when no server is running. */
  async socketPath(): Promise<string | null> {
    const res = await this.run(["display-message", "-p", "#{socket_path}"]);
    const path = res.stdout.trim();
    return res.code === 0 && path ? path : null;
  }

  /** Throws `not-found`/`stale-generation` unless the session exists with exactly `generation`. */
  async requireGeneration(terminalId: string, generation: string | undefined): Promise<TerminalSummary> {
    const summary = await this.get(terminalId);
    if (!summary) throw new TerminalError("not-found", `terminal ${terminalId} does not exist`, null);
    if (generation !== undefined && summary.generation !== generation) {
      throw new TerminalError(
        "stale-generation",
        `terminal ${terminalId} is generation ${summary.generation}, not ${generation}`,
        summary.generation,
      );
    }
    return summary;
  }

  /** Creates a detached companion-owned session running the default shell. */
  async create(opts: { name?: string; cols?: number; rows?: number } = {}): Promise<TerminalSummary> {
    const name = opts.name === undefined ? `${COMPANION_SESSION_PREFIX}${randomSuffix()}` : sanitizeName(opts.name);
    const cols = opts.cols ?? 120;
    const rows = opts.rows ?? 40;
    const res = await this.run([
      "new-session",
      "-d",
      "-P",
      "-F",
      SESSION_FORMAT,
      "-s",
      name,
      "-x",
      String(cols),
      "-y",
      String(rows),
    ]);
    if (res.code !== 0) {
      const detail = res.stderr.trim();
      if (/duplicate session/i.test(detail)) throw new TerminalError("invalid-request", `terminal name ${name} is already in use`);
      throw new TerminalError("tmux-failed", `tmux new-session failed: ${detail}`);
    }
    const summary = parseSessionLine(res.stdout.split("\n")[0] ?? "");
    if (!summary) throw new TerminalError("tmux-failed", "tmux new-session printed no session");
    return summary;
  }

  /** Creates a detached session whose only pane runs `command` (no companion prefix; see `CommandSessionOptions`). */
  async createCommandSession(opts: CommandSessionOptions): Promise<CommandSession> {
    const name = validateSessionName(opts.name);
    const args = [
      "new-session",
      "-d",
      "-P",
      "-F",
      `${SESSION_FORMAT}\t#{pane_id}\t#{pane_pid}`,
      "-s",
      name,
      "-c",
      opts.cwd,
      "-x",
      String(opts.cols ?? 120),
      "-y",
      String(opts.rows ?? 40),
    ];
    for (const [key, value] of Object.entries(opts.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new TerminalError("invalid-request", `invalid environment variable name ${JSON.stringify(key)}`);
      args.push("-e", `${key}=${value}`);
    }
    args.push(opts.command);
    if (opts.remainOnExit) args.push(";", "set-option", "-p", "-t", `=${name}:`, "remain-on-exit", "on");
    const res = await this.run(args);
    if (res.code !== 0) {
      const detail = res.stderr.trim();
      if (/duplicate session/i.test(detail)) throw new TerminalError("invalid-request", `terminal name ${name} is already in use`);
      throw new TerminalError("tmux-failed", `tmux new-session failed: ${detail}`);
    }
    const line = res.stdout.split("\n")[0] ?? "";
    const fields = line.split("\t");
    const panePid = Number(fields.pop());
    const paneId = fields.pop() ?? "";
    const summary = parseSessionLine(fields.join("\t"));
    if (!summary || !paneId.startsWith("%") || !Number.isInteger(panePid)) {
      throw new TerminalError("tmux-failed", `tmux new-session printed an unexpected line: ${JSON.stringify(line)}`);
    }
    return { summary, paneId, panePid };
  }

  /** Liveness of a pane; null when the pane (or the server) no longer exists. */
  async paneState(paneId: string): Promise<PaneState | null> {
    const res = await this.run(["display-message", "-p", "-t", paneId, "#{pane_id}\t#{pane_dead}\t#{pane_dead_status}"]);
    const [id, dead, status] = res.stdout.trim().split("\t");
    if (res.code !== 0 || id !== paneId) return null;
    return { dead: dead === "1", exitStatus: dead === "1" && status !== "" && status !== undefined ? Number(status) : null };
  }

  /** Last `lines` non-blank lines of a pane's screen and history (works on dead panes); [] when the pane is gone. */
  async capturePane(paneId: string, lines = 20): Promise<string[]> {
    const res = await this.run(["capture-pane", "-p", "-J", "-t", paneId, "-S", "-2000"]);
    if (res.code !== 0) return [];
    return res.stdout
      .split("\n")
      .map((l) => l.trimEnd())
      .filter((l) => l !== "")
      .slice(-lines);
  }

  async setRemainOnExit(paneId: string, on: boolean): Promise<void> {
    await this.run(["set-option", "-p", "-t", paneId, "remain-on-exit", on ? "on" : "off"]);
  }

  /** Kills a session without a generation fence (cleanup of a session this process just created). */
  async killSession(terminalId: string): Promise<void> {
    await this.run(["kill-session", "-t", terminalId]);
  }

  /** Kills the session after verifying the generation. */
  async terminate(terminalId: string, generation: string): Promise<void> {
    await this.requireGeneration(terminalId, generation);
    const res = await this.run(["kill-session", "-t", terminalId]);
    if (res.code !== 0) {
      const summary = await this.get(terminalId);
      if (!summary) return;
      throw new TerminalError("tmux-failed", `tmux kill-session failed: ${res.stderr.trim()}`);
    }
  }

  /** The tmux client registered for attach process `pid`, or null. Protected so tests can simulate tmux failures. */
  protected async findClient(pid: number): Promise<AttachedClient | null> {
    const res = await this.run(["list-clients", "-F", CLIENT_FORMAT]);
    if (res.code !== 0) return null;
    for (const line of res.stdout.split("\n")) {
      const [clientPid, tty, sessionId, created, flags] = line.split("\t");
      if (Number(clientPid) === pid && tty && sessionId && created) {
        return { tty, generation: terminalGeneration(sessionId, created), flags: flags ?? "" };
      }
    }
    return null;
  }

  /** Current tmux client flags for an attach client (diagnostics and tests). */
  async clientFlags(clientPid: number): Promise<string | null> {
    return (await this.findClient(clientPid))?.flags ?? null;
  }

  /** Current `mouse` state of the session with `generation`; null when that session is gone. */
  private async mouseState(terminalId: string, generation: string): Promise<{ on: boolean; restore: string } | null> {
    const res = await this.run(["display-message", "-p", "-t", terminalId, MOUSE_STATE_FORMAT]);
    const [live, mouse, restore] = res.stdout.replace(/\n$/, "").split("\t");
    if (res.code !== 0 || live !== generation) return null;
    return { on: mouse === "1", restore: restore ?? "" };
  }

  private queueHold(step: () => Promise<void>): Promise<void> {
    const next = this.holdQueue.then(step);
    this.holdQueue = next.catch(() => {});
    return next;
  }

  /**
   * A phone scrolls tmux history by sending wheel reports, which tmux only requests from its clients with `mouse on`.
   * The first writable attachment to a session turns it on for that session (local clients see mouse mode too) and
   * records the previous value in the session; `releaseMouse` by the last one puts it back.
   */
  private holdMouse(terminalId: string, generation: string): Promise<void> {
    return this.queueHold(async () => {
      const holds = this.mouseHolds.get(generation) ?? 0;
      this.mouseHolds.set(generation, holds + 1);
      if (holds > 0) return;
      const state = await this.mouseState(terminalId, generation);
      // Already on: set by the user, or by an earlier companion whose restore value is still recorded.
      if (!state || state.on) return;
      const local = (await this.run(["show-options", "-qv", "-t", terminalId, "mouse"])).stdout.trim();
      await this.run([
        "set-option", "-t", terminalId, MOUSE_RESTORE_OPTION, local || "default",
        ";", "set-option", "-t", terminalId, "mouse", "on",
      ]);
    });
  }

  private releaseMouse(terminalId: string, generation: string): Promise<void> {
    return this.queueHold(async () => {
      const holds = (this.mouseHolds.get(generation) ?? 1) - 1;
      if (holds > 0) {
        this.mouseHolds.set(generation, holds);
        return;
      }
      this.mouseHolds.delete(generation);
      const state = await this.mouseState(terminalId, generation);
      if (!state?.restore) return;
      const args = ["set-option", "-u", "-t", terminalId, MOUSE_RESTORE_OPTION];
      // Only undo our own change: a session value the user set meanwhile stays.
      const local = (await this.run(["show-options", "-qv", "-t", terminalId, "mouse"])).stdout.trim();
      if (local === "on") {
        args.push(";", "set-option", ...(state.restore === "default" ? ["-u", "-t", terminalId, "mouse"] : ["-t", terminalId, "mouse", state.restore]));
      }
      await this.run(args);
    });
  }

  /**
   * Fits the session's current window to a controlling phone's grid, also while a Mac client is attached (the Mac's
   * window then shows the phone-sized window). `resize-window` switches the window to `window-size manual`; its previous
   * value is recorded on the window first so `releaseSize` by the last controller can put it back. `hold` counts a new
   * controller; a fit arriving after that controller already let go does nothing.
   */
  private fitWindow(terminalId: string, generation: string, cols: number, rows: number, hold: boolean): Promise<void> {
    return this.queueHold(async () => {
      const holds = (this.sizeHolds.get(generation) ?? 0) + (hold ? 1 : 0);
      if (holds === 0) return;
      this.sizeHolds.set(generation, holds);
      const res = await this.run(["display-message", "-p", "-t", terminalId, FIT_STATE_FORMAT]);
      const [live, windowId, status, restore] = res.stdout.replace(/\n$/, "").split("\t");
      if (res.code !== 0 || live !== generation || !windowId) return;
      const target = `${terminalId}:${windowId}`;
      const args: string[] = [];
      // Already recorded: by an earlier fit of this window, or by an earlier companion that never restored it.
      if (!restore) {
        const local = (await this.run(["show-options", "-wqv", "-t", target, "window-size"])).stdout.trim();
        args.push("set-option", "-w", "-t", target, SIZE_RESTORE_OPTION, local || "default", ";");
      }
      args.push("resize-window", "-t", target, "-x", String(cols), "-y", String(Math.max(1, rows - statusLines(status ?? ""))));
      await this.run(args);
    });
  }

  /**
   * Drops one controller's hold. The last one restores every window of the session it resized: the window adopts the
   * largest attached Mac client (`resize-window -A`; with none attached it keeps its size) and gets its previous
   * `window-size` back.
   */
  private releaseSize(terminalId: string, generation: string): Promise<void> {
    return this.queueHold(async () => {
      const holds = (this.sizeHolds.get(generation) ?? 1) - 1;
      if (holds > 0) {
        this.sizeHolds.set(generation, holds);
        return;
      }
      this.sizeHolds.delete(generation);
      const windows = await this.run(["list-windows", "-t", terminalId, "-F", SIZE_HELD_FORMAT]);
      if (windows.code !== 0) return;
      const held = windows.stdout
        .split("\n")
        .map((line) => line.split("\t"))
        .filter(([live, windowId, restore]) => live === generation && windowId && restore);
      if (held.length === 0) return;
      // Only clients whose size counts (a Mac terminal, not another phone's `ignore-size` client) have a size to adopt.
      const clients = await this.run(["list-clients", "-t", terminalId, "-F", "#{client_flags}"]);
      const sized = clients.code === 0 && clients.stdout.split("\n").some((f) => f !== "" && !f.split(",").includes("ignore-size"));
      for (const [, windowId, restore] of held) {
        const target = `${terminalId}:${windowId}`;
        const args = ["set-option", "-wu", "-t", target, SIZE_RESTORE_OPTION];
        // Only undo our own change: a window value the user set meanwhile stays.
        const local = (await this.run(["show-options", "-wqv", "-t", target, "window-size"])).stdout.trim();
        if (local === "manual") {
          if (sized) args.push(";", "resize-window", "-A", "-t", target);
          args.push(";", "set-option", ...(restore === "default" ? ["-wu", "-t", target, "window-size"] : ["-w", "-t", target, "window-size", restore!]));
        }
        await this.run(args);
      }
    });
  }

  /**
   * Attaches a tmux client through a Bun PTY. The client always uses `-f ignore-size`, so the phone's PTY never takes
   * part in tmux's own window sizing; as `active-controller` it sizes the window explicitly instead (`fitWindow`).
   */
  async attach(terminalId: string, opts: AttachOptions): Promise<TerminalAttachment> {
    const summary = await this.requireGeneration(terminalId, opts.expectedGeneration);
    const readOnly = opts.readOnly ?? false;
    const flags = readOnly ? "ignore-size,read-only" : "ignore-size";
    let delivered = false;
    const early = new EarlyOutputBuffer(this.earlyOutputLimit);
    let onData = (bytes: Uint8Array) => {
      if (delivered) opts.onData(bytes);
      else early.push(bytes);
    };
    const proc = Bun.spawn(this.argv(["-u", "attach-session", "-t", terminalId, "-f", flags]), {
      env: this.childEnv,
      terminal: {
        cols: opts.cols,
        rows: opts.rows,
        name: "xterm-256color",
        data: (_term, bytes) => onData(bytes),
      },
    });
    const terminal = proc.terminal;
    let attachment: TmuxAttachment;
    let holdsMouse = false;
    try {
      if (!terminal) throw new TerminalError("tmux-failed", "Bun did not allocate a PTY for tmux attach");

      let exitedCode: number | null = null;
      proc.exited.then((code) => {
        exitedCode = code;
      });

      // Wait for tmux to register the client, then fence on the generation it actually attached to.
      const deadline = Date.now() + 3000;
      let client: AttachedClient | null = null;
      while (Date.now() < deadline) {
        client = await this.findClient(proc.pid);
        if (client || exitedCode !== null) break;
        await sleep(10);
      }
      if (!client) {
        const current = await this.get(terminalId);
        if (!current) throw new TerminalError("not-found", `terminal ${terminalId} does not exist`, null);
        throw new TerminalError("tmux-failed", `tmux attach to ${terminalId} did not register a client`);
      }
      if (client.generation !== summary.generation) {
        await this.run(["detach-client", "-t", client.tty]);
        throw new TerminalError(
          "stale-generation",
          `terminal ${terminalId} changed generation during attach`,
          client.generation,
        );
      }

      if (!readOnly) {
        // Read-only clients never get mouse events from tmux, so only writable ones turn mouse reporting on.
        holdsMouse = true;
        await this.holdMouse(terminalId, summary.generation);
      }
      attachment = new TmuxAttachment(this, proc, terminal, () => this.findClient(proc.pid), {
        terminalId,
        generation: summary.generation,
        readOnly,
        clientTty: client.tty,
        grid: { cols: opts.cols, rows: opts.rows },
        onExit: opts.onExit,
        releaseMouse: holdsMouse ? () => this.releaseMouse(terminalId, summary.generation) : null,
        sizing: readOnly
          ? null
          : {
              fit: (cols, rows, hold) => this.fitWindow(terminalId, summary.generation, cols, rows, hold),
              release: () => this.releaseSize(terminalId, summary.generation),
            },
      });
    } catch (err) {
      // Until the TmuxAttachment exists this function owns the attach process: every failure must end it.
      proc.kill();
      if (terminal && !terminal.closed) terminal.close();
      if (holdsMouse) await this.releaseMouse(terminalId, summary.generation);
      throw err;
    }

    delivered = true;
    onData = opts.onData;
    if (early.dropped) {
      // The kept tail starts mid-stream; a full repaint replaces it.
      await attachment.redraw();
    } else {
      for (const chunk of early.take()) opts.onData(chunk);
    }
    return attachment;
  }
}

/** A writable attachment's window sizing: fit the window to its grid, or drop its hold on the window size. */
interface AttachmentSizing {
  fit(cols: number, rows: number, hold: boolean): Promise<void>;
  release(): Promise<void>;
}

class TmuxAttachment implements TerminalAttachment {
  readonly terminalId: string;
  readonly generation: string;
  readonly readOnly: boolean;
  readonly clientTty: string;
  readonly exited: Promise<AttachmentExit>;
  grid: { cols: number; rows: number };
  viewerGrid: { cols: number; rows: number } | null = null;
  role: ResizeRole = "viewer-fit";
  private readonly sizing: AttachmentSizing | null;
  private detachRequested = false;
  private done = false;

  constructor(
    private readonly adapter: TmuxAdapter,
    private readonly proc: Bun.Subprocess,
    private readonly terminal: Bun.Terminal,
    /** Looks up this attach process's tmux client now; the cached tty may have been released and reused. */
    private readonly resolveClient: () => Promise<AttachedClient | null>,
    init: {
      terminalId: string;
      generation: string;
      readOnly: boolean;
      clientTty: string;
      grid: { cols: number; rows: number };
      onExit: (exit: AttachmentExit) => void;
      /** Drops this attachment's hold on the session's tmux `mouse` (null for read-only attachments). */
      releaseMouse: (() => Promise<void>) | null;
      /** Fits the window to this attachment / drops its size hold (null for read-only attachments, which never resize). */
      sizing: AttachmentSizing | null;
    },
  ) {
    this.terminalId = init.terminalId;
    this.generation = init.generation;
    this.readOnly = init.readOnly;
    this.clientTty = init.clientTty;
    this.grid = init.grid;
    this.sizing = init.sizing;
    this.exited = proc.exited.then(async (code) => {
      this.done = true;
      if (!terminal.closed) terminal.close();
      // Restored before `onExit` so a detached phone never leaves the session in mouse mode or at its size. Best
      // effort: a tmux that cannot even be spawned must not turn the client's exit into a rejection.
      await init.releaseMouse?.().catch(() => {});
      if (this.role === "active-controller") await init.sizing?.release().catch(() => {});
      const exit: AttachmentExit = { code, signal: proc.signalCode ?? null, requested: this.detachRequested };
      init.onExit(exit);
      return exit;
    });
  }

  get clientPid(): number {
    return this.proc.pid;
  }

  get closed(): boolean {
    return this.done || this.terminal.closed;
  }

  write(bytes: Uint8Array): void {
    if (this.closed) throw new TerminalError("closed", `attachment to ${this.terminalId} is closed`);
    if (this.readOnly) throw new TerminalError("invalid-request", `attachment to ${this.terminalId} is read-only`);
    this.terminal.write(bytes);
  }

  async resize(cols: number, rows: number, role: ResizeRole): Promise<void> {
    if (this.closed) throw new TerminalError("closed", `attachment to ${this.terminalId} is closed`);
    if (role === "viewer-fit" || !this.sizing) {
      // Recorded only: a viewer (or a read-only attachment) never changes the window size.
      this.viewerGrid = { cols, rows };
      if (this.role === "active-controller") {
        this.role = "viewer-fit";
        await this.sizing?.release();
      }
      return;
    }
    this.terminal.resize(cols, rows);
    this.grid = { cols, rows };
    const hold = this.role !== "active-controller";
    this.role = "active-controller";
    await this.sizing.fit(cols, rows, hold);
  }

  async redraw(): Promise<void> {
    if (this.closed) return;
    await this.control("refresh-client", []);
  }

  async detach(): Promise<void> {
    if (this.done) return;
    this.detachRequested = true;
    // No matching client means tmux already dropped it; ending our own process is the only safe way out.
    if (!(await this.control("detach-client", []))) this.proc.kill();
    const timedOut = await Promise.race([this.exited.then(() => false), sleep(1500).then(() => true)]);
    if (timedOut) {
      this.proc.kill();
      await this.exited;
    }
  }

  /**
   * Runs `tmux <command> -t <tty> ...extra` only if this process's client still holds the tty it attached with;
   * a tty targeted after our client went away could belong to another client (e.g. the Mac's own terminal).
   * Returns whether the command was sent.
   */
  private async control(command: string, extra: string[]): Promise<boolean> {
    const client = await this.resolveClient();
    if (client?.tty !== this.clientTty) return false;
    await this.adapter.run([command, "-t", this.clientTty, ...extra]);
    return true;
  }
}
