import { describe, expect, test } from "bun:test";
import {
  type CapabilitiesManifest,
  type EventEnvelope,
  KnownCapabilityIds,
  type OmpSubagentTranscriptSnapshot,
  type OmpSubagentTranscriptSubscribe,
  type OmpSubagentTranscriptTarget,
  type Snapshot,
} from "@omp-mobile/contracts";
import { companionSupport, PROTOCOL_MISMATCH, subagentTranscriptKey } from "../src";
import { BASE, capabilities, connected, FakeWebSocket, flush, GEN, readyMsg, scope, snapshotMsg } from "./fakes";

const target: OmpSubagentTranscriptTarget = {
  root: { cwd: "/tmp/project", rootSessionFile: "/tmp/sessions/root.jsonl", rootLogicalSessionId: "root-uuid" },
  agentPath: ["design-2", "design-2.OurRoster"],
};
const key = subagentTranscriptKey(target);
const childCapabilities: CapabilitiesManifest = {
  ...capabilities,
  operations: [...capabilities.operations, { id: KnownCapabilityIds.ompObserveSubagentTranscript, support: "supported" }],
};
function childSnapshot(sub: OmpSubagentTranscriptSubscribe, position = "1", overrides: Partial<OmpSubagentTranscriptSnapshot> = {}): Snapshot {
  return {
    t: "app.snapshot", schemaVersion: 1, scope, attachmentId: `att-${sub.observationId}`,
    // Deliberately collide with a host generation: cursor scope, not generation, routes the frame.
    cursor: { scope: "omp.subagent-transcript", generation: GEN, position, retention: "file-snapshot-replace" },
    completeness: "settled-snapshot",
    bodies: [{
      ns: "omp.subagent-transcript", observationId: sub.observationId, target: sub.target,
      logicalSessionId: "child-uuid", sessionFile: "/tmp/sessions/root/design-2/design-2.OurRoster.jsonl",
      availability: "ready", runState: "unknown", updateGranularity: "persisted-message", truncatedBefore: 0,
      transcript: [{ id: "m1", kind: "assistant", markdown: "child only", partial: false }], ...overrides,
    }],
  };
}
function childStatus(sub: OmpSubagentTranscriptSubscribe): EventEnvelope {
  return {
    t: "app.event", schemaVersion: 1, scope, attachmentId: `att-${sub.observationId}`,
    cursor: { scope: "omp.subagent-transcript", generation: GEN, position: "2", retention: "file-snapshot-replace" },
    completeness: "incomplete",
    body: { ns: "omp.subagent-transcript-status", observationId: sub.observationId, state: "unavailable", code: "not-found" },
  };
}
function latestSubscribe(ws: FakeWebSocket): OmpSubagentTranscriptSubscribe {
  const sub = ws.sentOf("omp.subagent-transcript.subscribe").at(-1);
  if (!sub) throw new Error("no child subscribe");
  return sub;
}

