import { describe, expect, test } from "bun:test";
import {
  AnyIpcMessage,
  AnyMessage,
  ClientMessage,
  CompanionRoutes,
  FILE_LIST_LIMIT,
  FILE_LIST_QUERY_MAX,
  FileListResponse,
  FileReadResponse,
  FileRefusalReason,
  HostRegistration,
  HostModelsResponse,
  HostSnapshotResponse,
  HostsResponse,
  HttpError,
  HttpErrorCode,
  HttpErrorStatus,
  KnownCapabilityIds,
  LaunchRequest,
  LaunchResponse,
  OmpConversationSnapshot,
  OmpHostSummary,
  OmpTypedCommand,
  PendingAnswer,
  PendingUiEntry,
  type PendingQuestion,
  PairRequest,
  PairResponse,
  type ParseResult,
  ProjectSessionsResponse,
  ProjectsResponse,
  ServerMessage,
  TerminalsResponse,
  parseIpcMessage,
  parseMessage,
  parseWith,
} from "../src";
import {
  agent,
  askEntry,
  capabilities,
  binaryFile,
  conversation,
  credential,
  cursor,
  hostSummary,
  pendingEntry,
  registration,
  scope,
  terminalSummary,
  textFile,
  validIpcSamples,
  validSamples,
} from "./samples";

function expectRejectedAt(raw: unknown, path: string, parse: (raw: unknown) => ParseResult<unknown> = parseMessage) {
  const result = parse(raw);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.issues.map((issue) => issue.path)).toContain(path);
}

describe("valid samples", () => {
  for (const [type, sample] of Object.entries(validSamples)) {
    test(`accepts ${type} and round-trips it unchanged`, () => {
      const result = parseMessage(sample);
      if (!result.ok) throw new Error(result.error);
      expect(result.message).toEqual(sample as AnyMessage);
    });
  }

  test("every message type belongs to exactly one direction", () => {
    for (const sample of Object.values(validSamples)) {
      const asClient = ClientMessage.safeParse(sample).success;
      const asServer = ServerMessage.safeParse(sample).success;
      expect(asClient !== asServer).toBe(true);
    }
  });

  test("accepts a JSON string frame", () => {
    const result = parseMessage(JSON.stringify(validSamples["terminal.output"]));
    expect(result.ok).toBe(true);
  });
});

describe("direction filtering", () => {
  test("companion side rejects server-shaped frames", () => {
    const result = parseMessage(validSamples["connection.ready"], "client");
    expect(result.ok).toBe(false);
  });

  test("phone side rejects client-shaped frames", () => {
    const result = parseMessage(validSamples["terminal.input"], "server");
    expect(result.ok).toBe(false);
  });

  test("direction-specific parse narrows to that direction", () => {
    const result = parseMessage(validSamples["omp.prompt"], "client");
    if (!result.ok) throw new Error(result.error);
    expect(result.message.t).toBe("omp.prompt");
  });
});

describe("version and discriminator", () => {
  test("rejects unknown schemaVersion on hello", () => {
    expectRejectedAt({ ...validSamples["connection.hello"], schemaVersion: 2 }, "schemaVersion");
  });

  test("rejects unknown schemaVersion on app.event", () => {
    expectRejectedAt({ ...validSamples["app.event"], schemaVersion: 0 }, "schemaVersion");
  });

  test("rejects unknown schemaVersion inside the capabilities manifest", () => {
    const ready = validSamples["connection.ready"];
    expectRejectedAt(
      { ...ready, capabilities: { ...ready.capabilities, schemaVersion: 2 } },
      "capabilities.schemaVersion",
    );
  });

  test("rejects unknown t", () => {
    expectRejectedAt({ t: "omp.delete-everything", clientOperationId: "x" }, "t");
  });

  test("rejects a message without t", () => {
    expectRejectedAt({ clientOperationId: "x" }, "t");
  });

  test("rejects non-object and malformed JSON input", () => {
    expect(parseMessage(42).ok).toBe(false);
    expect(parseMessage(null).ok).toBe(false);
    const bad = parseMessage("{not json");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("invalid JSON");
  });

  test("rejects an unknown event body namespace", () => {
    expectRejectedAt(
      { ...validSamples["app.event"], body: { ns: "other.tool-approval", foo: 1 } },
      "body.ns",
    );
  });

  test("rejects an unknown observation kind", () => {
    const event = validSamples["app.event"];
    expectRejectedAt({ ...event, body: { ...event.body, kind: "transcript-delete" } }, "body.kind");
  });
});

describe("strictness", () => {
  test("rejects extra top-level fields", () => {
    expectRejectedAt({ ...validSamples["terminal.detach"], force: true }, "force");
  });

  test("rejects extra nested fields", () => {
    expectRejectedAt(
      { ...validSamples["omp.subscribe"], scope: { ...scope, conversation: "c1" } },
      "scope.conversation",
    );
    expectRejectedAt({ ...validSamples["app.resync-required"], cursor: { ...cursor, seq: 3 } }, "cursor.seq");
  });

  test("rejects extra fields inside snapshot bodies", () => {
    const snapshot = validSamples["app.snapshot"];
    expectRejectedAt(
      { ...snapshot, bodies: [conversation, { ...hostSummary, token: "secret" }] },
      "bodies.1.token",
    );
  });

  test("terminal.terminate requires explicit confirmation", () => {
    expectRejectedAt({ ...validSamples["terminal.terminate"], confirm: false }, "confirm");
  });

  test("pending OMP prompts cannot carry an invented deadline", () => {
    const snapshot = validSamples["app.snapshot"];
    const pendingUi = conversation.pendingUi.map((entry) => ({ ...entry, backendExpiresAt: 1790000000 }));
    expectRejectedAt(
      { ...snapshot, bodies: [{ ...conversation, pendingUi }, hostSummary] },
      "bodies.0.pendingUi.0.backendExpiresAt",
    );
  });

  test("only a select entry carrying its questions can be answerable", () => {
    const snapshot = validSamples["app.snapshot"];
    const approval = conversation.pendingUi.map((entry) => ({ ...entry, answerable: true }));
    expectRejectedAt(
      { ...snapshot, bodies: [{ ...conversation, pendingUi: approval }, hostSummary] },
      "bodies.0.pendingUi.0.answerable",
    );
    const parse = (raw: unknown) => parseWith(PendingUiEntry, raw);
    expectRejectedAt({ ...pendingEntry, answerable: true }, "answerable", parse);
    expectRejectedAt({ ...askEntry, kind: "input" }, "answerable", parse);
    expect(parse(askEntry).ok).toBe(true);
    expect(parse({ ...askEntry, answerable: false }).ok).toBe(true);
  });

  test("status must not claim the companion excludes local tmux input", () => {
    expectRejectedAt(
      { ...validSamples["terminal.status"], independentLocalInputPossible: false },
      "independentLocalInputPossible",
    );
  });
});

