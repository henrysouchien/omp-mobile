import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  HostSnapshotResponse,
  HostsResponse,
  OmpConversationSnapshot,
  ServerMessage,
  parseMessage,
  parseWith,
  type OmpHostSummary,
  type PairResponse,
  type Snapshot,
  type TranscriptEntry,
} from "@omp-mobile/contracts";
import type { ObservationSink } from "../src/hosts";
import type { Logger } from "../src/log";
import { WireGuard } from "../src/wire-guard";
import { FakeExtension } from "./fakes/fake-extension";
import { authed, pairDevice, scope, startTestCompanion, WsClient, type TestCompanion } from "./helpers";

function memoryLog(): { log: Logger; lines: { level: string; event: string; fields?: Record<string, unknown> }[] } {
  const lines: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  const at = (level: string) => (event: string, fields?: Record<string, unknown>) => void lines.push({ level, event, fields });
  return { log: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, lines };
}

const GENERATION = "gen-1";
const origin = { source: "app.snapshot", hostGeneration: GENERATION };

const user = (id: string): TranscriptEntry => ({ id, kind: "user", text: `prompt ${id}`, partial: false });
const assistant = (id: string): TranscriptEntry => ({ id, kind: "assistant", markdown: `answer ${id}`, partial: false });

function conversation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ns: "omp.conversation",
    logicalSessionId: "session-1",
    hostGeneration: GENERATION,
    runState: "idle",
    agents: [],
    transcript: [user("m0"), assistant("m1"), assistant("m2")],
    pendingUi: [],
    queued: [],
    ...overrides,
  };
}

function snapshotFrame(body: Record<string, unknown>): Snapshot {
  return {
    t: "app.snapshot",
    schemaVersion: 1,
    scope,
    attachmentId: "obs_1",
    cursor: { scope: "omp.observation", generation: GENERATION, position: "3", retention: "host-snapshot-plus-deltas" },
    completeness: "settled-snapshot",
    bodies: [body],
  } as Snapshot;
}

function decoded(text: string | undefined): ServerMessage {
  const parsed = parseMessage(text, "server");
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.message;
}

