import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostModelsResponse, HostSnapshotResponse, HostsResponse, parseWith, type PairResponse, type PendingAnswer, type RawMessage } from "@omp-mobile/contracts";
import { sessionChildIds } from "../src/hosts";
import { encodeSessionDirName } from "../src/sessions";
import { FakeExtension, type FakeExtensionOptions } from "./fakes/fake-extension";
import { authed, pairDevice, scope, startTestCompanion, WsClient, type TestCompanion } from "./helpers";

let t: TestCompanion;
let pairing: PairResponse;
const fakes: FakeExtension[] = [];
const temps: string[] = [];

beforeEach(async () => {
  t = await startTestCompanion();
  pairing = await pairDevice(t.companion);
});

afterEach(async () => {
  for (const fake of fakes.splice(0)) fake.stop({ cleanup: true });
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  await t.close();
});

function startFake(opts: Partial<FakeExtensionOptions> = {}): FakeExtension {
  const fake = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, ...opts });
  fakes.push(fake);
  return fake;
}

/** Short /tmp paths: unix socket paths are limited to 103 bytes. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(`/tmp/${prefix}`);
  temps.push(dir);
  return dir;
}

async function listHosts(): Promise<HostsResponse["hosts"]> {
  const res = await fetch(`${t.companion.url}/v1/hosts`, authed(pairing.token));
  expect(res.status).toBe(200);
  const parsed = parseWith(HostsResponse, await res.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.message.hosts;
}

/** Makes a registration look older than the startup grace period so a refused hello deletes it. */
function ageRegistration(file: string): void {
  const past = new Date(Date.now() - 60_000);
  utimesSync(file, past, past);
}

const assistantText = (text: string): RawMessage => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });

async function fetchSnapshot(generation: string): Promise<HostSnapshotResponse> {
  const res = await fetch(`${t.companion.url}/v1/hosts/${encodeURIComponent(generation)}/snapshot`, authed(pairing.token));
  const parsed = parseWith(HostSnapshotResponse, await res.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.message;
}

async function fetchModels(generation: string): Promise<HostModelsResponse> {
  const res = await fetch(`${t.companion.url}/v1/hosts/${encodeURIComponent(generation)}/models`, authed(pairing.token));
  expect(res.status).toBe(200);
  const parsed = parseWith(HostModelsResponse, await res.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.message;
}

describe("host discovery", () => {
  test("/v1/hosts lists a raw bridge as attached; the snapshot route returns the companion's projection and cursor", async () => {
    const fake = startFake();
    const hosts = await listHosts();
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({ hostGeneration: fake.hostGeneration, attached: true, logicalSessionId: "session-1" });

    // The projected event on a subscription is the signal that the companion applied the raw event.
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    fake.appendMessage(assistantText("hi"));
    await ws.next("app.event");
    ws.close();
    const snapshot = await fetchSnapshot(fake.hostGeneration);
    expect(snapshot.cursor).toEqual({
      scope: "omp.observation",
      generation: fake.hostGeneration,
      position: "1",
      retention: "host-snapshot-plus-deltas",
    });
    expect(snapshot.snapshot.transcript).toEqual([
      { id: "m0", kind: "user", text: "hello", partial: false, timestamp: "2026-09-28T12:00:00.000Z" },
      { id: "m1", kind: "assistant", markdown: "hi", stopReason: "stop", partial: false },
    ]);

    const missing = await fetch(`${t.companion.url}/v1/hosts/nope/snapshot`, authed(pairing.token));
    expect(missing.status).toBe(404);
    const noModels = await fetch(`${t.companion.url}/v1/hosts/nope/models`, authed(pairing.token));
    expect(noModels.status).toBe(404);
    expect((await fetch(`${t.companion.url}/v1/hosts/${encodeURIComponent(fake.hostGeneration)}/models`)).status).toBe(401);
  });

  test("a host OMP blocks on an ask dialog lists awaitingInput, and subscribers get it on the summary", async () => {
    const fake = startFake();
    expect((await listHosts())[0]?.awaitingInput).toBe(false);
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    fake.emitRaw({ kind: "session", event: { type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask", args: { question: "Ship it?", options: ["Yes", "No"] } } });
    await ws.next("app.event", (m) => m.body.ns === "omp.host" && m.body.awaitingInput === true);
    expect((await listHosts())[0]?.awaitingInput).toBe(true);
    fake.emitRaw({ kind: "session", event: { type: "tool_execution_end", toolCallId: "ask-1", toolName: "ask", isError: false } });
    await ws.next("app.event", (m) => m.body.ns === "omp.host" && m.body.awaitingInput === false);
    expect((await listHosts())[0]?.awaitingInput).toBe(false);
    ws.close();
  });

  test("a bridge without the companion's raw protocol is not listed, never reconnected, logged once, and its registration is kept", async () => {
    const noRaw = startFake({ rawProtocol: null });
    const otherRaw = startFake({ rawProtocol: 2 });
    expect(await listHosts()).toEqual([]);
    // Later scans (each awaited) do not ask again: each host got exactly one hello.
    for (let i = 0; i < 3; i++) await t.companion.hosts.scan();
    expect(await listHosts()).toEqual([]);
    for (const fake of [noRaw, otherRaw]) {
      expect(fake.received).toEqual(["ipc.hello"]);
      expect(existsSync(fake.registrationFile)).toBe(true);
    }
    const skipped = readFileSync(t.companion.paths.logFile, "utf8")
      .split("\n")
      .filter((line) => line.includes("host.bridge-unsupported"));
    expect(skipped).toHaveLength(2);

    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-u", scope, hostGeneration: noRaw.hostGeneration });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "sub-u")).toMatchObject({ outcome: "rejected", code: "stale-generation" });
    ws.close();
    const snapshot = await fetch(`${t.companion.url}/v1/hosts/${encodeURIComponent(noRaw.hostGeneration)}/snapshot`, authed(pairing.token));
    expect(snapshot.status).toBe(404);
  });

  test("a newer bridge's unknown fields and event kinds are skipped, not fatal: the host stays listed and observable", async () => {
    const fake = startFake();
    // Synchronously after start(): the companion has not said hello yet, so hello reports these fields (`models`: a
    // bridge from before the model catalog moved off the summary).
    fake.host = { ...fake.host, futureSummaryField: { a: 1 }, models: [{ id: "legacy" }] } as typeof fake.host;
    const hosts = await listHosts();
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).not.toHaveProperty("futureSummaryField");
    expect(hosts[0]).not.toHaveProperty("models");

    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    const body = { kind: "session", event: { type: "message_end", message: assistantText("still read") }, index: 1, futureBodyField: true };
    fake.messages.push(assistantText("still read"));
    fake.emitRaw(body as Parameters<FakeExtension["emitRaw"]>[0]);
    expect((await ws.next("app.event")).body).toMatchObject({ kind: "transcript-append", entry: { id: "m1", markdown: "still read" } });
    // An event kind this companion does not know keeps its seq: no gap, no resnapshot.
    fake.emitRaw({ kind: "future-kind", detail: 1 } as unknown as Parameters<FakeExtension["emitRaw"]>[0]);
    fake.emitRaw({ kind: "future-kind", detail: 2 } as unknown as Parameters<FakeExtension["emitRaw"]>[0]);
    fake.appendMessage(assistantText("after the unknown kind"));
    expect((await ws.next("app.event")).body).toMatchObject({ kind: "transcript-append", entry: { id: "m2" } });
    ws.close();
    expect(ws.invalid).toEqual([]);
    // Logged as a newer bridge's kind (info, once per kind), not as a corrupt frame.
    const lines = readFileSync(t.companion.paths.logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.event === "ipc.event-unknown")).toEqual([
      expect.objectContaining({ level: "info", kind: "future-kind" }),
    ]);
    expect(lines.some((line) => line.event === "ipc.frame-invalid")).toBe(false);
  });

  test("a live host whose hello fails keeps its registration (retried next scan) while its socket exists", async () => {
    const generation = `${process.pid}-0badbeef`;
    const socketPath = join(t.companion.paths.hostsDir, `${generation}.sock`);
    // Accepts the connection but never answers: a busy or version-skewed bridge.
    const silent = Bun.listen<undefined>({ unix: socketPath, socket: { data() {} } });
    const file = join(t.companion.paths.hostsDir, `${generation}.json`);
    writeFileSync(file, JSON.stringify({ hostId: "m", hostGeneration: generation, pid: process.pid, socketPath, ompVersion: "1", cwd: "/tmp", startedAt: new Date().toISOString() }));
    ageRegistration(file);
    try {
      expect(await listHosts()).toEqual([]);
      expect(existsSync(file)).toBe(true);
    } finally {
      silent.stop(true);
    }
  }, 10_000);

  test("a registration whose pid is dead is removed", async () => {
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    const fake = startFake({ pid: dead.pid });
    expect(await listHosts()).toEqual([]);
    expect(existsSync(fake.registrationFile)).toBe(false);
    expect(existsSync(fake.registration.socketPath)).toBe(false);
  });

  test("a registration whose hello reports another generation is removed", async () => {
    const fake = startFake({ reportedGeneration: "someone-else" });
    expect(await listHosts()).toEqual([]);
    expect(existsSync(fake.registrationFile)).toBe(false);
  });

  test("a registration whose socket refuses is removed once past the startup grace period", async () => {
    const fake = startFake();
    fake.stop();
    expect(await listHosts()).toEqual([]);
    expect(existsSync(fake.registrationFile)).toBe(true);
    ageRegistration(fake.registrationFile);
    expect(await listHosts()).toEqual([]);
    expect(existsSync(fake.registrationFile)).toBe(false);
  });

  test("invalid registration files are ignored", async () => {
    writeFileSync(join(t.companion.paths.hostsDir, "junk.json"), JSON.stringify({ hostId: "x" }));
    expect(await listHosts()).toEqual([]);
  });

  test("a registration whose socket lies outside the hosts directory is ignored and never dialed", async () => {
    const fake = startFake({ socketPath: join(tempDir("ompm-fs-"), "bridge.sock") });
    expect(await listHosts()).toEqual([]);
    expect(fake.connections).toBe(0);
  });
});

describe("observation over WebSocket", () => {
  test("connection.ready reports the live host and its capabilities", async () => {
    const fake = startFake();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    const ready = await ws.hello(pairing);
    expect(ready.scope).toEqual(scope);
    expect(ready.host).toEqual({ available: true, hostId: "fake-mac", generation: fake.hostGeneration });
    expect(ready.capabilities.hostGeneration).toBe(fake.hostGeneration);
    const support = Object.fromEntries(ready.capabilities.operations.map((op) => [op.id, op.support]));
    expect(support).toMatchObject({
      "omp.observe.conversation": "supported",
      "omp.abort": "unsupported",
      "omp.session.new": "supported",
      "omp.launch": "supported",
      "terminal.attach": "supported",
    });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("omp.subscribe yields the projected app.snapshot then projected app.events with increasing cursor positions; losing the host yields resync", async () => {
    const fake = startFake({ messages: [{ role: "user", content: "hello" }, assistantText("earlier")] });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });

    const snapshot = await ws.next("app.snapshot");
    expect(snapshot.cursor).toEqual({
      scope: "omp.observation",
      generation: fake.hostGeneration,
      position: "0",
      retention: "host-snapshot-plus-deltas",
    });
    expect(snapshot.completeness).toBe("settled-snapshot");
    expect(snapshot.bodies).toHaveLength(2);
    expect(snapshot.bodies[0]).toMatchObject({ ns: "omp.conversation", transcript: [{ id: "m0", kind: "user" }, { id: "m1", kind: "assistant", markdown: "earlier" }] });
    // The host summary rides along with every snapshot.
    expect(snapshot.bodies[1]).toMatchObject({ ns: "omp.host", hostGeneration: fake.hostGeneration, attached: true });

    // Streaming, then its final message, then a run start: raw OMP events in, typed contract events out.
    const streaming = { role: "assistant", content: [{ type: "text", text: "partial" }] };
    fake.emitRaw({ kind: "session", event: { type: "message_update", message: streaming }, index: 2 });
    fake.appendMessage(assistantText("partial done"), 2);
    fake.emitRaw({ kind: "session", event: { type: "agent_start" } });
    const events = [await ws.next("app.event"), await ws.next("app.event"), await ws.next("app.event")];
    expect(events.map((e) => e.cursor.position)).toEqual(["1", "2", "3"]);
    expect(events.every((e) => e.attachmentId === snapshot.attachmentId && e.completeness === "live-partial")).toBe(true);
    expect(ws.indexOf(snapshot)).toBeLessThan(ws.indexOf(events[0]!));
    expect(events.map((e) => e.body)).toMatchObject([
      { kind: "transcript-append", entry: { id: "m2", kind: "assistant", markdown: "partial", partial: true } },
      { kind: "transcript-append", entry: { id: "m2", kind: "assistant", markdown: "partial done", partial: false } },
      { kind: "run-state", runState: "running" },
    ]);

    fake.updateHost({ model: "other-model" });
    const hostEvent = await ws.next("app.event", (e) => e.body.ns === "omp.host");
    expect(hostEvent.body).toMatchObject({ ns: "omp.host", model: "other-model", attached: true });
    fake.updateHost({ model: "third-model" });
    const secondHostEvent = await ws.next("app.event", (e) => e.body.ns === "omp.host");
    expect(secondHostEvent.body).toMatchObject({ ns: "omp.host", model: "third-model" });
    // Host summaries carry no seq, yet every app.event must advance the cursor or client-core drops it.
    expect([hostEvent.cursor.position, secondHostEvent.cursor.position]).toEqual(["4", "5"]);

    // The projection's next seq (4) is already behind the minted position; it still gets a later one.
    fake.appendMessage(assistantText("after host updates"));
    const later = await ws.next("app.event", (e) => e.body.ns === "omp.observation");
    expect(later.body).toMatchObject({ kind: "transcript-append", entry: { id: "m3" } });
    expect(later.cursor.position).toBe("6");

    fake.stop();
    const resync = await ws.next("app.resync-required");
    expect(resync.reason).toBe("generation-changed");
    expect(resync.cursor.position).toBe("6");
    expect(await listHosts()).toEqual([]);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("a missing raw seq tells observers to resnapshot, and the rebuilt mirror has the lost message", async () => {
    const fake = startFake();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    fake.appendMessage({ role: "user", content: "one" });
    fake.messages.push({ role: "user", content: "two" });
    fake.skipSeq();
    fake.appendMessage({ role: "user", content: "three" });
    expect((await ws.next("app.event")).body).toMatchObject({ kind: "transcript-append", entry: { id: "m1" } });
    expect((await ws.next("app.event")).body).toMatchObject({ kind: "incomplete", reason: "gap" });

    ws.send({ t: "omp.subscribe", clientOperationId: "sub-2", scope, hostGeneration: fake.hostGeneration });
    const again = await ws.next("app.snapshot");
    expect(again.bodies[0]).toMatchObject({ transcript: [{ id: "m0" }, { id: "m1" }, { id: "m2", text: "two" }, { id: "m3", text: "three" }] });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("a raw reset makes observers resnapshot: incomplete for a rewrite, session-switched for a new session", async () => {
    const fake = startFake({ messages: [{ role: "user", content: "a" }, assistantText("b")] });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");

    fake.messages.splice(0, fake.messages.length, { role: "compactionSummary", summary: "earlier work", tokensBefore: 1000 });
    fake.emitRaw({ kind: "reset", reason: "compacted", logicalSessionId: "session-1" });
    expect((await ws.next("app.event")).body).toMatchObject({ kind: "incomplete", reason: "compacted" });
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-2", scope, hostGeneration: fake.hostGeneration });
    const compacted = await ws.next("app.snapshot");
    expect(compacted.bodies[0]).toMatchObject({ transcript: [{ id: "m0", kind: "compaction", summary: "earlier work" }] });

    fake.host = { ...fake.host, logicalSessionId: "session-2" };
    fake.messages.splice(0, fake.messages.length);
    fake.emitRaw({ kind: "reset", reason: "session-switched", logicalSessionId: "session-2", previousLogicalSessionId: "session-1" });
    expect((await ws.next("app.event", (e) => e.body.ns === "omp.observation" && e.body.kind === "session-switched")).body).toMatchObject({
      logicalSessionId: "session-2",
      previousLogicalSessionId: "session-1",
    });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("a host summary change while observers resnapshot after a compaction reaches them with the new snapshot", async () => {
    const fake = startFake({ messages: [{ role: "user", content: "a" }, assistantText("b")] });
    fake.host = { ...fake.host, context: { tokens: 90, window: 8192, percent: 1.1 } };
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    expect((await ws.next("app.snapshot")).bodies[1]).toMatchObject({ ns: "omp.host", context: { percent: 1.1 } });

    // OMP's order after a compaction: the raw reset, then the one `ipc.host` with the new context (the bridge
    // dedups, so it is never repeated). The phone ignores events from the `incomplete` until its new snapshot.
    fake.messages.splice(0, fake.messages.length, { role: "compactionSummary", summary: "earlier work", tokensBefore: 1000 });
    fake.emitRaw({ kind: "reset", reason: "compacted", logicalSessionId: "session-1" });
    fake.updateHost({ context: { tokens: 5517, window: 8192, percent: 67.3 } });
    expect((await ws.next("app.event", (e) => e.body.ns === "omp.observation")).body).toMatchObject({ kind: "incomplete", reason: "compacted" });
    expect((await listHosts())[0]?.context?.percent).toBe(67.3);

    ws.send({ t: "omp.subscribe", clientOperationId: "sub-2", scope, hostGeneration: fake.hostGeneration });
    const again = await ws.next("app.snapshot");
    expect(again.bodies[0]).toMatchObject({ transcript: [{ id: "m0", kind: "compaction" }] });
    expect(again.bodies[1]).toMatchObject({ ns: "omp.host", context: { tokens: 5517, percent: 67.3 } });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("subscribing to an unknown generation is rejected", async () => {
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-x", scope, hostGeneration: "gone-1" });
    const result = await ws.next("request.result");
    expect(result).toMatchObject({ clientOperationId: "sub-x", outcome: "rejected", code: "stale-generation", targetGeneration: "gone-1" });
    ws.close();
  });

  test("omp.prompt is forwarded and admitted maps to accepted; stale sessions and aborts are rejected", async () => {
    const fake = startFake();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.prompt", clientOperationId: "p1", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1", text: "run tests" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "p1")).toMatchObject({
      outcome: "accepted",
      targetGeneration: fake.hostGeneration,
    });
    expect(fake.prompts).toEqual([{ t: "ipc.prompt", clientOperationId: "p1", logicalSessionId: "session-1", text: "run tests", mode: "auto" }]);

    ws.send({ t: "omp.prompt", clientOperationId: "p2", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "old-session", text: "x" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "p2")).toMatchObject({ outcome: "rejected", code: "stale-generation" });
    expect(fake.prompts).toHaveLength(1);

    ws.send({ t: "omp.abort", clientOperationId: "a1", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "a1")).toMatchObject({ outcome: "rejected", code: "capability-unsupported" });
    expect(fake.aborts).toEqual([{ t: "ipc.abort", clientOperationId: "a1", logicalSessionId: "session-1" }]);
    // Aborts are fenced like prompts: one aimed at a previous logical session never reaches the bridge.
    ws.send({ t: "omp.abort", clientOperationId: "a2", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "old-session" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "a2")).toMatchObject({ outcome: "rejected", code: "stale-generation" });
    expect(fake.aborts).toHaveLength(1);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("a bridge answering a prompt after 3s is still heard, and its unknown/sent maps to sent", async () => {
    const fake = startFake({ outcome: "unknown", code: "sent", resultDelayMs: 3_000 });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.prompt", clientOperationId: "p1", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1", text: "slow" });
    const result = await ws.next("request.result", (r) => r.clientOperationId === "p1", 8_000);
    expect(result).toEqual({ t: "request.result", clientOperationId: "p1", targetGeneration: fake.hostGeneration, outcome: "sent" });
    ws.close();
    expect(ws.invalid).toEqual([]);
  }, 10_000);

  test("omp.prompt forwards mode; a mode the host does not advertise is rejected without reaching the bridge", async () => {
    const fake = startFake();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    const base = { t: "omp.prompt", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1" } as const;
    ws.send({ ...base, clientOperationId: "s1", text: "steer this", mode: "steer" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "s1")).toMatchObject({ outcome: "accepted" });
    ws.send({ ...base, clientOperationId: "f1", text: "later", mode: "followUp" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "f1")).toMatchObject({ outcome: "rejected", code: "capability-unsupported" });
    expect(fake.prompts.map((p) => [p.clientOperationId, p.mode])).toEqual([["s1", "steer"]]);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("omp.session.new / omp.session.switch are forwarded to the bridge and answered by request.result", async () => {
    const project = tempDir("ompm-hp-");
    const sessionsDir = tempDir("ompm-hs-");
    const bucket = join(sessionsDir, encodeSessionDirName(project));
    mkdirSync(bucket);
    writeFileSync(t.companion.paths.configFile, JSON.stringify({ sessionsDir }));
    const fake = startFake({ cwd: project });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.session.new", clientOperationId: "n1", scope, hostGeneration: fake.hostGeneration });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "n1")).toMatchObject({
      outcome: "accepted",
      targetGeneration: fake.hostGeneration,
    });
    const sessionFile = join(bucket, "s.jsonl");
    ws.send({ t: "omp.session.switch", clientOperationId: "w1", scope, hostGeneration: fake.hostGeneration, sessionFile });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "w1")).toMatchObject({ outcome: "accepted" });
    expect(fake.sessionOps).toEqual([
      { t: "ipc.session.new", clientOperationId: "n1" },
      { t: "ipc.session.switch", clientOperationId: "w1", sessionFile },
    ]);

    ws.send({ t: "omp.session.new", clientOperationId: "n2", scope, hostGeneration: "gone-1" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "n2")).toMatchObject({ outcome: "rejected", code: "stale-generation" });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("omp.session.switch outside the host's own session bucket is forbidden and never reaches the bridge", async () => {
    const project = tempDir("ompm-hp-");
    const sessionsDir = tempDir("ompm-hs-");
    const bucket = join(sessionsDir, encodeSessionDirName(project));
    mkdirSync(bucket);
    const otherBucket = join(sessionsDir, encodeSessionDirName(tempDir("ompm-ho-")));
    mkdirSync(otherBucket);
    const outside = tempDir("ompm-hx-");
    writeFileSync(join(outside, "secret.jsonl"), "{}\n");
    symlinkSync(join(outside, "secret.jsonl"), join(bucket, "link.jsonl"));
    writeFileSync(t.companion.paths.configFile, JSON.stringify({ sessionsDir }));
    const fake = startFake({ cwd: project });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    const refused = [
      join(outside, "secret.jsonl"),
      join(otherBucket, "s.jsonl"),
      join(sessionsDir, "s.jsonl"),
      join(bucket, "..", encodeSessionDirName(outside), "s.jsonl"),
      join(bucket, "link.jsonl"),
      join(bucket, "sub", "s.jsonl"),
    ];
    for (const [i, sessionFile] of refused.entries()) {
      ws.send({ t: "omp.session.switch", clientOperationId: `x${i}`, scope, hostGeneration: fake.hostGeneration, sessionFile });
      expect(await ws.next("request.result", (r) => r.clientOperationId === `x${i}`)).toMatchObject({ outcome: "rejected", code: "forbidden" });
    }
    expect(fake.sessionOps).toEqual([]);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("OMP commands need the omp.observe grant from connection.hello", async () => {
    const fake = startFake();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing, ["terminal"]);
    ws.send({ t: "omp.prompt", clientOperationId: "p1", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1", text: "hi" });
    ws.send({ t: "omp.abort", clientOperationId: "a1", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1" });
    ws.send({ t: "omp.session.new", clientOperationId: "n1", scope, hostGeneration: fake.hostGeneration });
    for (const id of ["p1", "a1", "n1"]) {
      expect(await ws.next("request.result", (r) => r.clientOperationId === id)).toMatchObject({ outcome: "rejected", code: "forbidden" });
    }
    expect([fake.prompts, fake.aborts, fake.sessionOps]).toEqual([[], [], []]);
    ws.close();
  });

  test("a bridge without session capabilities is never sent session frames", async () => {
    const fake = startFake();
    // Synchronously after start(): the companion has not connected yet, so hello reports this manifest.
    const operations = fake.host.capabilities.operations.filter((op) => !op.id.startsWith("omp.session."));
    fake.host = { ...fake.host, capabilities: { ...fake.host.capabilities, operations } };
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.session.new", clientOperationId: "n1", scope, hostGeneration: fake.hostGeneration });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "n1")).toMatchObject({ outcome: "rejected", code: "capability-unsupported" });
    expect(fake.sessionOps).toEqual([]);
    ws.close();
  });

  test("omp.answer is forwarded as ipc.answer and its receipt maps like a prompt's; a previous session's answer never reaches the bridge", async () => {
    const fake = startFake();
    const late = startFake({ outcome: "unknown", code: "no-receipt" });
    const lost = startFake({ outcome: "rejected", code: "interaction-not-pending" });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    const answer: PendingAnswer = { kind: "select", answers: [{ questionId: "db", selected: ["Postgres"], note: "keep it small" }] };
    const send = (target: FakeExtension, clientOperationId: string, logicalSessionId = "session-1") =>
      ws.send({ t: "omp.answer", clientOperationId, scope, hostGeneration: target.hostGeneration, logicalSessionId, interactionId: "ask:ask-1", answer });

    send(fake, "q1");
    expect(await ws.next("request.result", (r) => r.clientOperationId === "q1")).toEqual({
      t: "request.result",
      clientOperationId: "q1",
      targetGeneration: fake.hostGeneration,
      outcome: "accepted",
    });
    expect(fake.answers).toEqual([{ t: "ipc.answer", clientOperationId: "q1", logicalSessionId: "session-1", interactionId: "ask:ask-1", answer }]);
    // OMP took the answer but showed no end of the ask in the bridge's window: the phone hears `unknown`, not success.
    send(late, "q2");
    expect(await ws.next("request.result", (r) => r.clientOperationId === "q2")).toMatchObject({ outcome: "unknown", code: "no-receipt" });
    // The terminal answered first: the loser is told so.
    send(lost, "q3");
    expect(await ws.next("request.result", (r) => r.clientOperationId === "q3")).toMatchObject({ outcome: "rejected", code: "interaction-not-pending" });

    send(fake, "q4", "old-session");
    expect(await ws.next("request.result", (r) => r.clientOperationId === "q4")).toMatchObject({ outcome: "rejected", code: "stale-generation" });
    expect(fake.answers).toHaveLength(1);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("omp.command is forwarded as ipc.command; a failure's code and detail reach the phone", async () => {
    const fake = startFake();
    const failing = startFake({ outcome: "rejected", code: "command-failed", detail: "unknown model nope/x" });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    const base = { t: "omp.command", scope, logicalSessionId: "session-1" } as const;
    ws.send({ ...base, clientOperationId: "c1", hostGeneration: fake.hostGeneration, command: { op: "rename", name: "Release prep" } });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "c1")).toMatchObject({ outcome: "accepted", targetGeneration: fake.hostGeneration });
    ws.send({ ...base, clientOperationId: "c2", hostGeneration: fake.hostGeneration, command: { op: "compact", instructions: "keep the plan" } });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "c2")).toMatchObject({ outcome: "accepted" });
    expect(fake.typedCommands).toEqual([
      { t: "ipc.command", clientOperationId: "c1", logicalSessionId: "session-1", command: { op: "rename", name: "Release prep" } },
      { t: "ipc.command", clientOperationId: "c2", logicalSessionId: "session-1", command: { op: "compact", instructions: "keep the plan" } },
    ]);

    ws.send({ ...base, clientOperationId: "c3", hostGeneration: failing.hostGeneration, command: { op: "model", model: "nope/x" } });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "c3")).toEqual({
      t: "request.result",
      clientOperationId: "c3",
      targetGeneration: failing.hostGeneration,
      outcome: "rejected",
      code: "command-failed",
      detail: "unknown model nope/x",
    });

    ws.send({ ...base, clientOperationId: "c4", hostGeneration: fake.hostGeneration, logicalSessionId: "old-session", command: { op: "thinking", level: "high" } });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "c4")).toMatchObject({ outcome: "rejected", code: "stale-generation" });
    expect(fake.typedCommands).toHaveLength(2);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("a bridge without omp.answer-ui / omp.command is never sent answer or command frames", async () => {
    const fake = startFake();
    // Synchronously after start(): the companion has not connected yet, so hello reports this manifest.
    const operations = fake.host.capabilities.operations.filter((op) => op.id !== "omp.answer-ui" && op.id !== "omp.command");
    fake.host = { ...fake.host, capabilities: { ...fake.host.capabilities, operations } };
    const ws = await WsClient.open(t.companion.url, pairing.token);
    const ready = await ws.hello(pairing);
    const support = Object.fromEntries(ready.capabilities.operations.map((op) => [op.id, [op.support, op.reason]]));
    expect(support["omp.answer-ui"]).toEqual(["unsupported", "not advertised by the OMP extension"]);
    expect(support["omp.command"]).toEqual(["unsupported", "not advertised by the OMP extension"]);
    const target = { scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1" };
    ws.send({ t: "omp.answer", clientOperationId: "q1", ...target, interactionId: "ask:ask-1", answer: { kind: "cancel" } });
    ws.send({ t: "omp.command", clientOperationId: "c1", ...target, command: { op: "rename", name: "x" } });
    for (const id of ["q1", "c1"]) {
      expect(await ws.next("request.result", (r) => r.clientOperationId === id)).toMatchObject({ outcome: "rejected", code: "capability-unsupported" });
    }
    expect(fake.received).not.toContain("ipc.answer");
    expect(fake.received).not.toContain("ipc.command");
    ws.close();
  });

  test("an open ask turns read-only on the phone when the bridge stops advertising omp.answer-ui", async () => {
    const fake = startFake();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    const args = { questions: [{ id: "go", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] };
    fake.emitRaw({ kind: "session", event: { type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask", args } });
    const pendingUi = (answerable: boolean) =>
      ws.next("app.event", (m) => m.body.ns === "omp.observation" && m.body.kind === "pending-ui" && m.body.entries[0]?.answerable === answerable);
    const open = await pendingUi(true);
    expect(open.body).toMatchObject({ entries: [{ id: "ask:ask-1", questions: [{ id: "go", allowCustom: true }] }] });
    const operations = fake.host.capabilities.operations.map((op) => (op.id === "omp.answer-ui" ? { ...op, support: "unsupported" as const, reason: "reloaded" } : op));
    fake.updateHost({ capabilities: { ...fake.host.capabilities, operations } });
    await pendingUi(false);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("the host summary carries the bridge's commands but no model catalog; /models serves it and follows a commands body", async () => {
    const fake = startFake();
    // Before the companion connects: its raw snapshot carries these.
    fake.hostCommands = {
      commands: [{ name: "deploy", description: "Ship to staging", source: "extension" }],
      models: [{ id: "anthropic/claude-opus", label: "Opus", provider: "anthropic" }],
      thinkingLevels: ["off", "low", "high"],
    };
    const { models, ...summaryPart } = fake.hostCommands;
    const [listed] = await listHosts();
    expect(listed).toMatchObject(summaryPart);
    expect(listed).not.toHaveProperty("models");
    expect(await fetchModels(fake.hostGeneration)).toEqual({ models });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    const snapshot = await ws.next("app.snapshot");
    expect(snapshot.bodies.find((body) => body.ns === "omp.host")).not.toHaveProperty("models");
    const reloaded = { commands: [{ name: "review", source: "file" as const }], models: [{ id: "openai/gpt-5" }], thinkingLevels: [] };
    fake.setCommands(reloaded);
    const hostEvent = await ws.next("app.event", (m) => m.body.ns === "omp.host" && m.body.commands[0]?.name === "review");
    expect(hostEvent.body).toMatchObject({ commands: reloaded.commands, thinkingLevels: [] });
    expect(hostEvent.body).not.toHaveProperty("models");
    expect((await listHosts())[0]).toMatchObject({ commands: reloaded.commands, thinkingLevels: [] });
    expect(await fetchModels(fake.hostGeneration)).toEqual({ models: reloaded.models });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("an idle host whose subagent runs is listed with agentsRunning, and subscribers get each change", async () => {
    const fake = startFake();
    // Synchronously after start(): hello reports the main agent idle while a background subagent runs.
    fake.host = { ...fake.host, runState: "idle", agentsRunning: 1 };
    expect((await listHosts())[0]).toMatchObject({ runState: "idle", agentsRunning: 1 });
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    fake.updateHost({ agentsRunning: 0 });
    await ws.next("app.event", (m) => m.body.ns === "omp.host" && m.body.agentsRunning === 0);
    expect((await listHosts())[0]).toMatchObject({ runState: "idle", agentsRunning: 0 });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("a running host whose bridge promised a heartbeat is marked unresponsive after three missed beats and cleared by the next frame; an old bridge never is", async () => {
    const heartbeatMs = 100;
    const fake = startFake({ heartbeatMs });
    const old = startFake();
    // Synchronously after start(): hello reports a live run for both.
    fake.host = { ...fake.host, runState: "running" };
    old.host = { ...old.host, runState: "running" };
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: fake.hostGeneration });
    await ws.next("app.snapshot");
    const unresponsive = (flagged: boolean) =>
      ws.next("app.event", (m) => m.body.ns === "omp.host" && (m.body.unresponsiveSince !== undefined) === flagged);
    const byGeneration = async () => new Map((await listHosts()).map((h) => [h.hostGeneration, h]));

    // Real time on purpose: the watchdog runs in the companion process against real bridge sockets, so the silence
    // it measures has to be real. Beats for longer than three intervals keep the host responsive, and an unchanged
    // summary is not repeated to the phone.
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(heartbeatMs);
      fake.beat();
    }
    expect((await byGeneration()).get(fake.hostGeneration)).not.toHaveProperty("unresponsiveSince");
    expect(ws.messages.filter((m) => m.t === "app.event" && m.body.ns === "omp.host")).toHaveLength(0);

    // Silence: flagged with the time it was last heard from, pushed to observers and listed.
    const lastBeat = Date.now();
    const flagged = await unresponsive(true);
    const since = flagged.body.ns === "omp.host" ? Date.parse(flagged.body.unresponsiveSince!) : NaN;
    expect(Math.abs(since - lastBeat)).toBeLessThan(heartbeatMs);
    const listed = await byGeneration();
    expect(listed.get(fake.hostGeneration)?.unresponsiveSince).toBe(new Date(since).toISOString());
    // The old bridge promised no heartbeat: silent just as long, never flagged.
    expect(listed.get(old.hostGeneration)?.runState).toBe("running");
    expect(listed.get(old.hostGeneration)).not.toHaveProperty("unresponsiveSince");

    // Stop is still sent (OMP may resume and act on it); the bridge's answer is a frame, so the flag clears.
    ws.send({ t: "omp.abort", clientOperationId: "a1", scope, hostGeneration: fake.hostGeneration, logicalSessionId: "session-1" });
    await ws.next("request.result", (r) => r.clientOperationId === "a1");
    expect(fake.aborts).toHaveLength(1);
    await unresponsive(false);

    // Silent again, then a heartbeat clears it.
    await unresponsive(true);
    fake.beat();
    await unresponsive(false);
    expect((await byGeneration()).get(fake.hostGeneration)).not.toHaveProperty("unresponsiveSince");

    // An idle host sends no beats and is never flagged.
    fake.updateHost({ runState: "idle" });
    await Bun.sleep(heartbeatMs * 5);
    expect((await byGeneration()).get(fake.hostGeneration)).not.toHaveProperty("unresponsiveSince");
    expect(ws.messages.filter((m) => m.t === "app.event" && m.body.ns === "omp.host" && m.body.unresponsiveSince !== undefined)).toHaveLength(2);
    ws.close();
    expect(ws.invalid).toEqual([]);
  });
});

test("a session's transcript listing names subagents and advisors by stem, never backups", () => {
  const dir = tempDir("ompm-children-");
  const sessionFile = join(dir, "s.jsonl");
  expect(sessionChildIds(sessionFile)).toEqual(new Set());
  mkdirSync(join(dir, "s"));
  for (const name of ["Scout.jsonl", "__advisor.jsonl", "__advisor.security.jsonl", "Scout.bak.jsonl", "notes.txt"]) writeFileSync(join(dir, "s", name), "");
  expect(sessionChildIds(sessionFile)).toEqual(new Set(["Scout", "__advisor", "__advisor.security"]));
  expect(sessionChildIds(null)).toBeNull();
});