describe("ids", () => {
  test("rejects empty ids", () => {
    expectRejectedAt({ ...validSamples["terminal.input"], clientOperationId: "" }, "clientOperationId");
    expectRejectedAt({ ...validSamples["terminal.input"], terminalId: "" }, "terminalId");
    expectRejectedAt({ ...validSamples["terminal.input"], generation: "" }, "generation");
    expectRejectedAt({ ...validSamples["omp.prompt"], hostGeneration: "" }, "hostGeneration");
    expectRejectedAt({ ...validSamples["omp.prompt"], logicalSessionId: "" }, "logicalSessionId");
    expectRejectedAt({ ...validSamples["connection.ready"], attachmentId: "" }, "attachmentId");
    expectRejectedAt({ ...validSamples["omp.subscribe"], scope: { ...scope, principal: "" } }, "scope.principal");
  });

  test("rejects an empty prompt", () => {
    expectRejectedAt({ ...validSamples["omp.prompt"], text: "" }, "text");
  });

  test("rejects colliding agent and transcript ids in a conversation snapshot", () => {
    const snapshot = validSamples["app.snapshot"];
    const entry = { id: "m1", kind: "user", text: "again", partial: false };
    expectRejectedAt(
      { ...snapshot, bodies: [{ ...conversation, agents: [agent, agent] }, hostSummary] },
      "bodies.0.agents.1",
    );
    expectRejectedAt(
      { ...snapshot, bodies: [{ ...conversation, transcript: [...conversation.transcript, entry] }, hostSummary] },
      "bodies.0.transcript.2",
    );
  });

  test("rejects an agent that is its own parent", () => {
    const snapshot = validSamples["app.snapshot"];
    expectRejectedAt(
      { ...snapshot, bodies: [{ ...conversation, agents: [{ ...agent, parentAgentId: agent.agentId }] }, hostSummary] },
      "bodies.0.agents.0.parentAgentId",
    );
  });

  test("rejects duplicate capability ids", () => {
    const ready = validSamples["connection.ready"];
    const operations = [...ready.capabilities.operations, { id: "omp.prompt", support: "supported" }];
    expectRejectedAt({ ...ready, capabilities: { ...ready.capabilities, operations } }, "capabilities.operations.3");
  });

  test("rejects non-namespaced capability ids", () => {
    const ready = validSamples["connection.ready"];
    const operations = [{ id: "prompt", support: "supported" }];
    expectRejectedAt({ ...ready, capabilities: { ...ready.capabilities, operations } }, "capabilities.operations.0.id");
  });
});

describe("terminal bytes", () => {
  test("accepts arbitrary binary bytes, including invalid UTF-8", () => {
    const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x1b, 0x5b, 0x41, 0xc3]).toString("base64");
    expect(parseMessage({ ...validSamples["terminal.input"], bytes }).ok).toBe(true);
    expect(parseMessage({ ...validSamples["terminal.output"], bytes }).ok).toBe(true);
  });

  test("rejects non-base64 input bytes", () => {
    expectRejectedAt({ ...validSamples["terminal.input"], bytes: "ls -la\r" }, "bytes");
    expectRejectedAt({ ...validSamples["terminal.input"], bytes: "aGVsbG8" }, "bytes");
  });

  test("rejects base64url alphabet in terminal bytes", () => {
    expectRejectedAt({ ...validSamples["terminal.output"], bytes: "-_-_" }, "bytes");
  });

  test("rejects empty terminal bytes", () => {
    expectRejectedAt({ ...validSamples["terminal.input"], bytes: "" }, "bytes");
    expectRejectedAt({ ...validSamples["terminal.output"], bytes: "" }, "bytes");
  });

  test("rejects input larger than 1 MiB decoded", () => {
    const bytes = Buffer.alloc(1024 * 1024 + 3).toString("base64");
    expectRejectedAt({ ...validSamples["terminal.input"], bytes }, "bytes");
    const atLimit = Buffer.alloc(1024 * 1024).toString("base64");
    expect(parseMessage({ ...validSamples["terminal.input"], bytes: atLimit }).ok).toBe(true);
  });

  test("rejects negative or fractional output seq", () => {
    expectRejectedAt({ ...validSamples["terminal.output"], seq: -1 }, "seq");
    expectRejectedAt({ ...validSamples["terminal.output"], seq: 1.5 }, "seq");
  });

  test("rejects degenerate grids", () => {
    expectRejectedAt({ ...validSamples["terminal.resize"], grid: { cols: 0, rows: 24 } }, "grid.cols");
    expectRejectedAt({ ...validSamples["terminal.resize"], grid: { cols: 80, rows: 24.5 } }, "grid.rows");
  });
});

describe("pairing and credentials", () => {
  test("rejects a malformed device credential", () => {
    expectRejectedAt({ ...validSamples["connection.hello"], deviceCredential: "short" }, "deviceCredential");
    expectRejectedAt(
      { ...validSamples["connection.hello"], deviceCredential: `${credential.slice(0, 42)}+` },
      "deviceCredential",
    );
  });

  test("rejects a hello with no or duplicate wants", () => {
    expectRejectedAt({ ...validSamples["connection.hello"], want: [] }, "want");
    expectRejectedAt({ ...validSamples["connection.hello"], want: ["terminal", "terminal"] }, "want");
  });

  test("an available host must identify itself; an unavailable one must say why", () => {
    const ready = validSamples["connection.ready"];
    expect(parseMessage({ ...ready, host: { available: true, hostId: "host-1" } }).ok).toBe(false);
    expect(parseMessage({ ...ready, host: { available: false } }).ok).toBe(false);
    expect(
      parseMessage({
        ...ready,
        capabilities: { ...ready.capabilities, hostGeneration: null },
        host: { available: false, unavailableReason: "unprepared-host" },
      }).ok,
    ).toBe(true);
  });
});

