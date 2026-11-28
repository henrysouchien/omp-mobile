import type {
  CapabilitiesManifest,
  ClientMessage,
  Cursor,
  EventBody,
  OmpConversationSnapshot,
  OmpHostSummary,
  OmpTranscriptAppend,
  Scope,
  ServerMessage,
  TerminalSummary,
} from "@omp-mobile/contracts";
import { createClient } from "../src";
import type { Client, FetchLike, PlatformServices, SecureStore, Timers, WebSocketLike } from "../src";

export const BASE = "http://127.0.0.1:47831";
export const TOKEN = "t".repeat(43);
export const DEVICE = "dev-1";
export const GEN = "4242-abcdef01";
export const scope: Scope = { product: "omp", environment: BASE, principal: DEVICE };

export class FakeSecureStore implements SecureStore {
  readonly data = new Map<string, string>();
  async get(k: string) {
    return this.data.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.data.set(k, v);
  }
  async delete(k: string) {
    this.data.delete(k);
  }
}

export interface FakeResponse {
  status: number;
  body: unknown;
}
export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Routing table keyed by `METHOD /path`; unmatched routes answer 404. `null` simulates a network failure. */
export class FakeFetch {
  readonly routes = new Map<string, (req: RecordedRequest) => FakeResponse | null>();
  readonly calls: RecordedRequest[] = [];

  route(key: string, handler: FakeResponse | ((req: RecordedRequest) => FakeResponse | null)): void {
    this.routes.set(key, typeof handler === "function" ? handler : () => handler);
  }

  count(key: string): number {
    return this.calls.filter((c) => `${c.method} ${c.path}` === key).length;
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const req: RecordedRequest = {
      method: init?.method ?? "GET",
      url: input,
      path: url.pathname,
      headers: init?.headers ?? {},
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    };
    this.calls.push(req);
    const handler = this.routes.get(`${req.method} ${req.path}`);
    const res = handler ? handler(req) : { status: 404, body: { error: { code: "not-found", detail: "no route" } } };
    if (res === null) throw new TypeError("network down");
    return { status: res.status, ok: res.status >= 200 && res.status < 300, text: async () => JSON.stringify(res.body) };
  };
}

/** Server-scripted socket: tests drive open/receive/drop and inspect what the client sent. */
export class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: ClientMessage[] = [];
  readonly url: string;
  readonly headers: Record<string, string>;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string, _protocols?: string | string[], options?: { headers: Record<string, string> }) {
    this.url = url;
    this.headers = options?.headers ?? {};
    FakeWebSocket.instances.push(this);
  }

  static get last(): FakeWebSocket {
    const ws = FakeWebSocket.instances.at(-1);
    if (!ws) throw new Error("no socket opened");
    return ws;
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket not open");
    this.sent.push(JSON.parse(data) as ClientMessage);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: ServerMessage | Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }
  sentOf<T extends ClientMessage["t"]>(t: T): Extract<ClientMessage, { t: T }>[] {
    return this.sent.filter((m): m is Extract<ClientMessage, { t: T }> => m.t === t);
  }
}