describe("child subscriptions on the shared client socket", () => {
  test("companion capability reaches UI selectors without requiring a host capability", async () => {
    const h = await connected();
    expect(companionSupport(h.client.store.getState().connection, KnownCapabilityIds.ompObserveSubagentTranscript).support).toBe("unsupported");
    h.ws.drop();
    h.timers.advance(500);
    await flush();
    const ws = FakeWebSocket.last;
    ws.open();
    ws.receive(readyMsg(undefined, childCapabilities));
    expect(companionSupport(h.client.store.getState().connection, KnownCapabilityIds.ompObserveSubagentTranscript)).toEqual({ support: "supported" });
  });

  test("an omitted child capability sends no subscription or release cleanup", async () => {
    const h = await connected();
    const first = h.client.observeSubagentTranscript(target);
    const second = h.client.observeSubagentTranscript(target);
    expect(h.ws.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(0);
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true, snapshot: null });
    first(); second();
    expect(h.ws.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(0);
  });

  for (const support of ["unsupported", "unverified"] as const) {
    test(`an explicitly ${support} child capability sends no subscription`, async () => {
      const h = await connected({
        companionCapabilities: {
          ...capabilities,
          operations: [{ id: KnownCapabilityIds.ompObserveSubagentTranscript, support }],
        },
      });
      const stop = h.client.observeSubagentTranscript(target);
      expect(h.ws.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(0);
      stop();
      expect(h.ws.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(0);
    });
  }

  test("refcounts share one child subscribe and socket; last release retains the stale view", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    const first = h.client.observeSubagentTranscript(target);
    const second = h.client.observeSubagentTranscript({ root: { ...target.root }, agentPath: [...target.agentPath] });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.ws.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(1);
    h.ws.receive(childSnapshot(latestSubscribe(h.ws)));
    const snapshot = h.client.store.getState().subagentObservations[key]?.snapshot;
    first(); first();
    expect(h.ws.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(0);
    second(); second();
    expect(h.ws.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(1);
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true });
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    const again = h.client.observeSubagentTranscript(target);
    expect(h.ws.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(2);
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    again();
  });

  test("child snapshots/status and same entry IDs never touch the parent", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(1));
    const parent = h.client.store.getState().observations[GEN];
    const stop = h.client.observeSubagentTranscript(target);
    const sub = latestSubscribe(h.ws);
    h.ws.receive(childSnapshot(sub));
    expect(h.client.store.getState().observations[GEN]).toBe(parent);
    h.ws.receive(childStatus(sub));
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true, status: { code: "not-found" } });
    expect(h.client.store.getState().subagentObservations[key]?.snapshot?.transcript[0]?.id).toBe("m1");
    expect(h.client.store.getState().observations[GEN]).toBe(parent);
    h.ws.receive(childSnapshot(sub, "3"));
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: false, status: null });
    stop();
    expect(h.ws.sentOf("omp.unsubscribe")).toHaveLength(0);
    expect(h.ws.sent.some((message) => ["omp.prompt", "omp.abort", "omp.answer", "omp.command", "omp.session.new", "omp.session.switch"].includes(message.t))).toBe(false);
  });

  test("same stems under different roots remain independent and wrong-scope frames are ignored", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    h.client.observeSubagentTranscript(target);
    const first = latestSubscribe(h.ws);
    const other = { ...target, root: { ...target.root, rootSessionFile: "/tmp/sessions/other.jsonl", rootLogicalSessionId: "another-root" } };
    h.client.observeSubagentTranscript(other);
    const second = latestSubscribe(h.ws);
    expect(h.ws.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(2);
    const foreign = childSnapshot(first);
    h.ws.receive({ ...foreign, scope: { ...scope, principal: "another-device" } });
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBeNull();
    h.ws.receive(childSnapshot(first));
    h.ws.receive(childSnapshot(second, "1", { logicalSessionId: "other-child" }));
    expect(h.client.store.getState().subagentObservations[key]?.snapshot?.logicalSessionId).toBe("child-uuid");
    expect(h.client.store.getState().subagentObservations[subagentTranscriptKey(other)]?.snapshot?.logicalSessionId).toBe("other-child");
  });

  test("disconnect retains stale content and reconnect resubscribes each target once with fresh fences", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    h.client.observeSubagentTranscript(target);
    h.client.observeSubagentTranscript(target);
    const old = latestSubscribe(h.ws);
    h.ws.receive(childSnapshot(old));
    const snapshot = h.client.store.getState().subagentObservations[key]?.snapshot;
    h.ws.drop();
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true });
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    h.timers.advance(500);
    await flush();
    const ws = FakeWebSocket.last;
    ws.open(); ws.receive(readyMsg(undefined, childCapabilities));
    expect(ws.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(1);
    const fresh = latestSubscribe(ws);
    expect(fresh.observationId).not.toBe(old.observationId);
    expect(fresh.target).toEqual(target);
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true });
    ws.receive(childSnapshot(old, "9"));
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    ws.receive(childSnapshot(fresh));
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: false });
  });

  test("reconnect capability removal blocks automatic resume before cleanup and restoration resumes retained refs", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    const first = h.client.observeSubagentTranscript(target);
    const second = h.client.observeSubagentTranscript(target);
    const old = latestSubscribe(h.ws);
    h.ws.receive(childSnapshot(old));
    const snapshot = h.client.store.getState().subagentObservations[key]?.snapshot;
    h.ws.drop();
    h.timers.advance(500);
    await flush();
    const unsupported = FakeWebSocket.last;
    unsupported.open(); unsupported.receive(readyMsg());
    // Assert before releasing any screen refs: onReady must not send a speculative child request.
    expect(unsupported.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(0);
    expect(unsupported.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(0);
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true });
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    unsupported.receive(childSnapshot(old, "9"));
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    first();
    expect(unsupported.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(0);

    unsupported.drop();
    h.timers.advance(500);
    await flush();
    const restored = FakeWebSocket.last;
    restored.open(); restored.receive(readyMsg(undefined, childCapabilities));
    expect(restored.sentOf("omp.subagent-transcript.subscribe")).toHaveLength(1);
    const fresh = latestSubscribe(restored);
    expect(fresh.observationId).not.toBe(old.observationId);
    expect(fresh.target).toEqual(target);
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
    restored.receive(childSnapshot(fresh));
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: false });
    second();
    expect(restored.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(1);
  });

  test("subscribe rejection retains the view and surfaces its exact source code", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    const stop = h.client.observeSubagentTranscript(target);
    h.ws.receive(childSnapshot(latestSubscribe(h.ws)));
    const snapshot = h.client.store.getState().subagentObservations[key]?.snapshot;
    stop();
    h.client.observeSubagentTranscript(target);
    const sub = latestSubscribe(h.ws);
    h.ws.receive({ t: "request.result", clientOperationId: sub.clientOperationId, targetGeneration: null, outcome: "rejected", code: "stale-root" });
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true, status: { code: "stale-root" } });
    expect(h.client.store.getState().subagentObservations[key]?.snapshot).toBe(snapshot);
  });

  test("unreadable first child snapshots report failure without poisoning a colliding parent generation", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    h.client.observe(GEN); h.ws.receive(snapshotMsg(1));
    const parent = h.client.store.getState().observations[GEN];
    h.client.observeSubagentTranscript(target);
    const frame = childSnapshot(latestSubscribe(h.ws));
    h.ws.receive({ ...frame, bodies: frame.bodies.map((body) => ({ ...body, updateGranularity: "token" })) });
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true, status: { state: "incomplete", code: PROTOCOL_MISMATCH } });
    expect(h.client.store.getState().observations[GEN]).toBe(parent);
  });

  test("directory requests use the frozen root tuple and validate the strict metadata response", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/subagent-transcripts", { status: 200, body: { root: target.root, transcripts: [] } });
    expect(await h.client.subagentTranscripts.list(target.root)).toEqual({ root: target.root, transcripts: [] });
    const call = h.fetch.calls.at(-1);
    expect(call?.headers.authorization).toBeDefined();
    expect(Object.fromEntries(new URL(call?.url ?? BASE).searchParams)).toEqual(target.root);
    // A field from a newer companion is ignored, not a failure.
    h.fetch.route("GET /v1/subagent-transcripts", { status: 200, body: { root: target.root, transcripts: [], arbitrary: true } });
    expect(await h.client.subagentTranscripts.list(target.root)).toEqual({ root: target.root, transcripts: [] });
    h.fetch.route("GET /v1/subagent-transcripts", { status: 200, body: { transcripts: [] } });
    await expect(h.client.subagentTranscripts.list(target.root)).rejects.toMatchObject({ code: "protocol-mismatch" });
  });

  test("forget/re-pair clears refs and old screen cleanup cannot detach the new subject", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    const oldStop = h.client.observeSubagentTranscript(target);
    h.ws.receive(childSnapshot(latestSubscribe(h.ws)));
    await h.client.forget();
    expect(h.client.store.getState().subagentObservations).toEqual({});
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    const connecting = h.client.connect();
    await flush();
    const ws = FakeWebSocket.last; ws.open(); ws.receive(readyMsg(undefined, childCapabilities)); await connecting;
    const newStop = h.client.observeSubagentTranscript(target);
    oldStop();
    expect(ws.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(0);
    newStop();
    expect(ws.sentOf("omp.subagent-transcript.unsubscribe")).toHaveLength(1);
  });

  test("revocation clears child content and refs instead of retaining another principal's view", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    h.client.observeSubagentTranscript(target);
    h.ws.receive(childSnapshot(latestSubscribe(h.ws)));
    h.ws.receive({ t: "connection.error", code: "revoked", detail: "device revoked" });
    expect(h.client.store.getState().connection.kind).toBe("revoked");
    expect(h.client.store.getState().subagentObservations).toEqual({});
  });
  test("a malformed child with a wrong cursor namespace still cannot poison the parent", async () => {
    const h = await connected({ companionCapabilities: childCapabilities });
    h.client.observe(GEN); h.ws.receive(snapshotMsg(1));
    const parent = h.client.store.getState().observations[GEN];
    h.client.observeSubagentTranscript(target);
    const frame = childSnapshot(latestSubscribe(h.ws));
    h.ws.receive({ ...frame, cursor: { ...frame.cursor, scope: "omp.observation" } });
    expect(h.client.store.getState().subagentObservations[key]).toMatchObject({ stale: true, status: { code: PROTOCOL_MISMATCH } });
    expect(h.client.store.getState().observations[GEN]).toBe(parent);
  });

  for (const code of ["stale-host", "scope-mismatch"] as const) {
    test(`${code} clears the captured child subject and active refs`, async () => {
      const h = await connected({ companionCapabilities: childCapabilities });
      h.client.observeSubagentTranscript(target);
      h.ws.receive(childSnapshot(latestSubscribe(h.ws)));
      h.ws.receive({ t: "connection.error", code, detail: "identity no longer matches" });
      expect(h.client.store.getState().subagentObservations).toEqual({});
    });
  }
});