describe("observation events", () => {
  const event = validSamples["app.event"];

  test("accepts each observation kind named in PROTOCOL.md", () => {
    const bodies = [
      event.body,
      { ns: "omp.observation", kind: "agent-roster", hostGeneration: "host-gen-1", agents: [agent] },
      { ns: "omp.observation", kind: "run-state", logicalSessionId: "sess-1", hostGeneration: "host-gen-1", runState: "idle" },
      {
        ns: "omp.observation",
        kind: "session-switched",
        logicalSessionId: "sess-2",
        previousLogicalSessionId: null,
        hostGeneration: "host-gen-1",
      },
      {
        ns: "omp.observation",
        kind: "pending-ui",
        logicalSessionId: "sess-1",
        hostGeneration: "host-gen-1",
        entries: [pendingEntry],
      },
      { ns: "omp.observation", kind: "incomplete", hostGeneration: "host-gen-1", reason: "extension socket closed" },
    ];
    for (const body of bodies) {
      const result = parseMessage({ ...event, body });
      if (!result.ok) throw new Error(result.error);
    }
  });

  test("rejects colliding ids inside roster and pending-ui events", () => {
    expectRejectedAt(
      { ...event, body: { ns: "omp.observation", kind: "agent-roster", hostGeneration: "g", agents: [agent, agent] } },
      "body.agents.1",
    );
    expectRejectedAt(
      {
        ...event,
        body: {
          ns: "omp.observation",
          kind: "pending-ui",
          logicalSessionId: "sess-1",
          hostGeneration: "g",
          entries: [pendingEntry, pendingEntry],
        },
      },
      "body.entries.1",
    );
  });
});