describe("WireGuard.encode", () => {
  test("a valid message goes out exactly as serialized, untouched and unlogged", () => {
    const { log, lines } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => "18.10.0" });
    const frame = snapshotFrame(conversation());
    const encoded = guard.encode(ServerMessage, frame, origin);
    expect(encoded).toEqual({ text: JSON.stringify(frame), repaired: false });
    expect(lines).toEqual([]);
  });

  test("child snapshots share entry repairs but cannot lose their observation body", () => {
    const { log } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => null });
    const body = {
      ns: "omp.subagent-transcript", observationId: "child-observation",
      target: { root: { cwd: "/workspace", rootSessionFile: "/sessions/root.jsonl", rootLogicalSessionId: "root" }, agentPath: ["worker"] },
      logicalSessionId: "child", sessionFile: "/sessions/root/worker.jsonl",
      runState: "unknown", availability: "ready", truncatedBefore: 0, updateGranularity: "persisted-message",
      transcript: [{ id: "m0", kind: "assistant", markdown: 7, partial: false }],
    };
    const frame = { ...snapshotFrame(body), cursor: { scope: "omp.subagent-transcript", generation: "child-stream", position: "1", retention: "file-snapshot-replace" } };
    const repaired = guard.encode(ServerMessage, frame, origin);
    expect(repaired?.repaired).toBe(true);
    const decodedFrame = decoded(repaired?.text);
    if (decodedFrame.t !== "app.snapshot") throw new Error("expected child snapshot");
    expect(decodedFrame.bodies[0]).toMatchObject({ ns: "omp.subagent-transcript", transcript: [{ id: "m0", kind: "notice" }] });
    expect(guard.encode(ServerMessage, { ...frame, bodies: [{ ...body, availability: "invented" }] }, origin)).toBeNull();
  });

  test("an invalid entry becomes a notice with its id and time; neighbours and the caller's objects are untouched", () => {
    const { log, lines } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => "18.10.0" });
    const bad = { id: "m1", kind: "assistant", markdown: 7, partial: true, timestamp: "2026-09-28T12:00:00.000Z" };
    const body = conversation({ transcript: [user("m0"), bad, assistant("m2")] });
    const before = JSON.stringify(body);

    const encoded = guard.encode(ServerMessage, snapshotFrame(body), origin);
    expect(encoded?.repaired).toBe(true);
    const frame = decoded(encoded?.text);
    if (frame.t !== "app.snapshot") throw new Error("expected app.snapshot");
    const parsed = OmpConversationSnapshot.parse(frame.bodies[0]);
    expect(parsed.transcript.map((e) => e.id)).toEqual(["m0", "m1", "m2"]);
    expect(parsed.transcript[0]).toEqual(user("m0"));
    expect(parsed.transcript[2]).toEqual(assistant("m2"));
    expect(parsed.transcript[1]).toMatchObject({ id: "m1", kind: "notice", level: "warning", partial: false, timestamp: "2026-09-28T12:00:00.000Z" });
    expect(JSON.stringify(body)).toBe(before);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", event: "wire.repaired" });
    expect(lines[0]!.fields).toMatchObject({ source: "app.snapshot", hostGeneration: GENERATION, ompVersion: "18.10.0" });
    expect(JSON.stringify(lines[0]!.fields)).not.toContain("answer");
  });

  test("unknown keys and invalid optional fields are removed; an unknown runState reads as unknown", () => {
    const { log } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => null });
    const agent = { ns: "omp.agent", agentId: "a1", parentAgentId: null, logicalSessionId: "session-1", role: "root", runState: "idle" };
    const body = conversation({
      runState: "sleeping",
      title: 12,
      transcript: [{ ...user("m0"), newField: true }],
      agents: [{ ...agent, status: "exploding", elapsedMs: -5 }, { ...agent, agentId: "a2", role: "ghost" }],
    });
    const encoded = guard.encode(ServerMessage, snapshotFrame(body), origin);
    const frame = decoded(encoded?.text);
    if (frame.t !== "app.snapshot") throw new Error("expected app.snapshot");
    const parsed = OmpConversationSnapshot.parse(frame.bodies[0]);
    expect(parsed.runState).toBe("unknown");
    expect(parsed.title).toBeUndefined();
    expect(parsed.transcript).toEqual([user("m0")]);
    expect(parsed.agents.map((a) => [a.agentId, a.role, a.status, a.elapsedMs])).toEqual([
      ["a1", "root", undefined, undefined],
      ["a2", "unknown", undefined, undefined],
    ]);
  });

  test("rows that cannot be read are dropped, an unreadable prompt turns into a non-answerable stand-in, repeated ids go", () => {
    const { log } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => null });
    const agent = { ns: "omp.agent", agentId: "a1", parentAgentId: null, logicalSessionId: "session-1", role: "root", runState: "idle" };
    const pending = { id: "ask:1", kind: "select", title: "Pick", answerable: false, backendExpiresAt: null };
    const body = conversation({
      agents: [agent, { ...agent, agentId: "" }, agent],
      queued: [{ id: "q1" }],
      pendingUi: [{ ...pending, kind: "teleport" }, pending],
    });
    const frame = decoded(guard.encode(ServerMessage, snapshotFrame(body), origin)?.text);
    if (frame.t !== "app.snapshot") throw new Error("expected app.snapshot");
    const parsed = OmpConversationSnapshot.parse(frame.bodies[0]);
    expect(parsed.agents.map((a) => a.agentId)).toEqual(["a1"]);
    expect(parsed.queued).toEqual([]);
    expect(parsed.pendingUi).toHaveLength(1);
    expect(parsed.pendingUi[0]).toMatchObject({ id: "ask:1", answerable: false });
  });

  test("a live event whose entry cannot be read carries a stand-in; one with an unusable body is dropped", () => {
    const { log, lines } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => null });
    const event = (body: Record<string, unknown>) => ({
      t: "app.event",
      schemaVersion: 1,
      scope,
      attachmentId: "obs_1",
      cursor: { scope: "omp.observation", generation: GENERATION, position: "4", retention: "host-snapshot-plus-deltas" },
      completeness: "live-partial",
      body,
    });
    const append = { ns: "omp.observation", kind: "transcript-append", logicalSessionId: "session-1", hostGeneration: GENERATION };

    const replaced = guard.encode(ServerMessage, event({ ...append, entry: { id: "m9", kind: "tool", partial: true } }), { source: "app.event", hostGeneration: GENERATION });
    const frame = decoded(replaced?.text);
    expect(frame).toMatchObject({ t: "app.event", body: { kind: "transcript-append", entry: { id: "m9", kind: "notice" } } });

    const dropped = guard.encode(
      ServerMessage,
      event({ ns: "omp.observation", kind: "run-state", logicalSessionId: "session-1", hostGeneration: 5, runState: "running" }),
      { source: "app.event", hostGeneration: GENERATION },
    );
    expect(dropped).toBeNull();
    expect(lines.map((l) => l.event)).toEqual(["wire.repaired", "wire.dropped"]);
  });

  test("a conversation that cannot be made valid is dropped, never sent", () => {
    const { log } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => null });
    expect(guard.encode(ServerMessage, snapshotFrame(conversation({ logicalSessionId: "" })), origin)).toBeNull();
    expect(guard.encode(ServerMessage, snapshotFrame(conversation({ hostGeneration: null })), origin)).toBeNull();
  });

  test("each distinct problem is logged once per host generation", () => {
    const { log, lines } = memoryLog();
    const guard = new WireGuard({ log, ompVersionOf: () => null });
    const bad = (generation: string) => snapshotFrame(conversation({ hostGeneration: generation, transcript: [{ id: "m0", kind: "user", text: 1, partial: false }] }));
    const at = (generation: string) => ({ source: "app.snapshot", hostGeneration: generation });
    for (let i = 0; i < 3; i++) guard.encode(ServerMessage, bad("gen-1"), at("gen-1"));
    expect(lines).toHaveLength(1);
    guard.encode(ServerMessage, bad("gen-2"), at("gen-2"));
    expect(lines).toHaveLength(2);
    expect(lines[1]!.fields).toMatchObject({ hostGeneration: "gen-2" });
  });
});

