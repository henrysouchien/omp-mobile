import type {
  CapabilityOperation,
  Cursor,
  FileListResponse,
  FileReadResponse,
  Grid,
  LaunchRequest,
  LaunchResponse,
  OmpAgentSnapshot,
  OmpHostModel,
  OmpHostSummary,
  OmpPromptMode,
  OmpSubagentTranscriptListResponse,
  OmpSubagentTranscriptRoot,
  OmpSubagentTranscriptSnapshot,
  OmpSubagentTranscriptTarget,
  OmpTypedCommand,
  PendingAnswer,
  PendingUiEntry,
  ProjectSummary,
  QueuedPrompt,
  RequestResult,
  SavedSessionSummary,
  TerminalStaleRejected,
  TerminalStatusMsg,
  TerminalSummary,
  TranscriptEntry,
  UsageResponse,
} from "@omp-mobile/contracts";

/** Minimal response surface client-core reads; the platform `fetch` Response satisfies it. */
export interface FetchResponseLike {
  readonly status: number;
  readonly ok: boolean;
  text(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export interface WebSocketMessageEventLike {
  readonly data: unknown;
}

export interface WebSocketCloseEventLike {
  readonly code?: number;
  readonly reason?: string;
}

/**
 * Minimal WebSocket instance surface; React Native's and Bun's WebSocket both satisfy it. Handler
 * parameters are `never` so platform event classes stay assignable; client-core's handlers read the
 * events through the `…EventLike` shapes above.
 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: never) => void) | null;
  onmessage: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
}

/**
 * React Native's WebSocket accepts `(url, protocols, { headers })`; the bearer header is passed that way.
 * Runtimes that ignore the third argument still authenticate: `connection.hello` repeats the credential.
 */
export type WebSocketConstructorLike = new (
  url: string,
  protocols?: string | string[],
  options?: { headers: Record<string, string> },
) => WebSocketLike;

export interface SecureStore {
  get(k: string): Promise<string | null>;
  set(k: string, v: string): Promise<void>;
  delete(k: string): Promise<void>;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PlatformServices {
  fetch: FetchLike;
  WebSocket: WebSocketConstructorLike;
  secureStore: SecureStore;
  now(): number;
  /** Defaults to the global timers. */
  timers?: Timers;
  /** Defaults to `Math.random`; used for operation ids and reconnect jitter. */
  random?(): number;
  /** Diagnostic sink (invalid frames, dropped messages). Never receives tokens. */
  log?(event: string, detail?: Record<string, unknown>): void;
  /**
   * Durable storage for the last known lists and conversations (opaque JSON owned by client-core), so a
   * cold launch without the Mac shows them stale. Omit to keep everything in memory.
   */
  viewCache?: ViewCacheStorage;
}

export interface ViewCacheStorage {
  load(): Promise<string | null>;
  /** Called at most about once a second while the view changes; the platform writes it atomically. */
  save(json: string): void;
  clear(): void;
}

export type Grants = { ompObserve: boolean; terminal: boolean };

export type ConnectionState =
  | { kind: "unpaired" }
  | { kind: "disconnected"; reason?: string }
  | { kind: "connecting" }
  /** `operations`: the companion's own capability list from `connection.ready` (see `companionSupport`). */
  | { kind: "connected"; grants: Grants; operations: CapabilityOperation[] }
  | { kind: "reconnecting"; attempt: number }
  | { kind: "revoked" };

export interface ObservationState {
  completeness: "settled-snapshot" | "live-partial" | "incomplete" | "unknown";
  /**
   * True after a disconnect, a resync request, or the last observer stopping (the view is kept as the last
   * known one) until the next snapshot arrives.
   */
  stale: boolean;
  host: OmpHostSummary | null;
  logicalSessionId: string | null;
  title: string | null;
  /** Reduced from the snapshot plus transcript-append events (upsert by entry id). */
  transcript: TranscriptEntry[];
  agents: OmpAgentSnapshot[];
  runState: "idle" | "running" | "unknown";
  pendingUi: PendingUiEntry[];
  /** Prompts OMP queued behind the current run, oldest first (snapshot + `queue-changed` replacement). */
  queued: QueuedPrompt[];
  cursor: Cursor | null;
  /** Why the subscription ended without a snapshot (e.g. `generation-changed`, `forbidden`); null while healthy. */
  error: string | null;
}

/** File-backed read-only view, intentionally separate from a host's live main observation. */
export interface SubagentObservationState {
  target: OmpSubagentTranscriptTarget;
  observationId: string;
  snapshot: OmpSubagentTranscriptSnapshot | null;
  stale: boolean;
  /** Wire statuses plus subscribe rejection/protocol errors; a fresh replacement snapshot clears it. */
  status: { state: "unavailable" | "incomplete"; code: string; detail?: string } | null;
  cursor: Cursor | null;
  attachmentId: string | null;
}

export type PendingRequestKind =
  | "prompt"
  | "abort"
  | "answer"
  | "command"
  | "session-new"
  | "session-switch"
  | "launch"
  | "terminal-create"
  | "terminal-terminate";

export interface PendingRequest {
  kind: PendingRequestKind;
  startedAt: number;
  targetGeneration: string | null;
}

export interface ClientState {
  connection: ConnectionState;
  /** False until the stored credentials have been read once; render a splash rather than pairing. */
  credentialsLoaded: boolean;
  environment: { baseUrl: string; deviceId?: string } | null;
  hosts: { items: OmpHostSummary[]; loadedAt: number | null; error?: string };
  terminals: { items: TerminalSummary[]; loadedAt: number | null; error?: string };
  /** Project directories known to the companion (`GET /v1/projects`). */
  projects: { items: ProjectSummary[]; loadedAt: number | null; error?: string };
  observations: Record<string, ObservationState>;
  /** In-memory child views keyed by `subagentTranscriptKey(target)`, never by a host generation or child UUID. */
  subagentObservations: Record<string, SubagentObservationState>;
  /** In-flight operations keyed by clientOperationId. */
  pendingRequests: Record<string, PendingRequest>;
}

export interface ClientStore {
  getState(): ClientState;
  subscribe(listener: (s: ClientState) => void): () => void;
}

export type TerminalAttachmentState =
  /** terminal.attach sent, no terminal.status yet. */
  | "attaching"
  | "attached"
  /** The socket dropped; the attachment re-attaches after reconnect. Input throws meanwhile. */
  | "suspended"
  | "detached"
  /** The terminal's generation moved on; re-attach with a new attachment. */
  | "stale"
  /** The companion refused the attach (e.g. no terminal grant). */
  | "rejected";

export interface TerminalAttachOptions {
  readOnly: boolean;
  onOutput(bytesBase64: string): void;
  onStatus(s: TerminalStatusMsg): void;
  /** Fence the attach to a known generation; defaults to the generation from the last terminal list. */
  expectedGeneration?: string;
  grid?: Grid;
  onState?(state: TerminalAttachmentState): void;
  onStale?(msg: TerminalStaleRejected): void;
  onRejected?(result: RequestResult): void;
}

export interface TerminalAttachment {
  readonly terminalId: string;
  /** Empty until the first terminal.status unless `expectedGeneration` was supplied. */
  readonly generation: string;
  readonly state: TerminalAttachmentState;
  /** Sends raw UTF-8 text. Throws unless attached and writable; never queued or replayed. */
  input(text: string): void;
  /** No-op unless attached. */
  resize(grid: { cols: number; rows: number }, role: "viewer-fit" | "active-controller"): void;
  detach(): void;
}

export interface Client {
  store: ClientStore;
  /** Resolves once stored credentials have been loaded (never rejects). */
  ready: Promise<void>;
  /** Pairs with a companion; when already paired, first revokes the previous device (best effort). */
  pair(baseUrl: string, code: string, deviceName: string): Promise<void>;
  connect(): Promise<void>;
  disconnect(): void;
  /**
   * App lifecycle: foreground reconnect backoff is capped at 5 s and a scheduled retry runs now;
   * background backoff may grow to 30 s. Does not start a stopped connection (use `connect`).
   * Only actual background counts as away: map platform `inactive` to true, like `active`.
   * Returning from background immediately replaces an unfinished connection attempt; after at least 2 s
   * it also replaces a ready socket, discarding its possibly half-open link and backlog before resubscribing.
   * Observation deltas are held while away, then committed together after a shorter absence; after a longer
   * one a fresh snapshot replaces them, so the view never replays the stream it missed.
   */
  setForeground(foreground: boolean): void;
  forget(): Promise<void>;
  /** Revokes this device on the companion, then forgets local credentials. */
  revokeSelf(): Promise<void>;
  /** Single-flight: while a request is pending, further calls share it. */
  refreshHosts(): Promise<void>;
  /** Single-flight like `refreshHosts`. */
  refreshTerminals(): Promise<void>;
  refreshProjects(): Promise<void>;
  /** Saved OMP sessions for one project directory, in the companion's order. */
  listSavedSessions(cwd: string): Promise<SavedSessionSummary[]>;
  subagentTranscripts: {
    /** Recursive metadata for the captured parent root; no transcript content is cached by this request. */
    list(root: OmpSubagentTranscriptRoot): Promise<OmpSubagentTranscriptListResponse>;
  };
  files: {
    /**
     * Reads one file through the companion (`GET /v1/files`). `root` is the base for a relative `path`; `~/…`
     * and absolute paths resolve on their own. `session` (a session file) is needed only to resolve
     * `local://…`. The content is returned to the caller and never kept in client state.
     */
    read(root: string, path: string, session?: string): Promise<FileReadResponse>;
    /**
     * Workspace entries under `root` whose path fuzzy-matches `query` (`GET /v1/files/list`), best first, for `@`
     * mentions. Debouncing keystrokes is the caller's job; an empty query returns no entries.
     */
    list(root: string, query: string): Promise<FileListResponse>;
  };
  /** Global configured-profile capacity, returned to the caller without changing client state. */
  usage: {
    read(): Promise<UsageResponse>;
  };
  /**
   * The models a live host's OMP can switch to (`GET /v1/hosts/:hostGeneration/models`), for the model picker. The
   * catalog is large, so it is fetched on demand, never kept in client state; empty when the host's bridge cannot
   * list them. Rejects with `not-found` once the host is gone.
   */
  hostModels(hostGeneration: string): Promise<OmpHostModel[]>;
  /** Starts OMP in a new companion-owned tmux session, then refreshes hosts and terminals. */
  launch(req: LaunchRequest): Promise<LaunchResponse>;
  /** The listed tmux session a host's TUI runs in (see `hostTerminalFor`), from the current state. */
  hostTerminalFor(hostGeneration: string): HostTerminal | null;
  /**
   * Ref-counted subscription; returns its stop function. After the last stop the view stays in
   * `observations` (stale) as the last known one, is shown again by the next observe() until its snapshot
   * replaces it, and is dropped once a successful host refresh no longer lists that generation.
   */
  observe(hostGeneration: string): () => void;
  /**
   * Ref-counted on the shared socket; sends/resumes only when the companion advertises child transcript support.
   * Last release retains the last child snapshot, marked stale.
   */
  observeSubagentTranscript(target: OmpSubagentTranscriptTarget): () => void;
  omp: {
    /** `mode` defaults to `auto`: idle → plain prompt, running → steer (the TUI's Enter). */
    prompt(hostGeneration: string, logicalSessionId: string, text: string, mode?: OmpPromptMode): Promise<RequestResult>;
    /** `logicalSessionId` defaults to the observed (or listed) session of that host. */
    abort(hostGeneration: string, logicalSessionId?: string): Promise<RequestResult>;
    /**
     * Starts a fresh session in the host's cwd. Once `accepted`, an observed host's view is cleared and marked
     * `incomplete` until the resubscribe snapshot arrives.
     */
    newSession(hostGeneration: string): Promise<RequestResult>;
    /** Resumes a saved session file (same cwd) in the running host; same view handling as `newSession`. */
    switchSession(hostGeneration: string, sessionFile: string): Promise<RequestResult>;
    /**
     * Answers (or cancels) an interaction OMP is waiting on (`pendingUi` entry id). The entry is never removed
     * locally: it leaves only when OMP's `pending-ui` replacement drops it. `logicalSessionId` defaults like
     * `abort`'s.
     */
    answer(
      hostGeneration: string,
      interactionId: string,
      answer: PendingAnswer,
      logicalSessionId?: string,
    ): Promise<RequestResult>;
    /** A typed host command (rename, thinking level, model, …); `logicalSessionId` defaults like `abort`'s. */
    command(hostGeneration: string, command: OmpTypedCommand, logicalSessionId?: string): Promise<RequestResult>;
  };
  terminal: {
    create(name?: string): Promise<TerminalSummary>;
    attach(terminalId: string, opts: TerminalAttachOptions): TerminalAttachment;
    terminate(terminalId: string, generation: string): Promise<void>;
  };
}

/** A tmux session handle from `terminals.items`, usable with `terminal.attach`. */
export interface HostTerminal {
  terminalId: string;
  generation: string;
}