describe("HTTP bodies", () => {
  test("accepts one valid body per route", () => {
    const bodies: [Parameters<typeof parseWith>[0], unknown][] = [
      [PairRequest, { code: "123-456", deviceName: "iPhone" }],
      [PairResponse, { deviceId: "dev-1", token: credential, companion: { protocol: 1, hostId: "my-mac" } }],
      [HostsResponse, { hosts: [hostSummary] }],
      [HostModelsResponse, { models: [{ id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", provider: "anthropic" }, { id: "bare" }] }],
      [HostSnapshotResponse, { snapshot: conversation, cursor }],
      [TerminalsResponse, { terminals: [terminalSummary] }],
      [HttpError, { error: { code: "stale-generation", detail: "terminal was recreated" } }],
    ];
    for (const [schema, body] of bodies) {
      const result = parseWith(schema, body);
      if (!result.ok) throw new Error(result.error);
    }
  });

  test("rejects colliding ids in discovery lists", () => {
    expectRejectedAt(
      { terminals: [terminalSummary, { ...terminalSummary, name: "other" }] },
      "terminals.1",
      (raw) => parseWith(TerminalsResponse, raw),
    );
    expectRejectedAt(
      { hosts: [hostSummary, { ...hostSummary, pid: 1 }] },
      "hosts.1",
      (raw) => parseWith(HostsResponse, raw),
    );
  });

  test("rejects a snapshot whose cursor belongs to another host generation or stream", () => {
    const parse = (raw: unknown) => parseWith(HostSnapshotResponse, raw);
    expectRejectedAt({ snapshot: conversation, cursor: { ...cursor, generation: "host-gen-0" } }, "cursor.generation", parse);
    expectRejectedAt({ snapshot: conversation, cursor: { ...cursor, scope: "terminal.output" } }, "cursor.scope", parse);
  });

  test("rejects malformed pairing input and responses", () => {
    const parse = (raw: unknown) => parseWith(PairRequest, raw);
    expectRejectedAt({ code: "12 34", deviceName: "iPhone" }, "code", parse);
    expectRejectedAt({ code: "123", deviceName: "iPhone" }, "code", parse);
    expectRejectedAt({ code: "123456", deviceName: "" }, "deviceName", parse);
    expectRejectedAt(
      { deviceId: "dev-1", token: "not-a-token", companion: { protocol: 1, hostId: "mac" } },
      "token",
      (raw) => parseWith(PairResponse, raw),
    );
  });

  test("rejects unknown error codes", () => {
    expectRejectedAt({ error: { code: "teapot", detail: "" } }, "error.code", (raw) => parseWith(HttpError, raw));
  });

  test("an error body parses with or without a reason, and with a reason this version does not know", () => {
    const parse = (raw: unknown) => parseWith(HttpError, raw);
    for (const reason of FileRefusalReason.options) {
      expect(parse({ error: { code: "forbidden", detail: "x", reason } })).toEqual({
        ok: true,
        message: { error: { code: "forbidden", detail: "x", reason } },
      });
    }
    expect(parse({ error: { code: "forbidden", detail: "x" } }).ok).toBe(true);
    expect(parse({ error: { code: "forbidden", detail: "x", reason: "from-the-future" } }).ok).toBe(true);
    expectRejectedAt({ error: { code: "forbidden", detail: "x", reason: "" } }, "error.reason", parse);
    expectRejectedAt({ error: { code: "forbidden", detail: "x", hint: "y" } }, "error.hint", parse);
  });

  test("file reads: text and binary bodies parse; unknown keys, relative paths and negative sizes do not", () => {
    for (const body of [textFile, binaryFile]) {
      const result = parseWith(FileReadResponse, body);
      if (!result.ok) throw new Error(result.error);
      expect(result.message).toEqual(body);
    }
    const parse = (raw: unknown) => parseWith(FileReadResponse, raw);
    expectRejectedAt({ ...textFile, etag: "x" }, "etag", parse);
    expectRejectedAt({ ...textFile, content: { kind: "binary", text: "" } }, "content.text", parse);
    expectRejectedAt({ ...textFile, absolutePath: "docs/README.md" }, "absolutePath", parse);
    expectRejectedAt({ ...textFile, size: -1 }, "size", parse);
    expectRejectedAt({ ...textFile, content: { kind: "image" } }, "content.kind", parse);
  });

  test("fileRead encodes #, ?, spaces and & in every parameter", () => {
    const route = CompanionRoutes.fileRead("/Users/h/a b&c", "notes #1?.md", "/Users/h/s&t.jsonl");
    expect(route).toBe("/v1/files?root=%2FUsers%2Fh%2Fa%20b%26c&path=notes%20%231%3F.md&session=%2FUsers%2Fh%2Fs%26t.jsonl");
    const params = new URL(route, "http://companion").searchParams;
    expect([...params.keys()]).toEqual(["root", "path", "session"]);
    expect([params.get("root"), params.get("path"), params.get("session")]).toEqual(["/Users/h/a b&c", "notes #1?.md", "/Users/h/s&t.jsonl"]);
    expect(CompanionRoutes.fileRead("/r", "a.md")).toBe("/v1/files?root=%2Fr&path=a.md");
  });

  test("file lists: entries parse; absolute or slash-ended paths, unknown kinds and over-cap bodies do not", () => {
    const body: FileListResponse = {
      root: "/Users/h/proj",
      query: "rdme",
      entries: [
        { path: "README.md", kind: "file", score: 42 },
        { path: "docs", kind: "dir" },
      ],
      truncated: false,
    };
    const parse = (raw: unknown) => parseWith(FileListResponse, raw);
    expect(parse(body)).toEqual({ ok: true, message: body });
    expectRejectedAt({ ...body, entries: [{ path: "/etc/hosts", kind: "file" }] }, "entries.0.path", parse);
    expectRejectedAt({ ...body, entries: [{ path: "docs/", kind: "dir" }] }, "entries.0.path", parse);
    expectRejectedAt({ ...body, entries: [{ path: "a", kind: "symlink" }] }, "entries.0.kind", parse);
    expectRejectedAt({ ...body, entries: [{ path: "a", kind: "file", size: 1 }] }, "entries.0.size", parse);
    expectRejectedAt({ ...body, root: "proj" }, "root", parse);
    expectRejectedAt({ ...body, query: "x".repeat(FILE_LIST_QUERY_MAX + 1) }, "query", parse);
    const full = Array.from({ length: FILE_LIST_LIMIT + 1 }, (_, i) => ({ path: `f${i}`, kind: "file" }));
    expectRejectedAt({ ...body, entries: full }, "entries", parse);
  });

  test("fileList encodes both parameters; files.list is a known capability", () => {
    const route = CompanionRoutes.fileList("/Users/h/a b&c", "src/#1 ?x");
    expect(route).toBe("/v1/files/list?root=%2FUsers%2Fh%2Fa%20b%26c&query=src%2F%231%20%3Fx");
    const params = new URL(route, "http://companion").searchParams;
    expect([params.get("root"), params.get("query")]).toEqual(["/Users/h/a b&c", "src/#1 ?x"]);
    expect(CompanionRoutes.fileList("/r", "")).toBe("/v1/files/list?root=%2Fr&query=");
    expect(KnownCapabilityIds.filesList).toBe("files.list");
  });
});

describe("extension IPC", () => {
  for (const [type, sample] of Object.entries(validIpcSamples)) {
    test(`accepts ${type} and round-trips it unchanged`, () => {
      const result = parseIpcMessage(JSON.stringify(sample));
      if (!result.ok) throw new Error(result.error);
      expect(result.message).toEqual(sample as AnyIpcMessage);
    });
  }

  test("each side only accepts the other side's frames", () => {
    expect(parseIpcMessage(validIpcSamples["ipc.hello"], "companion").ok).toBe(true);
    expect(parseIpcMessage(validIpcSamples["ipc.hello"], "extension").ok).toBe(false);
    expect(parseIpcMessage(validIpcSamples["ipc.hello.ok"], "extension").ok).toBe(true);
    expect(parseIpcMessage(validIpcSamples["ipc.hello.ok"], "companion").ok).toBe(false);
  });

  test("phone and IPC namespaces never cross", () => {
    expect(parseMessage(validIpcSamples["ipc.prompt"]).ok).toBe(false);
    expect(parseIpcMessage(validSamples["omp.prompt"]).ok).toBe(false);
  });

  test("rejects an unknown protocol version and unknown result outcomes", () => {
    expectRejectedAt({ t: "ipc.hello", protocol: 2 }, "protocol", parseIpcMessage);
    expectRejectedAt({ ...validIpcSamples["ipc.result"], outcome: "completed" }, "outcome", parseIpcMessage);
  });

  test("rejects non-positive raw event sequence numbers and unknown raw event kinds", () => {
    expectRejectedAt({ ...validIpcSamples["ipc.raw.event"], seq: 0 }, "seq", parseIpcMessage);
    expectRejectedAt({ ...validIpcSamples["ipc.raw.event"], body: { kind: "transcript-append" } }, "body.kind", parseIpcMessage);
  });

  test("raw OMP payloads are loose: unknown message and event fields pass through", () => {
    const parsed = parseIpcMessage({
      ...validIpcSamples["ipc.raw.event"],
      body: { kind: "session", event: { type: "tool_execution_update", toolCallId: "c1", futureField: { a: 1 } } },
    });
    expect(parsed.ok && parsed.message.t === "ipc.raw.event" && parsed.message.body.kind === "session" && parsed.message.body.event.futureField).toEqual({ a: 1 });
  });

  test("host registration file requires an absolute socket path that fits sun_path", () => {
    expect(HostRegistration.safeParse(registration).success).toBe(true);
    expect(HostRegistration.safeParse({ ...registration, socketPath: "hosts/x.sock" }).success).toBe(false);
    expect(HostRegistration.safeParse({ ...registration, socketPath: `/${"a".repeat(103)}` }).success).toBe(false);
    expect(HostRegistration.safeParse({ ...registration, startedAt: "yesterday" }).success).toBe(false);
  });
});

describe("prompt modes", () => {
  test("omp.prompt and ipc.prompt default mode to auto", () => {
    const { mode: _ws, ...wsPrompt } = validSamples["omp.prompt"];
    const ws = parseMessage(wsPrompt, "client");
    if (!ws.ok) throw new Error(ws.error);
    expect(ws.message).toEqual({ ...wsPrompt, mode: "auto" });
    const { mode: _ipc, ...ipcPrompt } = validIpcSamples["ipc.prompt"];
    const ipc = parseIpcMessage(ipcPrompt, "companion");
    if (!ipc.ok) throw new Error(ipc.error);
    expect(ipc.message).toEqual({ ...ipcPrompt, mode: "auto" });
  });

  test("rejects an unknown prompt mode", () => {
    expectRejectedAt({ ...validSamples["omp.prompt"], mode: "interrupt" }, "mode");
    expectRejectedAt({ ...validIpcSamples["ipc.prompt"], mode: "followup" }, "mode", parseIpcMessage);
  });
});

describe("host summary and queue", () => {
  test("an older host summary parses with no tmux, no session file and an empty queue", () => {
    const { tmux: _t, sessionFile: _s, queued: _q, blocked_since: _b, ...legacy } = hostSummary;
    const result = parseWith(OmpHostSummary, legacy);
    if (!result.ok) throw new Error(result.error);
    expect(result.message).toMatchObject({ tmux: null, sessionFile: null, queued: [], blocked_since: null });
  });

  test("blocked_since carries exactly the blocked call and rejects unknown kinds", () => {
    const parse = (raw: unknown) => parseWith(OmpHostSummary, raw);
    const blocked = { toolCallId: "call-1", tool: "wait", kind: "wait", startedAt: "2026-10-31T10:00:00.000Z" };
    const ok = parse({ ...hostSummary, blocked_since: blocked });
    if (!ok.ok) throw new Error(ok.error);
    expect(ok.message).toMatchObject({ blocked_since: blocked });
    expectRejectedAt({ ...hostSummary, blocked_since: { ...blocked, kind: "edit" } }, "blocked_since.kind", parse);
  });

  test("rejects malformed tmux ids and relative session files on a host", () => {
    const parse = (raw: unknown) => parseWith(OmpHostSummary, raw);
    const tmux = hostSummary.tmux!;
    expectRejectedAt({ ...hostSummary, tmux: { ...tmux, paneId: "7" } }, "tmux.paneId", parse);
    expectRejectedAt({ ...hostSummary, tmux: { ...tmux, sessionId: "%3" } }, "tmux.sessionId", parse);
    expectRejectedAt({ ...hostSummary, sessionFile: "sessions/a.jsonl" }, "sessionFile", parse);
  });

  test("rejects colliding or unknown-kind queued prompts", () => {
    const item = { id: "q1", kind: "steer", text: "x" };
    expectRejectedAt({ ...hostSummary, queued: [item, item] }, "queued.1", (raw) => parseWith(OmpHostSummary, raw));
    const snapshot = validSamples["app.snapshot"];
    expectRejectedAt(
      { ...snapshot, bodies: [{ ...conversation, queued: [{ ...item, kind: "later" }] }, hostSummary] },
      "bodies.0.queued.0.kind",
    );
  });

  test("accepts a queue-changed observation and rejects duplicate queue ids in it", () => {
    const event = validSamples["app.event"];
    const body = {
      ns: "omp.observation",
      kind: "queue-changed",
      logicalSessionId: "sess-1",
      hostGeneration: "host-gen-1",
      queued: [
        { id: "q1", kind: "steer", text: "also run lint" },
        { id: "q2", kind: "followUp", text: "then commit" },
      ],
    };
    const ok = parseMessage({ ...event, body });
    if (!ok.ok) throw new Error(ok.error);
    expectRejectedAt({ ...event, body: { ...body, queued: [body.queued[0], body.queued[0]] } }, "body.queued.1");
  });
});

describe("session new/switch", () => {
  test("rejects a relative or missing session file", () => {
    expectRejectedAt({ ...validSamples["omp.session.switch"], sessionFile: "a.jsonl" }, "sessionFile");
    const { sessionFile: _s, ...noFile } = validSamples["omp.session.switch"];
    expectRejectedAt(noFile, "sessionFile");
    expectRejectedAt({ ...validIpcSamples["ipc.session.switch"], sessionFile: "" }, "sessionFile", parseIpcMessage);
  });

  test("session.new is fenced on host generation and carries nothing else", () => {
    const { hostGeneration: _g, ...unfenced } = validSamples["omp.session.new"];
    expectRejectedAt(unfenced, "hostGeneration");
    expectRejectedAt({ ...validIpcSamples["ipc.session.new"], cwd: "/tmp" }, "cwd", parseIpcMessage);
  });
});

describe("IPC queue retirement", () => {
  const request = validIpcSamples["ipc.retire"];
  const reply = validIpcSamples["ipc.retire.ok"];

  for (const [side, frame] of [
    ["companion", request],
    ["extension", reply],
    ["extension", { ...reply, retired: 0, remaining: 0, delivered_hint: true }],
  ] as const) {
    test(`accepts ${frame.t} from ${side} with retired=${"retired" in frame ? frame.retired : "request"}`, () => {
      const result = side === "companion"
        ? parseIpcMessage(JSON.stringify(frame), "companion")
        : parseIpcMessage(JSON.stringify(frame), "extension");
      if (!result.ok) throw new Error(result.error);
      expect(result.message).toEqual(frame);
      const wrongSide = side === "companion"
        ? parseIpcMessage(frame, "extension")
        : parseIpcMessage(frame, "companion");
      expect(wrongSide.ok).toBe(false);
    });
  }

  for (const field of ["clientOperationId", "logicalSessionId", "messageId"] as const) {
    for (const value of [undefined, null, "", 7, false]) {
      test(`rejects retire ${field}=${String(value)}`, () => {
        expectRejectedAt({ ...request, [field]: value }, field, (raw) => parseIpcMessage(raw, "companion"));
      });
    }
  }

  for (const field of ["retired", "remaining"] as const) {
    for (const value of [undefined, null, -1, 0.5, "1", true, NaN, Infinity]) {
      test(`rejects retire.ok ${field}=${String(value)}`, () => {
        expectRejectedAt({ ...reply, [field]: value }, field, (raw) => parseIpcMessage(raw, "extension"));
      });
    }
  }

  for (const value of [undefined, null, 0, 1, "true"]) {
    test(`rejects retire.ok delivered_hint=${String(value)}`, () => {
      expectRejectedAt({ ...reply, delivered_hint: value }, "delivered_hint", (raw) => parseIpcMessage(raw, "extension"));
    });
  }

  for (const value of [undefined, null, "", 7, false]) {
    test(`rejects retire.ok clientOperationId=${String(value)}`, () => {
      expectRejectedAt({ ...reply, clientOperationId: value }, "clientOperationId", (raw) => parseIpcMessage(raw, "extension"));
    });
  }

  for (const [side, frame] of [["companion", request], ["extension", reply]] as const) {
    test(`rejects unknown keys on ${frame.t}`, () => {
      expectRejectedAt({ ...frame, extra: true }, "extra", (raw) => side === "companion"
        ? parseIpcMessage(raw, "companion")
        : parseIpcMessage(raw, "extension"));
    });
  }
});

describe("IPC queue replacement and drain", () => {
  const replace = validIpcSamples["ipc.replace"];
  const drain = validIpcSamples["ipc.drain"];
  const replaced = validIpcSamples["ipc.replace.ok"];
  for (const frame of [replace, drain]) {
    for (const field of ["clientOperationId", "logicalSessionId"] as const) {
      for (const value of [undefined, null, "", 7, false]) {
        test(`rejects ${frame.t} ${field}=${String(value)}`, () => {
          expectRejectedAt({ ...frame, [field]: value }, field, (raw) => parseIpcMessage(raw, "companion"));
        });
      }
    }
    test(`rejects unknown keys on ${frame.t}`, () => {
      expectRejectedAt({ ...frame, extra: true }, "extra", (raw) => parseIpcMessage(raw, "companion"));
    });
  }
  for (const field of ["messageId", "text"] as const) {
    for (const value of [undefined, null, "", 7, false]) {
      test(`rejects replace ${field}=${String(value)}`, () => {
        expectRejectedAt({ ...replace, [field]: value }, field, (raw) => parseIpcMessage(raw, "companion"));
      });
    }
  }
  test("replacement text is bounded in UTF-16 units", () => {
    expect(parseIpcMessage({ ...replace, text: "a".repeat(100_000) }, "companion").ok).toBe(true);
    expectRejectedAt({ ...replace, text: "😀".repeat(50_001) }, "text", (raw) => parseIpcMessage(raw, "companion"));
  });
  for (const field of ["replaced", "remaining"] as const) {
    for (const value of [undefined, null, -1, 0.5, "1", true, NaN, Infinity]) {
      test(`rejects replace.ok ${field}=${String(value)}`, () => {
        expectRejectedAt({ ...replaced, [field]: value }, field, (raw) => parseIpcMessage(raw, "extension"));
      });
    }
  }
  for (const value of [undefined, null, 0, 1, "true"]) {
    test(`rejects replace.ok delivered_hint=${String(value)}`, () => {
      expectRejectedAt({ ...replaced, delivered_hint: value }, "delivered_hint", (raw) => parseIpcMessage(raw, "extension"));
    });
  }
  test("replace.ok is strict and requires an operation id", () => {
    expectRejectedAt({ ...replaced, extra: true }, "extra", (raw) => parseIpcMessage(raw, "extension"));
    expectRejectedAt({ ...replaced, clientOperationId: "" }, "clientOperationId", (raw) => parseIpcMessage(raw, "extension"));
  });
  for (const frame of [
    { ...replaced, replaced: 0, delivered_hint: true },
    { t: "ipc.result" as const, clientOperationId: "drain-1", outcome: "admitted" as const },
    { t: "ipc.result" as const, clientOperationId: "drain-1", outcome: "unknown" as const, code: "sent" as const },
    ...(["drain-empty", "drain-too-large", "drain-unsupported", "drain-failed", "replace-unsupported", "replace-failed", "stale-session"] as const)
      .map((code) => ({ t: "ipc.result" as const, clientOperationId: "queue-1", outcome: "rejected" as const, code, detail: "reason" })),
  ]) {
    test(`round-trips queue reply ${"code" in frame ? frame.code : frame.t}`, () => {
      const result = parseIpcMessage(JSON.stringify(frame), "extension");
      if (!result.ok) throw new Error(result.error);
      expect(result.message).toEqual(frame);
      expect(parseIpcMessage(frame, "companion").ok).toBe(false);
    });
  }
});

describe("followUpMode command", () => {
  for (const mode of ["all", "one-at-a-time"] as const) {
    test(`round-trips ${mode} through the command contract and IPC`, () => {
      const command = { op: "followUpMode" as const, mode };
      expect(OmpTypedCommand.parse(JSON.parse(JSON.stringify(command)))).toEqual(command);
      const frame = { ...validIpcSamples["ipc.command"], command };
      const parsed = parseIpcMessage(JSON.stringify(frame), "companion");
      if (!parsed.ok) throw new Error(parsed.error);
      expect(parsed.message).toEqual(frame);
    });
  }
  for (const mode of [undefined, null, "", "ALL", "steer", 1, true]) {
    test(`rejects malformed followUpMode ${String(mode)}`, () => {
      expect(OmpTypedCommand.safeParse({ op: "followUpMode", mode }).success).toBe(false);
    });
  }
  test("rejects persisted-setting extras", () => {
    expect(OmpTypedCommand.safeParse({ op: "followUpMode", mode: "all", persist: true }).success).toBe(false);
  });
});

describe("projects and launch", () => {
  const session = {
    sessionFile: "/Users/me/.omp/agent/sessions/--Users-me-project--/2026-09-26T10-00-00_def.jsonl",
    id: "def",
    title: null,
    firstMessage: null,
    timestamp: "2026-09-26T10:00:00.000Z",
    cwd: "/Users/me/project",
    turns: 4,
    live: false,
  };

  test("accepts project and saved-session lists", () => {
    const projects = parseWith(ProjectsResponse, { projects: [{ name: "project", cwd: "/Users/me/project", liveHosts: 1 }] });
    if (!projects.ok) throw new Error(projects.error);
    const sessions = parseWith(ProjectSessionsResponse, { sessions: [session, { ...session, sessionFile: "/x.jsonl", turns: null, title: "t" }] });
    if (!sessions.ok) throw new Error(sessions.error);
  });

  test("rejects colliding projects/sessions and malformed session fields", () => {
    const project = { name: "project", cwd: "/Users/me/project", liveHosts: 0 };
    expectRejectedAt({ projects: [project, { ...project, name: "p2" }] }, "projects.1", (raw) => parseWith(ProjectsResponse, raw));
    const parse = (raw: unknown) => parseWith(ProjectSessionsResponse, raw);
    expectRejectedAt({ sessions: [session, { ...session, id: "other" }] }, "sessions.1", parse);
    expectRejectedAt({ sessions: [{ ...session, timestamp: "yesterday" }] }, "sessions.0.timestamp", parse);
    expectRejectedAt({ sessions: [{ ...session, turns: -1 }] }, "sessions.0.turns", parse);
    expectRejectedAt({ projects: [{ ...project, liveHosts: 1.5 }] }, "projects.0.liveHosts", (raw) => parseWith(ProjectsResponse, raw));
  });

  test("launch request: resume needs a session file, other modes must not carry one", () => {
    const parse = (raw: unknown) => parseWith(LaunchRequest, raw);
    for (const body of [
      { projectCwd: "/Users/me/project", mode: "fresh" },
      { projectCwd: "/Users/me/project", mode: "continue", name: "omp-project" },
      { projectCwd: "/Users/me/project", mode: "resume", sessionFile: session.sessionFile },
    ]) {
      const result = parse(body);
      if (!result.ok) throw new Error(result.error);
    }
    expectRejectedAt({ projectCwd: "/Users/me/project", mode: "resume" }, "sessionFile", parse);
    expectRejectedAt({ projectCwd: "/p", mode: "fresh", sessionFile: session.sessionFile }, "sessionFile", parse);
    expectRejectedAt({ projectCwd: "project", mode: "fresh" }, "projectCwd", parse);
    expectRejectedAt({ projectCwd: "/p", mode: "fork" }, "mode", parse);
  });

  test("launch response carries the host and its tmux session", () => {
    const parse = (raw: unknown) => parseWith(LaunchResponse, raw);
    const terminal = { terminalId: "omp-project", generation: "$3-1790000000", name: "omp-project" };
    const ok = parse({ host: hostSummary, terminal });
    if (!ok.ok) throw new Error(ok.error);
    expectRejectedAt({ host: hostSummary, terminal: { ...terminal, generation: "" } }, "terminal.generation", parse);
    expectRejectedAt({ host: { ...hostSummary, ns: "omp.conversation" }, terminal }, "host.ns", parse);
  });

  test("every HTTP error code, including launch errors, has a status", () => {
    for (const code of HttpErrorCode.options) {
      expect(typeof HttpErrorStatus[code]).toBe("number");
      expect(parseWith(HttpError, { error: { code, detail: "" } }).ok).toBe(true);
    }
  });

  test("a manifest may advertise every well-known capability id", () => {
    const operations = Object.values(KnownCapabilityIds).map((id) => ({ id, support: "supported" as const }));
    const ready = validSamples["connection.ready"];
    const result = parseMessage({ ...ready, capabilities: { ...capabilities, operations } });
    if (!result.ok) throw new Error(result.error);
  });
});

describe("snapshot cap", () => {
  test("a pre-cap conversation snapshot parses with nothing truncated", () => {
    const { truncatedBefore: _t, ...legacy } = conversation;
    const result = parseWith(OmpConversationSnapshot, legacy);
    if (!result.ok) throw new Error(result.error);
    expect(result.message.truncatedBefore).toBe(0);
  });

  test("rejects a negative or fractional truncatedBefore", () => {
    const parse = (raw: unknown) => parseWith(OmpConversationSnapshot, raw);
    expectRejectedAt({ ...conversation, truncatedBefore: -1 }, "truncatedBefore", parse);
    expectRejectedAt({ ...conversation, truncatedBefore: 1.5 }, "truncatedBefore", parse);
  });
});

describe("answer lane", () => {
  test("omp.answer and ipc.answer are client/companion frames only", () => {
    expect(parseMessage(validSamples["omp.answer"], "server").ok).toBe(false);
    expect(parseIpcMessage(validIpcSamples["ipc.answer"], "extension").ok).toBe(false);
    expect(parseIpcMessage(validSamples["omp.answer"]).ok).toBe(false);
  });

  test("an answer must name a pending interaction", () => {
    expectRejectedAt({ ...validSamples["omp.answer"], interactionId: "" }, "interactionId");
    const { interactionId: _i, ...unnamed } = validIpcSamples["ipc.answer"];
    expectRejectedAt(unnamed, "interactionId", parseIpcMessage);
  });

  test("PendingAnswer is strict: unknown kinds, extra fields and empty answers are rejected", () => {
    const parse = (raw: unknown) => parseWith(PendingAnswer, raw);
    expect(parse({ kind: "cancel" }).ok).toBe(true);
    expectRejectedAt({ kind: "approval", decision: "approve" }, "kind", parse);
    expectRejectedAt({ kind: "cancel", reason: "later" }, "reason", parse);
    expectRejectedAt({ kind: "select", answers: [] }, "answers", parse);
    expectRejectedAt({ kind: "select", answers: [{ questionId: "db", selected: ["a"], extra: 1 }] }, "answers.0.extra", parse);
    expectRejectedAt({ kind: "select", answers: [{ questionId: "", selected: ["a"] }] }, "answers.0.questionId", parse);
  });

  test("a select answer needs a label or custom text, once per question", () => {
    const parse = (raw: unknown) => parseWith(PendingAnswer, raw);
    expectRejectedAt({ kind: "select", answers: [{ questionId: "db", selected: [] }] }, "answers.0.selected", parse);
    expectRejectedAt({ kind: "select", answers: [{ questionId: "db", selected: [], customInput: "" }] }, "answers.0.selected", parse);
    expect(parse({ kind: "select", answers: [{ questionId: "db", selected: [], customInput: "MySQL" }] }).ok).toBe(true);
    const answer = { questionId: "db", selected: ["Postgres"] };
    expectRejectedAt({ kind: "select", answers: [answer, answer] }, "answers.1", parse);
  });

  test("pending questions are strict and their ids are unique per entry", () => {
    const parse = (raw: unknown) => parseWith(PendingUiEntry, raw);
    const [first, second] = askEntry.questions! as [PendingQuestion, PendingQuestion];
    expectRejectedAt({ ...askEntry, questions: [first, { ...second, id: first.id }] }, "questions.1", parse);
    expectRejectedAt({ ...askEntry, questions: [] }, "questions", parse);
    expectRejectedAt({ ...askEntry, questions: [{ ...first, recommended: -1 }] }, "questions.0.recommended", parse);
    expectRejectedAt({ ...askEntry, questions: [{ ...first, timeoutMs: 30_000 }] }, "questions.0.timeoutMs", parse);
    const { allowCustom: _a, ...noCustom } = first;
    expectRejectedAt({ ...askEntry, questions: [noCustom] }, "questions.0.allowCustom", parse);
  });

  test("an answerable ask travels in a pending-ui event", () => {
    const event = validSamples["app.event"];
    const body = { ns: "omp.observation", kind: "pending-ui", logicalSessionId: "sess-1", hostGeneration: "host-gen-1", entries: [askEntry] };
    const result = parseMessage({ ...event, body });
    if (!result.ok) throw new Error(result.error);
    expect(result.message).toEqual({ ...event, body } as AnyMessage);
  });
});

describe("command lane", () => {
  test("OmpTypedCommand is strict per op", () => {
    const parse = (raw: unknown) => parseWith(OmpTypedCommand, raw);
    for (const command of [
      { op: "rename", name: "Fix the build" },
      { op: "thinking", level: "xhigh" },
      { op: "serviceTier", tier: "default" },
      { op: "compact" },
      { op: "model", model: "anthropic/claude-sonnet-4-5" },
    ]) {
      const result = parse(command);
      if (!result.ok) throw new Error(result.error);
    }
    expectRejectedAt({ op: "delete" }, "op", parse);
    expectRejectedAt({ op: "rename", name: "" }, "name", parse);
    expectRejectedAt({ op: "rename", name: "x".repeat(201) }, "name", parse);
    expectRejectedAt({ op: "thinking", level: "max" }, "level", parse);
    expectRejectedAt({ op: "serviceTier", tier: "turbo" }, "tier", parse);
    expectRejectedAt({ op: "compact", instructions: "x".repeat(4001) }, "instructions", parse);
    expectRejectedAt({ op: "model", model: "" }, "model", parse);
    expectRejectedAt({ op: "compact", level: "high" }, "level", parse);
  });

  test("omp.command and ipc.command carry a typed command, never raw text", () => {
    expectRejectedAt({ ...validSamples["omp.command"], command: "/compact" }, "command");
    expectRejectedAt({ ...validIpcSamples["ipc.command"], text: "/compact" }, "text", parseIpcMessage);
    expect(parseMessage(validSamples["omp.command"], "server").ok).toBe(false);
  });

  test("a host summary or raw snapshot without command lists parses with empty ones", () => {
    const { commands: _c, thinkingLevels: _t, ...legacy } = hostSummary;
    const host = parseWith(OmpHostSummary, legacy);
    if (!host.ok) throw new Error(host.error);
    expect(host.message).toMatchObject({ commands: [], thinkingLevels: [] });
    const { commands: _rc, models: _rm, thinkingLevels: _rt, ...rawLegacy } = validIpcSamples["ipc.raw.snapshot.ok"];
    const raw = parseIpcMessage(rawLegacy, "extension");
    if (!raw.ok) throw new Error(raw.error);
    expect(raw.message).toMatchObject({ commands: [], models: [], thinkingLevels: [] });
  });

  test("rejects unknown command sources and thinking levels on a host", () => {
    const parse = (raw: unknown) => parseWith(OmpHostSummary, raw);
    expectRejectedAt({ ...hostSummary, commands: [{ name: "review", source: "builtin" }] }, "commands.0.source", parse);
    expectRejectedAt({ ...hostSummary, commands: [{ name: "", source: "mcp" }] }, "commands.0.name", parse);
    expectRejectedAt({ ...hostSummary, thinkingLevels: ["auto"] }, "thinkingLevels.0", parse);
  });

  test("a host summary carries no model catalog; the models route does, strictly", () => {
    expectRejectedAt({ ...hostSummary, models: [{ id: "m" }] }, "models", (raw) => parseWith(OmpHostSummary, raw));
    expectRejectedAt({ models: [{ id: "m", contextWindow: 1 }] }, "models.0.contextWindow", (raw) => parseWith(HostModelsResponse, raw));
    expectRejectedAt({ models: [], extra: true }, "extra", (raw) => parseWith(HostModelsResponse, raw));
    expect(CompanionRoutes.hostModels("gen/1")).toBe("/v1/hosts/gen%2F1/models");
  });

  test("a commands raw body is a strict full replacement", () => {
    const body = { kind: "commands", commands: [{ name: "review", source: "file" }], models: [{ id: "m" }], thinkingLevels: ["off"] };
    const event = { ...validIpcSamples["ipc.raw.event"], body };
    const result = parseIpcMessage(event, "extension");
    if (!result.ok) throw new Error(result.error);
    expect(result.message as unknown).toEqual(event);
    const { models: _m, ...partial } = body;
    expectRejectedAt({ ...event, body: partial }, "body.models", parseIpcMessage);
    expectRejectedAt({ ...event, body: { ...body, extra: true } }, "body.extra", parseIpcMessage);
    expectRejectedAt({ ...event, body: { ...body, models: [{ id: "m", contextWindow: 1 }] } }, "body.models.0.contextWindow", parseIpcMessage);
  });
});