export class FakeTimers implements Timers {
  now = 0;
  private seq = 0;
  readonly pending = new Map<number, { at: number; ms: number; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.pending.set(id, { at: this.now + ms, ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  /** Runs every timer due within `ms`, in due order. */
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = until;
  }
  get delays(): number[] {
    return [...this.pending.values()].map((t) => t.ms);
  }
}

/** Lets promise chains (fetch → preflight → open) settle. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => queueMicrotask(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export const capabilities: CapabilitiesManifest = {
  schema: "omp-mobile.capabilities",
  schemaVersion: 1,
  product: "omp",
  hostGeneration: GEN,
  protocol: { companion: 1 },
  operations: [
    { id: "omp.observe.conversation", support: "supported" },
    { id: "omp.prompt", support: "unsupported", reason: "D1 is read-only" },
  ],
  authRequirements: ["paired-device"],
  historyScope: "live-host-session",
  replay: { scope: "join-snapshot", retention: "in-memory-host" },
  disconnect: "host-continues",
  concurrentClients: "unverified",
  interactionRecovery: "unverified",
  submissionGuarantees: "none",
  rendererAvailable: true,
};

export function host(overrides: Partial<OmpHostSummary> = {}): OmpHostSummary {
  return {
    ns: "omp.host",
    hostId: "mac",
    hostGeneration: GEN,
    pid: 4242,
    ompVersion: "18.3.5",
    cwd: "/tmp/project",
    startedAt: "2026-09-27T21:00:00.000Z",
    attached: true,
    logicalSessionId: "sess-1",
    runState: "idle",
    capabilities,
    tmux: null,
    sessionFile: null,
    blocked_since: null,
    queued: [],
    commands: [],
    thinkingLevels: [],
    ...overrides,
  };
}

export function conversation(overrides: Partial<OmpConversationSnapshot> = {}): OmpConversationSnapshot {
  return {
    ns: "omp.conversation",
    logicalSessionId: "sess-1",
    hostGeneration: GEN,
    runState: "running",
    agents: [],
    transcript: [
      { id: "m1", kind: "user", text: "hello", partial: false },
      { id: "m2", kind: "assistant", markdown: "hi", partial: true },
    ],
    pendingUi: [],
    queued: [],
    truncatedBefore: 0,
    ...overrides,
  };
}

export function cursor(position: number, generation = GEN): Cursor {
  return { scope: "omp.observation", generation, position: String(position), retention: "host-snapshot-plus-deltas" };
}

export function snapshotMsg(position: number, bodies: EventBody[] = [conversation()]): ServerMessage {
  return {
    t: "app.snapshot",
    schemaVersion: 1,
    scope,
    attachmentId: "att-1",
    cursor: cursor(position),
    completeness: "settled-snapshot",
    bodies,
  };
}

export function eventMsg(position: number, body: EventBody): ServerMessage {
  return {
    t: "app.event",
    schemaVersion: 1,
    scope,
    attachmentId: "att-1",
    cursor: cursor(position),
    completeness: "live-partial",
    body,
  };
}

export function append(id: string, markdown: string, partial = false, logicalSessionId = "sess-1"): OmpTranscriptAppend {
  return {
    ns: "omp.observation",
    kind: "transcript-append",
    logicalSessionId,
    hostGeneration: GEN,
    entry: { id, kind: "assistant", markdown, partial },
  };
}

export function readyMsg(grants = { ompObserve: true, terminal: true }, manifest: CapabilitiesManifest = capabilities): ServerMessage {
  return {
    t: "connection.ready",
    scope,
    attachmentId: "att-1",
    host: { available: true, hostId: "mac", generation: GEN },
    capabilities: manifest,
    grants,
  };
}

export const terminalSummary: TerminalSummary = {
  terminalId: "$3",
  generation: "$3-1790000000",
  name: "work",
  kind: "tmux-session",
  windows: 1,
  attachedClients: 1,
  created: "2026-09-27T21:00:00.000Z",
  status: "discovered",
  owner: "external",
};

export interface Harness {
  client: Client;
  fetch: FakeFetch;
  store: FakeSecureStore;
  timers: FakeTimers;
  services: PlatformServices;
}

export function harness(opts: { store?: FakeSecureStore; terminalGrant?: boolean } = {}): Harness {
  FakeWebSocket.instances = [];
  const fetch = new FakeFetch();
  const store = opts.store ?? new FakeSecureStore();
  const timers = new FakeTimers();
  const grants = { ompObserve: true, terminal: opts.terminalGrant ?? true };
  fetch.route("POST /v1/pair", { status: 200, body: { deviceId: DEVICE, token: TOKEN, companion: { protocol: 1, hostId: "mac" } } });
  fetch.route("GET /v1/me", { status: 200, body: { deviceId: DEVICE, label: "iPhone", grants, protocol: 1 } });
  fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [host()] } });
  fetch.route("GET /v1/terminals", { status: 200, body: { terminals: [terminalSummary] } });
  const services: PlatformServices = {
    fetch: fetch.fetch,
    WebSocket: FakeWebSocket,
    secureStore: store,
    now: () => timers.now,
    timers,
    random: () => 0.5,
  };
  return { client: createClient(services), fetch, store, timers, services };
}

/** Pairs, connects and completes the handshake. */
export async function connected(opts: { terminalGrant?: boolean; companionCapabilities?: CapabilitiesManifest } = {}): Promise<Harness & { ws: FakeWebSocket }> {
  const h = harness(opts);
  await h.client.pair(BASE, "ABCD-1234", "iPhone");
  const connecting = h.client.connect();
  await flush();
  const ws = FakeWebSocket.last;
  ws.open();
  ws.receive(readyMsg({ ompObserve: true, terminal: opts.terminalGrant ?? true }, opts.companionCapabilities));
  await connecting;
  return { ...h, ws };
}