describe("through the companion", () => {
  let t: TestCompanion;
  let pairing: PairResponse;
  let fake: FakeExtension;
  let base: OmpHostSummary;

  beforeEach(async () => {
    t = await startTestCompanion();
    pairing = await pairDevice(t.companion);
    fake = FakeExtension.start({
      hostsDir: t.companion.paths.hostsDir,
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: [{ type: "text", text: "two" }], stopReason: "stop" },
        { role: "assistant", content: [{ type: "text", text: "three" }], stopReason: "stop" },
      ],
    });
    await t.companion.hosts.scan();
    base = t.companion.hosts.list()[0]!;
  });

  afterEach(async () => {
    fake.stop({ cleanup: true });
    await t.close();
  });

  const logged = (event: string): Record<string, unknown>[] =>
    readFileSync(t.companion.paths.logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === event);

  test("/v1/hosts keeps a host whose optional field the app cannot read (without it) and drops one whose required field it cannot", async () => {
    const rows = [
      { ...base, hostGeneration: "g-a", thinkingLevel: "ludicrous" },
      { ...base, hostGeneration: "g-b", pid: -1 },
      { ...base, hostGeneration: "g-c" },
    ] as unknown as OmpHostSummary[];
    t.companion.hosts.list = () => rows;

    const res = await fetch(`${t.companion.url}/v1/hosts`, authed(pairing.token));
    expect(res.status).toBe(200);
    const parsed = parseWith(HostsResponse, await res.json());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.message.hosts.map((h) => h.hostGeneration)).toEqual(["g-a", "g-c"]);
    expect(parsed.message.hosts[0]).toEqual({ ...base, hostGeneration: "g-a" });
    expect(parsed.message.hosts[0]!.thinkingLevel).toBeUndefined();
    expect(parsed.message.hosts[1]).toEqual({ ...base, hostGeneration: "g-c" });

    expect(logged("wire.repaired")).toHaveLength(1);
    expect(logged("wire.repaired")[0]).toMatchObject({ source: "GET /v1/hosts" });
  });

  test("the app.snapshot frame and the snapshot route carry a placeholder for an entry the app cannot read", async () => {
    const real = t.companion.hosts.observe.bind(t.companion.hosts);
    const realSnapshot = t.companion.hosts.snapshot.bind(t.companion.hosts);
    const corrupt = <T extends { transcript: TranscriptEntry[] }>(snapshot: T): T => ({
      ...snapshot,
      transcript: snapshot.transcript.map((entry, i) => (i === 1 ? ({ ...entry, kind: "teleport" } as unknown as TranscriptEntry) : entry)),
    });
    t.companion.hosts.observe = (generation, sink: ObservationSink) =>
      real(generation, { ...sink, snapshot: (snapshot, seq, summary) => sink.snapshot(corrupt(snapshot), seq, summary) });
    t.companion.hosts.snapshot = async (generation) => {
      const result = await realSnapshot(generation);
      return result && { ...result, snapshot: corrupt(result.snapshot) };
    };

    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    const frame = await ws.next("app.snapshot");
    expect(ws.invalid).toEqual([]);
    const conversationBody = OmpConversationSnapshot.parse(frame.bodies.find((b) => b.ns === "omp.conversation"));
    expect(conversationBody.transcript.map((e) => [e.id, e.kind])).toEqual([
      ["m0", "user"],
      ["m1", "notice"],
      ["m2", "assistant"],
    ]);
    expect(conversationBody.transcript[0]).toMatchObject({ text: "one" });
    expect(conversationBody.transcript[2]).toMatchObject({ markdown: "three" });
    ws.close();

    const res = await fetch(`${t.companion.url}/v1/hosts/${encodeURIComponent(fake.hostGeneration)}/snapshot`, authed(pairing.token));
    expect(res.status).toBe(200);
    const http = parseWith(HostSnapshotResponse, await res.json());
    if (!http.ok) throw new Error(http.error);
    expect(http.message.snapshot.transcript.map((e) => e.kind)).toEqual(["user", "notice", "assistant"]);
    expect(logged("wire.repaired").map((l) => l.source).sort()).toEqual(["GET /v1/hosts/:hostGeneration/snapshot", "app.snapshot"]);
  });

  test("a live event with an unusable body is not sent; the client is told to resubscribe, and a readable event after it still flows", async () => {
    const sinks: ObservationSink[] = [];
    const real = t.companion.hosts.observe.bind(t.companion.hosts);
    t.companion.hosts.observe = (generation, sink) => {
      sinks.push(sink);
      return real(generation, sink);
    };
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");

    const generation = fake.hostGeneration;
    const badBody = { ns: "omp.observation", kind: "run-state", logicalSessionId: "session-1", hostGeneration: generation, runState: "running", extra: 1 };
    sinks[0]!.event(50, { ...badBody, hostGeneration: 5 } as never);
    const resync = await ws.next("app.resync-required");
    expect(resync).toMatchObject({ reason: "gap", cursor: { generation } });

    // The same frame with only an unknown field is repaired, not dropped.
    sinks[0]!.event(51, badBody as never);
    const repaired = await ws.next("app.event", (m) => m.body.ns === "omp.observation" && m.body.kind === "run-state");
    expect(repaired.body).toMatchObject({ kind: "run-state", runState: "running" });
    expect(ws.invalid).toEqual([]);
    expect(ws.messages.filter((m) => m.t === "app.event" && m.body.ns === "omp.observation" && m.body.kind === "run-state")).toHaveLength(1);
    expect(logged("wire.dropped")).toHaveLength(1);
    ws.close();
  });
});


