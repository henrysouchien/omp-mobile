/**
 * This app against a companion newer than itself: what the companion adds must cost the app that one thing, never
 * the list, the conversation or the connection, and what the app cannot read must never look like success.
 */
import { describe, expect, test } from "bun:test";
import { PROTOCOL_MISMATCH } from "../src";
import { append, connected, conversation, cursor, eventMsg, GEN, host, snapshotMsg, terminalSummary } from "./fakes";

describe("lists over HTTP", () => {
  test("unknown fields are ignored and never kept; a host the app cannot place is left out of the list", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/hosts", {
      status: 200,
      body: {
        serverTime: "2027-01-01T00:00:00.000Z",
        hosts: [
          { ...host(), badge: { tone: "gold" }, thinkingLevel: "ludicrous" },
          { ...host({ hostGeneration: "9999-00000001", pid: 9999 }), runState: "hibernating" },
          { ...host({ hostGeneration: "8888-00000002", pid: 8888 }), cwd: 12 },
        ],
      },
    });
    await h.client.refreshHosts();
    const { hosts } = h.client.store.getState();
    expect(hosts.error).toBeUndefined();
    // First: the unknown field and the unknown optional value are gone. Second: an unknown run state reads as unknown.
    // Third: no working directory the app can use, so the row is dropped.
    expect(hosts.items).toEqual([host(), { ...host({ hostGeneration: "9999-00000001", pid: 9999 }), runState: "unknown" }]);
    expect(JSON.stringify(hosts.items)).not.toContain("gold");
  });

  test("a terminal with a status this app does not know is left out; the others stay", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/terminals", {
      status: 200,
      body: { terminals: [terminalSummary, { ...terminalSummary, terminalId: "$9", owner: "hypervisor" }] },
    });
    await h.client.refreshTerminals();
    expect(h.client.store.getState().terminals).toMatchObject({ items: [terminalSummary] });
  });

  test("each thing given up is logged once with its field path, never its content", async () => {
    const h = await connected();
    const logged: { event: string; detail?: Record<string, unknown> }[] = [];
    h.services.log = (event, detail) => void logged.push({ event, detail });
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [{ ...host(), badge: { tone: "gold" } }] } });
    await h.client.refreshHosts();
    await h.client.refreshHosts();
    expect(logged).toEqual([
      {
        event: "wire.tolerated",
        detail: { source: "GET /v1/hosts", issueCount: 1, issues: [{ path: "hosts.0", code: "unrecognized_keys", message: expect.any(String), received: "badge" }] },
      },
    ]);
  });
});

describe("the live socket", () => {
  test("a prompt of a kind this app does not know is shown, and cannot be answered from it", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({
      pendingUi: [{ id: "p1", kind: "slider", title: "Volume", answerable: true, backendExpiresAt: null, min: 0, max: 11 } as never],
    })]));
    expect(h.client.store.getState().observations[GEN]?.pendingUi).toEqual([
      { id: "p1", kind: "input", title: "This prompt needs a newer version of the app. Answer it in the terminal.", answerable: false, backendExpiresAt: null },
    ]);
  });

  test("an event this app cannot read does not move the cursor: the view goes stale and a new snapshot is asked for", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive({ ...eventMsg(6, append("m9", "x")), body: { ns: "omp.hologram", frames: 3 } });
    const obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ stale: true, cursor: cursor(5) });
    expect(obs?.transcript.map((entry) => entry.id)).not.toContain("m9");
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(2);
    h.ws.receive(snapshotMsg(7));
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ stale: false, cursor: cursor(7) });
  });

  test("an unreadable event its sender marked advisory is dropped: nothing goes stale, nothing is re-requested", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive({ ...eventMsg(6, append("m9", "x")), advisory: true, body: { ns: "omp.telemetry", fps: 60 } });
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ stale: false, cursor: cursor(5) });
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);
    // A readable event is applied whether or not it carries the mark.
    h.ws.receive({ ...eventMsg(6, append("m9", "x")), advisory: true });
    expect(h.client.store.getState().observations[GEN]?.transcript.map((entry) => entry.id)).toContain("m9");
  });

  test("a kind of message this app does not know is ignored and the connection stays up", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive({ t: "companion.announcement", text: "update available" });
    expect(h.client.store.getState().connection.kind).toBe("connected");
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ stale: false, cursor: cursor(5) });
    expect(h.ws.readyState).toBe(1);
  });

  test("a receipt this app cannot read settles the request as unknown: not sent again, not reported as done", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    const sending = h.client.omp.prompt(GEN, "sess-1", "ship it");
    const sent = h.ws.sentOf("omp.prompt");
    expect(sent).toHaveLength(1);
    h.ws.receive({ t: "request.result", clientOperationId: sent[0]?.clientOperationId, targetGeneration: GEN, outcome: "queued-for-review", ticket: 7 });
    expect(await sending).toMatchObject({ outcome: "unknown", code: PROTOCOL_MISMATCH, targetGeneration: GEN });
    expect(h.client.store.getState().pendingRequests).toEqual({});
    expect(h.ws.sentOf("omp.prompt")).toHaveLength(1);
  });

  test("a receipt with only an extra field is read as what it says", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    const sending = h.client.omp.prompt(GEN, "sess-1", "ship it");
    const op = h.ws.sentOf("omp.prompt")[0]?.clientOperationId;
    h.ws.receive({ t: "request.result", clientOperationId: op, targetGeneration: GEN, outcome: "accepted", ticket: 7 });
    expect(await sending).toEqual({ t: "request.result", clientOperationId: op as string, targetGeneration: GEN, outcome: "accepted" });
  });
});