describe("bridge frames the contracts cannot read", () => {
  let t: TestCompanion;
  let pairing: PairResponse;
  let fake: FakeExtension | null = null;

  beforeEach(async () => {
    t = await startTestCompanion();
    pairing = await pairDevice(t.companion);
  });

  afterEach(async () => {
    fake?.stop({ cleanup: true });
    fake = null;
    await t.close();
  });

  const logged = (event: string): Record<string, unknown>[] =>
    readFileSync(t.companion.paths.logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === event);

  async function listHosts(): Promise<OmpHostSummary[]> {
    const res = await fetch(`${t.companion.url}/v1/hosts`, authed(pairing.token));
    expect(res.status).toBe(200);
    const parsed = parseWith(HostsResponse, await res.json());
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.message.hosts;
  }

  async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const value = await read();
      if (done(value) || Date.now() > deadline) return value;
      await Bun.sleep(25);
    }
  }

  test("a host whose hello carries values the contracts lack is still listed, minus those values", async () => {
    const started = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir });
    fake = started;
    // Set before the companion's first scan connects: thinkingLevel and runState are enums, `futureField` is unknown,
    // one capability operation has an unknown `support`.
    started.host = {
      ...started.host,
      thinkingLevel: "ultra",
      runState: "paused",
      futureField: 1,
      capabilities: {
        ...started.host.capabilities,
        operations: [...started.host.capabilities.operations, { id: "omp.future", support: "maybe" }],
      },
    } as unknown as OmpHostSummary;

    const hosts = await until(listHosts, (list) => list.length > 0);
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({ hostGeneration: started.hostGeneration, attached: true, runState: "unknown" });
    expect(hosts[0]!.thinkingLevel).toBeUndefined();
    expect(hosts[0]!.capabilities.operations.map((op) => op.id)).not.toContain("omp.future");

    const repaired = logged("wire.repaired").find((line) => line.source === "ipc:ipc.hello.ok");
    expect(repaired).toMatchObject({ hostGeneration: started.hostGeneration, ompVersion: "18.3.5" });
    expect(logged("ipc.frame-invalid")).toEqual([]);
  });

  test("a later ipc.host update, a raw snapshot and a raw roster event with unreadable values are applied minus those values", async () => {
    const started = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir });
    fake = started;
    started.hostCommands = {
      commands: [{ name: "ok", description: "fine", source: "extension" }, { name: 7 }],
      models: [],
      thinkingLevels: ["low", "ultra"],
    } as unknown as typeof started.hostCommands;
    await until(listHosts, (list) => list.length > 0);

    started.updateHost({ thinkingLevel: "ultra", runState: "paused", sessionName: "Renamed" } as unknown as Partial<OmpHostSummary>);
    const hosts = await until(listHosts, (list) => list[0]?.sessionName === "Renamed");
    expect(hosts[0]).toMatchObject({ sessionName: "Renamed", runState: "unknown", thinkingLevels: ["low"] });
    expect(hosts[0]!.thinkingLevel).toBeUndefined();
    expect(hosts[0]!.commands.map((c) => c.name)).toEqual(["ok"]);

    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: started.hostGeneration });
    await ws.next("app.snapshot");
    const agent = (agentId: string, role: string) => ({
      ns: "omp.agent",
      agentId,
      parentAgentId: null,
      logicalSessionId: "session-1",
      role,
      runState: "idle",
    });
    started.emitRaw({ kind: "roster", agents: [agent("root", "root"), agent("future", "ghost")] } as never);
    const roster = await ws.next("app.event", (m) => m.body.ns === "omp.observation" && m.body.kind === "agent-roster");
    expect(ws.invalid).toEqual([]);
    expect(roster.body.ns === "omp.observation" && roster.body.kind === "agent-roster" && roster.body.agents.map((a) => [a.agentId, a.role])).toEqual([
      ["root", "root"],
      ["future", "unknown"],
    ]);
    expect(logged("ipc.frame-invalid")).toEqual([]);
    ws.close();
  });

  test("a frame that cannot be repaired is still logged and dropped", async () => {
    const started = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir });
    fake = started;
    await until(listHosts, (list) => list.length > 0);
    started.updateHost({ pid: -1, sessionName: "Unreadable" } as unknown as Partial<OmpHostSummary>);
    await until(async () => logged("ipc.frame-invalid"), (lines) => lines.length > 0);
    expect(logged("ipc.frame-invalid")).toHaveLength(1);
    expect(logged("wire.dropped").some((line) => line.source === "ipc:ipc.host")).toBe(true);
    expect((await listHosts())[0]!.sessionName).toBe("Fake session");
  });
});
