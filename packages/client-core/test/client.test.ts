import { describe, expect, test } from "bun:test";
import {
  type FileListResponse,
  type FileReadResponse,
  KnownCapabilityIds,
  type PendingAnswer,
  type PendingUiEntry,
  type ServerMessage,
} from "@omp-mobile/contracts";
import {
  answerablePendingUi,
  BackoffMs,
  backoffDelay,
  companionSupport,
  CredentialKeys,
  createClient,
  type FetchResponseLike,
  isForegroundAppState,
  isProtocolMismatch,
  operationSupport,
  PROTOCOL_MISMATCH,
  type ReaderLinkTarget,
  resolveReaderLink,
} from "../src";
import {
  append,
  BASE,
  capabilities,
  connected,
  conversation,
  cursor,
  DEVICE,
  eventMsg,
  FakeSecureStore,
  FakeWebSocket,
  flush,
  GEN,
  harness,
  host,
  readyMsg,
  scope,
  snapshotMsg,
  terminalSummary,
  TOKEN,
} from "./fakes";

const revoked401 = { status: 401, body: { error: { code: "revoked", detail: "device revoked" } } };

describe("pairing and credentials", () => {
  test("pair stores credentials in the secure store and sets the environment", async () => {
    const h = harness();
    await h.client.ready;
    expect(h.client.store.getState().connection).toEqual({ kind: "unpaired" });

    await h.client.pair(`${BASE}/`, " ABCD-1234 ", "iPhone");

    expect(h.fetch.calls[0]?.body).toEqual({ code: "ABCD-1234", deviceName: "iPhone" });
    expect(h.fetch.calls[0]?.headers.authorization).toBeUndefined();
    expect(h.store.data.get(CredentialKeys.baseUrl)).toBe(BASE);
    expect(h.store.data.get(CredentialKeys.deviceId)).toBe(DEVICE);
    expect(h.store.data.get(CredentialKeys.token)).toBe(TOKEN);
    const state = h.client.store.getState();
    expect(state.environment).toEqual({ baseUrl: BASE, deviceId: DEVICE });
    expect(state.connection).toEqual({ kind: "disconnected" });
  });

  test("a new client restores stored credentials before rendering pairing", async () => {
    const first = harness();
    await first.client.pair(BASE, "ABCD-1234", "iPhone");
    const second = createClient({ ...first.services, secureStore: first.store });
    expect(second.store.getState().credentialsLoaded).toBe(false);
    await second.ready;
    expect(second.store.getState()).toMatchObject({
      credentialsLoaded: true,
      environment: { baseUrl: BASE, deviceId: DEVICE },
      connection: { kind: "disconnected" },
    });
  });

  test("the last view survives a cold launch without the Mac: lists and conversations come back stale; forget clears it", async () => {
    let saved: string | null = null;
    const viewCache = { load: async () => saved, save: (json: string) => void (saved = json), clear: () => void (saved = null) };
    const h = await connected();
    const first = createClient({ ...h.services, secureStore: h.store, viewCache });
    await first.ready;
    await first.refreshHosts();
    await first.refreshTerminals();
    // Seed a conversation through the first client's own socket.
    const connecting = first.connect();
    await flush();
    const ws = FakeWebSocket.last;
    ws.open();
    ws.receive(readyMsg());
    await connecting;
    first.observe(GEN);
    ws.receive(snapshotMsg(5));
    h.timers.advance(1_000);
    expect(saved).not.toBeNull();

    // Cold launch, companion unreachable: nothing is fetched, the cached view is shown stale.
    const second = createClient({ ...h.services, secureStore: h.store, viewCache });
    await second.ready;
    const state = second.store.getState();
    expect(state.connection).toEqual({ kind: "disconnected" });
    expect(state.hosts.items.map((x) => x.hostGeneration)).toEqual([GEN]);
    expect(state.hosts.loadedAt).not.toBeNull();
    expect(state.terminals.items).toHaveLength(1);
    expect(state.observations[GEN]).toMatchObject({ stale: true, completeness: "settled-snapshot", logicalSessionId: "sess-1" });
    expect(state.observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);

    // A cache from another pairing is ignored; forgetting the Mac clears it.
    const foreign = createClient({ ...h.services, secureStore: new FakeSecureStore(), viewCache });
    await foreign.ready;
    expect(foreign.store.getState().hosts.items).toEqual([]);
    await second.forget();
    expect(saved).toBeNull();
  });

  test("pairing failure surfaces the companion error code and stores nothing", async () => {
    const h = harness();
    h.fetch.route("POST /v1/pair", { status: 401, body: { error: { code: "unauthenticated", detail: "bad code" } } });
    await expect(h.client.pair(BASE, "ABCD-1234", "iPhone")).rejects.toMatchObject({ code: "unauthenticated", status: 401 });
    expect(h.store.data.size).toBe(0);
    expect(h.client.store.getState().environment).toBeNull();
  });

  test("pairing a different environment drops every in-memory trace of the previous one", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    expect(h.client.store.getState().observations[GEN]?.transcript).toHaveLength(2);

    h.fetch.route("POST /v1/pair", { status: 200, body: { deviceId: "dev-2", token: "u".repeat(43), companion: { protocol: 1, hostId: "other" } } });
    await h.client.pair("http://127.0.0.1:50000", "WXYZ-9876", "iPhone");

    const state = h.client.store.getState();
    expect(state.environment).toEqual({ baseUrl: "http://127.0.0.1:50000", deviceId: "dev-2" });
    expect(state.observations).toEqual({});
    expect(state.hosts.items).toEqual([]);
    expect(h.ws.readyState).toBe(3);
  });

  test("forget clears the secure store and all state", async () => {
    const h = await connected();
    h.client.observe(GEN);
    await h.client.forget();
    expect(h.store.data.size).toBe(0);
    expect(h.client.store.getState()).toMatchObject({ connection: { kind: "unpaired" }, environment: null, observations: {} });
    await expect(h.client.connect()).rejects.toMatchObject({ code: "client.unpaired" });
  });

  test("revokeSelf revokes this device on the companion, then forgets it", async () => {
    const h = await connected();
    h.fetch.route("POST /v1/devices/dev-1/revoke", { status: 200, body: { revoked: true } });
    await h.client.revokeSelf();
    expect(h.fetch.count("POST /v1/devices/dev-1/revoke")).toBe(1);
    expect(h.store.data.size).toBe(0);
    expect(h.client.store.getState().connection).toEqual({ kind: "unpaired" });
  });

  test("re-pairing revokes the previous device with its own token before storing the new one", async () => {
    const h = await connected();
    const order: string[] = [];
    h.fetch.route("POST /v1/devices/dev-1/revoke", (req) => {
      order.push(`revoke ${req.headers.authorization} stored=${h.store.data.get(CredentialKeys.deviceId)}`);
      return { status: 200, body: { revoked: true } };
    });
    h.fetch.route("POST /v1/pair", { status: 200, body: { deviceId: "dev-2", token: "u".repeat(43), companion: { protocol: 1, hostId: "mac" } } });

    await h.client.pair(BASE, "WXYZ-9876", "iPhone");

    expect(order).toEqual([`revoke Bearer ${TOKEN} stored=${DEVICE}`]);
    expect(h.fetch.calls.at(-1)?.url).toBe(`${BASE}/v1/devices/dev-1/revoke`);
    expect(h.store.data.get(CredentialKeys.deviceId)).toBe("dev-2");
    expect(h.client.store.getState()).toMatchObject({ environment: { baseUrl: BASE, deviceId: "dev-2" }, connection: { kind: "disconnected" } });
  });

  test("re-pairing still succeeds when the previous companion cannot be reached", async () => {
    const h = await connected();
    h.fetch.route("POST /v1/devices/dev-1/revoke", () => null);
    h.fetch.route("POST /v1/pair", { status: 200, body: { deviceId: "dev-2", token: "u".repeat(43), companion: { protocol: 1, hostId: "mac" } } });

    await h.client.pair(BASE, "WXYZ-9876", "iPhone");

    expect(h.fetch.count("POST /v1/devices/dev-1/revoke")).toBe(1);
    expect(h.store.data.get(CredentialKeys.deviceId)).toBe("dev-2");
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected" });
  });
});

describe("connection", () => {
  test("hello → ready sets connected with the granted authority", async () => {
    const h = harness({ terminalGrant: true });
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    const connecting = h.client.connect();
    await flush();
    expect(h.client.store.getState().connection).toEqual({ kind: "connecting" });
    const ws = FakeWebSocket.last;
    expect(ws.url).toBe("ws://127.0.0.1:47831/v1/ws");
    expect(ws.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    ws.open();
    expect(ws.sent).toEqual([
      {
        t: "connection.hello",
        schemaVersion: 1,
        scope,
        authSessionId: DEVICE,
        deviceCredential: TOKEN,
        want: ["omp.observe", "terminal"],
      },
    ]);
    ws.receive(readyMsg({ ompObserve: true, terminal: false }));
    await connecting;
    expect(h.client.store.getState().connection).toEqual({
      kind: "connected",
      grants: { ompObserve: true, terminal: false },
      operations: capabilities.operations,
    });
  });

  test("a device without the terminal grant does not ask for it", async () => {
    const h = await connected({ terminalGrant: false });
    expect(h.ws.sent[0]).toMatchObject({ want: ["omp.observe"] });
  });

  test("401 on connect → revoked, no socket, no retry storm", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", revoked401);
    await expect(h.client.connect()).rejects.toMatchObject({ code: "revoked" });
    expect(h.client.store.getState().connection).toEqual({ kind: "revoked" });
    expect(FakeWebSocket.instances).toHaveLength(0);
    h.timers.advance(10 * 60_000);
    await flush();
    expect(h.timers.pending.size).toBe(0);
    h.client.setForeground(true);
    await flush();
    expect(h.fetch.count("GET /v1/me")).toBe(1);
  });

  test("revocation mid-session: socket drop → probe 401 → revoked and nothing further", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/me", revoked401);
    h.ws.drop();
    expect(h.client.store.getState().connection).toEqual({ kind: "reconnecting", attempt: 1 });
    h.timers.advance(BackoffMs.foregroundMax);
    await flush();
    expect(h.client.store.getState().connection).toEqual({ kind: "revoked" });
    h.timers.advance(10 * 60_000);
    await flush();
    expect(h.fetch.count("GET /v1/me")).toBe(2);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("ready arms the default heartbeat deadline even when the first ping never arrives", async () => {
    const h = await connected();
    h.timers.advance(31_999);
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
    h.timers.advance(1);
    expect(h.ws.readyState).toBe(3);
    expect(h.client.store.getState().connection).toEqual({ kind: "reconnecting", attempt: 1 });
    h.timers.advance(500);
    await flush();
    expect(FakeWebSocket.last).not.toBe(h.ws);
  });

  test("the watchdog honors advertised ping intervals, replies with pong, and resets on any valid frame", async () => {
    const h = await connected();
    h.ws.receive({ t: "connection.ping", id: "beat-1", intervalMs: 5_000 });
    expect(h.ws.sentOf("connection.pong")).toEqual([{ t: "connection.pong", id: "beat-1" }]);
    h.timers.advance(11_999);
    h.ws.receive({ t: "request.result", clientOperationId: "unrelated", outcome: "accepted", targetGeneration: null });
    h.timers.advance(11_999);
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
    h.ws.receive({ t: "connection.ping", id: "beat-2", intervalMs: 30_000 });
    h.timers.advance(61_999);
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
    h.timers.advance(1);
    expect(h.client.store.getState().connection).toEqual({ kind: "reconnecting", attempt: 1 });
  });

  test("connection.error revoked frame stops the owner", async () => {
    const h = await connected();
    h.ws.receive({ t: "connection.error", code: "revoked", detail: "device revoked" });
    expect(h.client.store.getState().connection).toEqual({ kind: "revoked" });
    expect(h.timers.pending.size).toBe(0);
    h.client.setForeground(false);
    h.timers.advance(5 * 60_000);
    h.client.setForeground(true);
    await flush();
    expect(h.client.store.getState().connection).toEqual({ kind: "revoked" });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.fetch.count("GET /v1/me")).toBe(1);
    expect(h.timers.pending.size).toBe(0);
  });

  test("a handshake reply missing a required field is a protocol mismatch: stopped, not an endless reconnect", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    const connecting = h.client.connect();
    await flush();
    const ws = FakeWebSocket.last;
    ws.open();
    const { grants: _grants, ...withoutGrants } = readyMsg() as Extract<ServerMessage, { t: "connection.ready" }>;
    ws.receive(withoutGrants);
    await expect(connecting).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected", reason: PROTOCOL_MISMATCH });
    expect(h.timers.pending.size).toBe(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("a companion refusing this client's schema version is reported as a protocol mismatch", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    const connecting = h.client.connect();
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive({ t: "connection.error", code: "unsupported-schema", detail: "schemaVersion 1 unsupported" });
    await expect(connecting).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected", reason: PROTOCOL_MISMATCH });
    h.client.setForeground(false);
    h.timers.advance(5 * 60_000);
    h.client.setForeground(true);
    await flush();
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected", reason: PROTOCOL_MISMATCH });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.fetch.count("GET /v1/me")).toBe(1);
    expect(h.timers.pending.size).toBe(0);
  });

  test("an unreadable /v1/me body stops reconnecting as a protocol mismatch", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", { status: 200, body: { deviceId: DEVICE } });
    await expect(h.client.connect()).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected", reason: PROTOCOL_MISMATCH });
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(h.timers.pending.size).toBe(0);
  });

  test("any HTTP 401 marks the client revoked", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/hosts", revoked401);
    await h.client.refreshHosts();
    const state = h.client.store.getState();
    expect(state.connection).toEqual({ kind: "revoked" });
    expect(state.hosts.error).toContain("revoked");
    expect(h.ws.readyState).toBe(3);
  });

  test("backoff grows from 0.5 s with jitter and never exceeds its cap (5 s foreground, 30 s background)", () => {
    const fg = BackoffMs.foregroundMax;
    const bg = BackoffMs.backgroundMax;
    expect(backoffDelay(1, () => 0.5, fg)).toBe(500);
    expect(backoffDelay(2, () => 0.5, fg)).toBe(1000);
    expect(backoffDelay(1, () => 0, fg)).toBe(375);
    expect(backoffDelay(1, () => 0.999999, fg)).toBeLessThanOrEqual(625);
    expect(backoffDelay(20, () => 0.999999, fg)).toBe(5_000);
    expect(backoffDelay(20, () => 0, fg)).toBe(3_750);
    expect(backoffDelay(20, () => 0.999999, bg)).toBe(30_000);
    expect(backoffDelay(20, () => 0, bg)).toBe(22_500);
  });

  test("foreground retries wait at most 5 s; background lets them grow; foregrounding retries now", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", () => null);
    await expect(h.client.connect()).rejects.toMatchObject({ code: "client.network" });
    const foreground: number[] = [];
    for (let i = 0; i < 8; i++) {
      foreground.push(...h.timers.delays);
      h.timers.advance(h.timers.delays[0] ?? 0);
      await flush();
    }
    expect(foreground).toEqual([500, 1000, 2000, 4000, 5000, 5000, 5000, 5000]);

    h.client.setForeground(false);
    h.timers.advance(h.timers.delays[0] ?? 0);
    await flush();
    expect(h.timers.delays).toEqual([30_000]);

    const probes = h.fetch.count("GET /v1/me");
    h.client.setForeground(true);
    await flush();
    expect(h.fetch.count("GET /v1/me")).toBe(probes + 1);
    expect(h.timers.delays).toEqual([500]);
  });

  test("minutes of suspended timers cannot leave a seemingly ready socket trusted on foreground", async () => {
    const h = await connected();
    h.client.setForeground(false);
    // Suspension advances wall time without running JS timers or delivering a socket close.
    h.timers.now += 5 * 60_000;
    h.client.setForeground(true);
    expect(h.ws.readyState).toBe(3);
    await flush();
    const resumed = FakeWebSocket.last;
    expect(resumed).not.toBe(h.ws);
    expect(h.fetch.count("GET /v1/me")).toBe(2);
    resumed.open();
    resumed.receive(readyMsg());
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
  });

  test("foreground aborts a stalled HTTP preflight and ignores its late fatal response", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    let finish!: (response: FetchResponseLike) => void;
    const stalled = new Promise<FetchResponseLike>((resolve) => { finish = resolve; });
    const fetch = h.services.fetch;
    let probes = 0;
    let signal: AbortSignal | undefined;
    h.services.fetch = (input, init) => {
      if (input.endsWith("/v1/me") && ++probes === 1) {
        signal = init?.signal;
        return stalled;
      }
      return fetch(input, init);
    };
    const connecting = h.client.connect();
    await flush();
    expect(h.timers.delays).toEqual([15_000]);
    h.client.setForeground(false);
    h.client.setForeground(true);
    await flush();
    expect(signal?.aborted).toBe(true);
    expect(h.timers.delays).toEqual([10_000]);
    const resumed = FakeWebSocket.last;
    resumed.open();
    resumed.receive(readyMsg());
    await connecting;
    finish({ status: 401, ok: false, text: async () => JSON.stringify(revoked401.body) });
    await flush();
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
    expect(h.timers.delays).toEqual([32_000]);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test("an HTTP success while reconnecting connects the socket without waiting out the backoff", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/me", () => null);
    h.ws.drop();
    for (let i = 0; i < 5; i++) {
      h.timers.advance(h.timers.delays[0] ?? 0);
      await flush();
    }
    expect(h.client.store.getState().connection).toMatchObject({ kind: "reconnecting" });
    expect(FakeWebSocket.instances).toHaveLength(1);

    h.fetch.route("GET /v1/me", { status: 200, body: { deviceId: DEVICE, label: "iPhone", grants: { ompObserve: true, terminal: true }, protocol: 1 } });
    await h.client.refreshHosts();
    await flush();
    expect(h.timers.delays).toEqual([10_000]);
    const ws2 = FakeWebSocket.last;
    expect(ws2).not.toBe(h.ws);
    ws2.open();
    ws2.receive(readyMsg());
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });

    await h.client.refreshHosts();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test("network failures retry with growing delays", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", () => null);
    await expect(h.client.connect()).rejects.toMatchObject({ code: "client.network" });
    expect(h.timers.delays).toEqual([500]);
    h.timers.advance(500);
    await flush();
    expect(h.timers.delays).toEqual([1000]);
    expect(h.client.store.getState().connection).toEqual({ kind: "reconnecting", attempt: 2 });
    h.client.disconnect();
    expect(h.timers.pending.size).toBe(0);
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected" });
  });
});

describe("observation", () => {
  test("subscribe → snapshot → appends reduce by id, in order, without duplicates", async () => {
    const h = await connected();
    h.client.observe(GEN);
    const subscribe = h.ws.sentOf("omp.subscribe")[0];
    expect(subscribe).toMatchObject({ scope, hostGeneration: GEN });
    expect(subscribe?.clientOperationId).toStartWith(`${DEVICE}-`);

    // Deltas before the snapshot are not applied (the snapshot already covers them).
    h.ws.receive(eventMsg(3, append("early", "x")));
    h.ws.receive(snapshotMsg(5));
    let obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ completeness: "settled-snapshot", stale: false, logicalSessionId: "sess-1", runState: "running" });
    expect(obs?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);

    h.ws.receive(eventMsg(6, append("m2", "hi there", true)));
    h.ws.receive(eventMsg(7, append("m3", "tool(ls)")));
    h.ws.receive(eventMsg(8, append("m2", "hi there, done", false)));
    h.ws.receive(eventMsg(7, append("m3", "replayed duplicate")));
    h.ws.receive(eventMsg(5, append("m9", "already in snapshot")));
    h.ws.receive(
      eventMsg(9, { ns: "omp.observation", kind: "run-state", logicalSessionId: "sess-1", hostGeneration: GEN, runState: "idle" }),
    );

    obs = h.client.store.getState().observations[GEN];
    expect(obs?.transcript).toEqual([
      { id: "m1", kind: "user", text: "hello", partial: false },
      { id: "m2", kind: "assistant", markdown: "hi there, done", partial: false },
      { id: "m3", kind: "assistant", markdown: "tool(ls)", partial: false },
    ]);
    expect(obs?.runState).toBe("idle");
    expect(obs?.completeness).toBe("live-partial");
    expect(obs?.cursor).toEqual(cursor(9));
  });

  test("events from another host generation never touch the projection", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive(eventMsg(6, { ...append("x", "intruder"), hostGeneration: "9999-00000000" }));
    expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
  });

  test("session-switched clears the transcript and resnapshots automatically", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive(
      eventMsg(6, {
        ns: "omp.observation",
        kind: "session-switched",
        logicalSessionId: "sess-2",
        previousLogicalSessionId: "sess-1",
        hostGeneration: GEN,
      }),
    );
    let obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ transcript: [], completeness: "incomplete", logicalSessionId: "sess-2" });
    expect(h.ws.sentOf("omp.unsubscribe")).toHaveLength(1);
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(2);

    // Stragglers from the old subscription are ignored until the new snapshot.
    h.ws.receive(eventMsg(7, append("old", "from sess-1")));
    h.ws.receive(
      snapshotMsg(7, [conversation({ logicalSessionId: "sess-2", transcript: [{ id: "n1", kind: "user", text: "new", partial: false }] })]),
    );
    obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ completeness: "settled-snapshot", logicalSessionId: "sess-2", stale: false });
    expect(obs?.transcript.map((e) => e.id)).toEqual(["n1"]);
  });

  test("resync-required (gap) marks stale and re-subscribes; the next snapshot clears stale", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive({ t: "app.resync-required", scope, cursor: cursor(5), reason: "gap" });
    expect(h.client.store.getState().observations[GEN]?.stale).toBe(true);
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(2);
    expect(h.ws.sentOf("omp.unsubscribe")).toHaveLength(0);
    h.ws.receive(snapshotMsg(12));
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ stale: false, cursor: cursor(12) });
  });

  test("resync-required (generation-changed) ends the subscription and refreshes hosts", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.receive({ t: "app.resync-required", scope, cursor: cursor(5), reason: "generation-changed" });
    await flush();
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ stale: true, error: "generation-changed", completeness: "unknown" });
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);
    expect(h.fetch.count("GET /v1/hosts")).toBe(1);
  });

  test("a rejected subscribe is reported on the observation", async () => {
    const h = await connected();
    h.client.observe(GEN);
    const op = h.ws.sentOf("omp.subscribe")[0]?.clientOperationId ?? "";
    h.ws.receive({ t: "request.result", clientOperationId: op, targetGeneration: GEN, outcome: "rejected", code: "not-found" });
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ error: "not-found", completeness: "unknown" });
  });

  test("a snapshot from a newer companion is read without what this app does not know; one it cannot use at all is a mismatch", async () => {
    const h = await connected();
    h.client.observe(GEN);
    // A field this app has never heard of, and a kind of entry it cannot show.
    h.ws.receive(snapshotMsg(5, [conversation({
      transcript: [
        { id: "m1", kind: "user", text: "hi", partial: false, color: "red" } as never,
        { id: "m2", kind: "hologram", frames: 3 } as never,
      ],
    })]));
    let obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ error: null, stale: false });
    expect(obs?.transcript).toEqual([
      { id: "m1", kind: "user", text: "hi", partial: false },
      { id: "m2", kind: "notice", level: "warning", text: "This item needs a newer version of the app (hologram).", source: "companion", partial: false },
    ]);

    // No conversation the app can use: that snapshot is not treated as fresh, and the last view stays.
    h.ws.receive(snapshotMsg(6, [conversation({ logicalSessionId: 7 as never })]));
    obs = h.client.store.getState().observations[GEN];
    expect(isProtocolMismatch(obs?.error)).toBe(true);
    expect(obs?.stale).toBe(true);
    expect(obs?.transcript.map((entry) => entry.id)).toEqual(["m1", "m2"]);

    h.ws.receive(snapshotMsg(7));
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ error: null, stale: false });
  });

  test("reconnect marks observations stale, re-subscribes, then clears stale after the snapshot", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    h.ws.drop();
    let obs = h.client.store.getState().observations[GEN];
    expect(obs?.stale).toBe(true);
    expect(obs?.transcript).toHaveLength(2); // last view kept for display, flagged stale

    h.timers.advance(BackoffMs.initial * 2);
    await flush();
    const ws2 = FakeWebSocket.last;
    expect(ws2).not.toBe(h.ws);
    ws2.open();
    ws2.receive(readyMsg());
    expect(h.client.store.getState().connection.kind).toBe("connected");
    expect(ws2.sentOf("omp.subscribe")).toHaveLength(1);
    expect(h.client.store.getState().observations[GEN]?.stale).toBe(true);
    ws2.receive(snapshotMsg(9, [conversation({ transcript: [{ id: "m1", kind: "user", text: "hello", partial: false }] })]));
    obs = h.client.store.getState().observations[GEN];
    expect(obs?.stale).toBe(false);
    expect(obs?.transcript.map((e) => e.id)).toEqual(["m1"]);
  });

  test("observe is ref-counted per host generation", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    const stopA = h.client.observe(GEN);
    const stopB = h.client.observe(GEN);
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);
    expect(h.client.store.getState().observations[GEN]?.host?.hostGeneration).toBe(GEN);
    stopA();
    stopA();
    expect(h.ws.sentOf("omp.unsubscribe")).toHaveLength(0);
    expect(h.client.store.getState().observations[GEN]).toBeDefined();
    stopB();
    expect(h.ws.sentOf("omp.unsubscribe")).toHaveLength(1);
  });

  test("observation retained after last observer stops, marked stale, replaced by next snapshot", async () => {
    const h = await connected();
    const stop = h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    stop();
    let obs = h.client.store.getState().observations[GEN];
    expect(obs?.stale).toBe(true);
    expect(obs?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);

    // Offline reopen: the last view is still there (stale) and no events apply before the snapshot.
    h.ws.drop();
    h.client.observe(GEN);
    obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ stale: true, error: null });
    expect(obs?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);

    h.timers.advance(BackoffMs.initial * 2);
    await flush();
    const ws2 = FakeWebSocket.last;
    ws2.open();
    ws2.receive(readyMsg());
    ws2.receive(eventMsg(6, append("early", "before the snapshot")));
    expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
    ws2.receive(snapshotMsg(9, [conversation({ transcript: [{ id: "n1", kind: "user", text: "new", partial: false }] })]));
    obs = h.client.store.getState().observations[GEN];
    expect(obs?.stale).toBe(false);
    expect(obs?.transcript.map((e) => e.id)).toEqual(["n1"]);
  });

  test("a retained view of a host that left the list is dropped; an observed one is kept", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    const stopA = h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    stopA();
    const other = "7777-00000000";
    const stopB = h.client.observe(other);
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [] } });
    await h.client.refreshHosts();
    expect(h.client.store.getState().observations[GEN]).toBeUndefined();
    expect(h.client.store.getState().observations[other]).toBeDefined();
    stopB();
  });

  test("observing before the socket is ready subscribes once connected", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.client.observe(GEN);
    const connecting = h.client.connect();
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    await connecting;
    expect(FakeWebSocket.last.sentOf("omp.subscribe")).toHaveLength(1);
  });

  describe("away from the foreground", () => {
    const idle = eventMsg(9, { ns: "omp.observation", kind: "run-state", logicalSessionId: "sess-1", hostGeneration: GEN, runState: "idle" });
    const burst = [eventMsg(6, append("m2", "hi there", true)), eventMsg(7, append("m3", "tool(ls)")), eventMsg(8, append("m2", "hi there, done")), idle];

    test("a burst held during a short absence lands as one state change with the final values", async () => {
      const h = await connected();
      h.client.observe(GEN);
      h.ws.receive(snapshotMsg(5));
      const before = h.client.store.getState().observations[GEN];
      h.client.setForeground(false);
      const emitted: unknown[] = [];
      h.client.store.subscribe((s) => emitted.push(s.observations[GEN]));
      for (const msg of burst) h.ws.receive(msg);
      expect(emitted).toHaveLength(0);
      expect(h.client.store.getState().observations[GEN]).toBe(before);

      h.timers.advance(1_000);
      h.client.setForeground(true);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        runState: "idle",
        stale: false,
        cursor: cursor(9),
        transcript: [
          { id: "m1", kind: "user", text: "hello", partial: false },
          { id: "m2", kind: "assistant", markdown: "hi there, done", partial: false },
          { id: "m3", kind: "assistant", markdown: "tool(ls)", partial: false },
        ],
      });
      expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);

      // Back in the foreground, deltas apply live again.
      h.ws.receive(eventMsg(10, append("m4", "next")));
      expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2", "m3", "m4"]);
    });

    test("after a real absence the missed stream is never replayed: the fresh snapshot replaces the view", async () => {
      const h = await connected();
      h.client.observe(GEN);
      h.ws.receive(snapshotMsg(5));
      h.client.setForeground(false);
      const emitted: { stale: boolean; ids: string[]; runState: string | null }[] = [];
      let previous = h.client.store.getState().observations[GEN];
      h.client.store.subscribe((s) => {
        const o = s.observations[GEN];
        if (o && o !== previous) {
          previous = o;
          emitted.push({ stale: o.stale, ids: o.transcript.map((e) => e.id), runState: o.runState });
        }
      });
      // Suspended: the socket's backlog is delivered around the return, part before and part after `active`.
      h.ws.receive(burst[0]!);
      h.ws.receive(burst[1]!);
      h.timers.advance(10_000);
      h.client.setForeground(true);
      expect(h.ws.readyState).toBe(3);
      h.ws.receive(burst[2]!);
      h.ws.receive(burst[3]!);
      await flush();
      const resumed = FakeWebSocket.last;
      expect(resumed).not.toBe(h.ws);
      resumed.open();
      resumed.receive(readyMsg());
      expect(resumed.sentOf("omp.subscribe")).toHaveLength(1);
      resumed.receive(
        snapshotMsg(12, [
          conversation({
            runState: "idle",
            transcript: [
              { id: "m1", kind: "user", text: "hello", partial: false },
              { id: "m2", kind: "assistant", markdown: "all done", partial: false },
            ],
          }),
        ]),
      );
      // The last view is kept (flagged stale) until the snapshot; no intermediate delta is ever committed.
      expect(emitted).toEqual([
        { stale: true, ids: ["m1", "m2"], runState: "running" },
        { stale: false, ids: ["m1", "m2"], runState: "idle" },
      ]);
      expect(h.client.store.getState().observations[GEN]).toMatchObject({ cursor: cursor(12), stale: false });
    });

    test("inactive is not away: deltas keep applying live", async () => {
      expect(["active", "inactive", "background"].map(isForegroundAppState)).toEqual([true, true, false]);
      const h = await connected();
      h.client.observe(GEN);
      h.ws.receive(snapshotMsg(5));
      // Control Center / a banner / the share sheet: AppState `inactive`.
      h.client.setForeground(isForegroundAppState("inactive"));
      h.ws.receive(burst[0]!);
      h.ws.receive(burst[1]!);
      expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2", "m3"]);
      h.client.setForeground(isForegroundAppState("active"));
      expect(h.ws.readyState).toBe(1);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(h.fetch.count("GET /v1/me")).toBe(1);
    });

    test("deltas held past the threshold resnapshot without waiting for the return", async () => {
      const h = await connected();
      h.client.observe(GEN);
      h.ws.receive(snapshotMsg(5));
      h.client.setForeground(false);
      h.ws.receive(burst[0]!);
      expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
      expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);

      // `active` is never delivered; the socket keeps delivering.
      h.timers.advance(2_500);
      h.ws.receive(burst[1]!);
      expect(h.ws.sentOf("omp.subscribe")).toHaveLength(2);
      expect(h.client.store.getState().observations[GEN]?.stale).toBe(true);
      h.ws.receive(burst[2]!);
      h.ws.receive(snapshotMsg(12, [conversation({ runState: "idle", transcript: [{ id: "m1", kind: "user", text: "hello", partial: false }, { id: "m2", kind: "assistant", markdown: "all done", partial: false }] })]));
      expect(h.client.store.getState().observations[GEN]).toMatchObject({ cursor: cursor(12), stale: false, runState: "idle" });

      // A new hold window does not erase the actual background duration: return must still replace the socket.
      h.ws.receive(eventMsg(13, append("m4", "next")));
      expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
      h.client.setForeground(true);
      expect(h.ws.readyState).toBe(3);
      expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
      expect(h.client.store.getState().observations[GEN]?.stale).toBe(true);
      await flush();
      const resumed = FakeWebSocket.last;
      resumed.open();
      resumed.receive(readyMsg());
      expect(resumed.sentOf("omp.subscribe")).toHaveLength(1);
      resumed.receive(snapshotMsg(13, [conversation({ runState: "idle", transcript: [{ id: "m1", kind: "user", text: "hello", partial: false }, { id: "m2", kind: "assistant", markdown: "all done", partial: false }, { id: "m4", kind: "assistant", markdown: "next", partial: false }] })]));
      expect(h.client.store.getState().observations[GEN]).toMatchObject({ cursor: cursor(13), stale: false });
    });
  });
});

describe("requests", () => {
  test("prompt correlates its request.result by clientOperationId", async () => {
    const h = await connected();
    const pending = h.client.omp.prompt(GEN, "sess-1", "run the tests");
    const frame = h.ws.sentOf("omp.prompt")[0];
    expect(frame).toMatchObject({ scope, hostGeneration: GEN, logicalSessionId: "sess-1", text: "run the tests", mode: "auto" });
    const id = frame?.clientOperationId ?? "";
    expect(h.client.store.getState().pendingRequests[id]).toMatchObject({ kind: "prompt", targetGeneration: GEN });

    h.ws.receive({ t: "request.result", clientOperationId: "someone-else", targetGeneration: GEN, outcome: "accepted" });
    h.ws.receive({ t: "request.result", clientOperationId: id, targetGeneration: GEN, outcome: "accepted" });
    expect(await pending).toMatchObject({ clientOperationId: id, outcome: "accepted" });
    expect(h.client.store.getState().pendingRequests).toEqual({});
  });

  test("a socket drop mid-request yields 'unknown' and is never resent", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    const pending = h.client.omp.abort(GEN);
    expect(h.ws.sentOf("omp.abort")[0]).toMatchObject({ logicalSessionId: "sess-1" });
    h.ws.drop();
    expect(await pending).toMatchObject({ outcome: "unknown", targetGeneration: GEN });
    expect(h.client.store.getState().pendingRequests).toEqual({});
    h.timers.advance(BackoffMs.initial * 2);
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    expect(FakeWebSocket.last.sentOf("omp.abort")).toHaveLength(0);
  });

  test("background recovery settles an outstanding mutation as unknown and never replays it", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    const pending = h.client.omp.abort(GEN);
    h.client.setForeground(false);
    h.timers.advance(2_000);
    h.client.setForeground(true);
    expect(await pending).toMatchObject({ outcome: "unknown", targetGeneration: GEN });
    expect(h.client.store.getState().pendingRequests).toEqual({});
    await flush();
    const resumed = FakeWebSocket.last;
    expect(resumed).not.toBe(h.ws);
    resumed.open();
    resumed.receive(readyMsg());
    expect(resumed.sentOf("omp.abort")).toHaveLength(0);
  });

  const ask: PendingUiEntry = {
    id: "ask:call-1",
    kind: "select",
    title: "Which database?",
    options: ["Postgres", "SQLite"],
    questions: [{ id: "q1", question: "Which database?", options: ["Postgres", "SQLite"], allowCustom: true }],
    answerable: true,
    backendExpiresAt: null,
  };

  test("an answer never removes the entry itself; a drop yields 'unknown', is never resent, and the stale entry is not answerable", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({ pendingUi: [ask] })]));
    expect(answerablePendingUi(h.client.store.getState().observations[GEN]!)).toEqual([ask]);

    const answer: PendingAnswer = { kind: "select", answers: [{ questionId: "q1", selected: ["Postgres"] }] };
    const pending = h.client.omp.answer(GEN, ask.id, answer);
    const frame = h.ws.sentOf("omp.answer")[0];
    expect(frame).toMatchObject({ scope, hostGeneration: GEN, logicalSessionId: "sess-1", interactionId: ask.id, answer });
    expect(h.client.store.getState().pendingRequests[frame?.clientOperationId ?? ""]).toMatchObject({ kind: "answer" });
    expect(h.client.store.getState().observations[GEN]?.pendingUi).toEqual([ask]);

    h.ws.drop();
    expect(await pending).toMatchObject({ outcome: "unknown", targetGeneration: GEN });
    expect(h.client.store.getState().pendingRequests).toEqual({});
    const stale = h.client.store.getState().observations[GEN]!;
    expect(stale.pendingUi).toEqual([ask]);
    expect(answerablePendingUi(stale)).toEqual([{ ...ask, answerable: false }]);
    expect(answerablePendingUi(stale)).toBe(answerablePendingUi(stale));

    h.timers.advance(BackoffMs.initial * 2);
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    expect(FakeWebSocket.last.sentOf("omp.answer")).toHaveLength(0);
  });

  test("a command mid-flight at a socket drop yields 'unknown' and is never resent", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    const pending = h.client.omp.command(GEN, { op: "thinking", level: "high" });
    const frame = h.ws.sentOf("omp.command")[0];
    expect(frame).toMatchObject({ scope, hostGeneration: GEN, logicalSessionId: "sess-1", command: { op: "thinking", level: "high" } });
    expect(h.client.store.getState().pendingRequests[frame?.clientOperationId ?? ""]).toMatchObject({ kind: "command" });
    h.ws.drop();
    expect(await pending).toMatchObject({ outcome: "unknown", targetGeneration: GEN });
    expect(h.client.store.getState().pendingRequests).toEqual({});
    h.timers.advance(BackoffMs.initial * 2);
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    expect(FakeWebSocket.last.sentOf("omp.command")).toHaveLength(0);
  });

  test("requests while disconnected are rejected locally, not queued", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    expect(await h.client.omp.prompt(GEN, "sess-1", "hi")).toMatchObject({ outcome: "rejected", code: "client.not-connected" });
  });

  test("capability support is reported with reasons", () => {
    expect(operationSupport(host(), "omp.observe.conversation")).toEqual({ support: "supported" });
    expect(operationSupport(host(), "omp.prompt")).toEqual({ support: "unsupported", reason: "D1 is read-only" });
    expect(operationSupport(host(), "omp.abort").support).toBe("unsupported");
    expect(operationSupport(null, "omp.prompt").reason).toBe("no live OMP host");
  });
});

describe("refresh single-flight", () => {
  test("overlapping refreshHosts calls share one request; the next one after it settles starts another", async () => {
    const h = await connected();
    const before = h.fetch.count("GET /v1/hosts");
    await Promise.all(Array.from({ length: 5 }, () => h.client.refreshHosts()));
    expect(h.fetch.count("GET /v1/hosts") - before).toBe(1);
    await h.client.refreshHosts();
    expect(h.fetch.count("GET /v1/hosts") - before).toBe(2);
  });

  test("a failed request is not retried by its sharers, and does not block the next call", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/hosts", () => null);
    const before = h.fetch.count("GET /v1/hosts");
    await Promise.all([h.client.refreshHosts(), h.client.refreshHosts()]);
    expect(h.fetch.count("GET /v1/hosts") - before).toBe(1);
    expect(h.client.store.getState().hosts.error).toBeDefined();
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [host()] } });
    await h.client.refreshHosts();
    expect(h.client.store.getState().hosts.error).toBeUndefined();
  });

  test("overlapping refreshTerminals calls share one request", async () => {
    const h = await connected();
    const before = h.fetch.count("GET /v1/terminals");
    await Promise.all(Array.from({ length: 5 }, () => h.client.refreshTerminals()));
    expect(h.fetch.count("GET /v1/terminals") - before).toBe(1);
  });
});

describe("hostModels", () => {
  test("fetches the host's catalog on demand without keeping it in client state", async () => {
    const h = await connected();
    const models = [{ id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", provider: "anthropic" }, { id: "bare" }];
    h.fetch.route(`GET /v1/hosts/${GEN}/models`, { status: 200, body: { models } });
    await expect(h.client.hostModels(GEN)).resolves.toEqual(models);
    expect(h.fetch.calls.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(h.client.store.getState())).not.toContain("claude-sonnet");
  });

  test("a host that is gone is a not-found; a model keeps its place in the catalog without the field the app cannot read", async () => {
    const h = await connected();
    await expect(h.client.hostModels(GEN)).rejects.toMatchObject({ code: "not-found" });
    h.fetch.route(`GET /v1/hosts/${GEN}/models`, { status: 200, body: { models: [{ id: "m", contextWindow: 1 }] } });
    expect(await h.client.hostModels(GEN)).toEqual([{ id: "m" }]);
  });
});

describe("files", () => {
  const fileBody: FileReadResponse = {
    path: "docs/My Plan #2.md",
    absolutePath: "/Users/me/proj/docs/My Plan #2.md",
    root: "/Users/me/proj",
    size: 12,
    modifiedAt: "2026-10-01T12:00:00.000Z",
    revision: "a1b2c3d4e5f6",
    content: { kind: "text", text: "# Plan\n\nhi\n", truncated: false },
  };

  test("read sends an authenticated GET to the encoded route and returns the parsed body", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files", { status: 200, body: fileBody });
    const file = await h.client.files.read("/Users/me/proj", "docs/My Plan #2.md?&x");
    expect(file).toEqual(fileBody);
    const call = h.fetch.calls.at(-1)!;
    expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const params = new URL(call.url).searchParams;
    expect([...params.keys()]).toEqual(["root", "path"]);
    expect(params.get("root")).toBe("/Users/me/proj");
    expect(params.get("path")).toBe("docs/My Plan #2.md?&x");
    // File content is screen-local: it never enters client state.
    expect(JSON.stringify(h.client.store.getState())).not.toContain("# Plan");
  });

  test("read passes the session file through for local:// paths", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files", { status: 200, body: { ...fileBody, path: "local://p-plan.md", root: null } });
    await h.client.files.read("/Users/me/proj", "local://p-plan.md", "/Users/me/.omp/s/1.jsonl");
    const params = new URL(h.fetch.calls.at(-1)!.url).searchParams;
    expect(params.get("path")).toBe("local://p-plan.md");
    expect(params.get("session")).toBe("/Users/me/.omp/s/1.jsonl");
  });

  test("a companion error code and its reason are surfaced as is", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files", {
      status: 403,
      body: { error: { code: "forbidden", detail: "outside the home directory and the workspace roots", reason: "outside-roots" } },
    });
    await expect(h.client.files.read("/Users/me/proj", "/etc/hosts")).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
      reason: "outside-roots",
    });
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
  });

  test("a 401 marks the connection revoked", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files", revoked401);
    await expect(h.client.files.read("/Users/me/proj", "a.md")).rejects.toMatchObject({ code: "revoked" });
    expect(h.client.store.getState().connection).toEqual({ kind: "revoked" });
    expect(h.ws.readyState).toBe(3);
  });

  test("an invalid body is a protocol mismatch", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files", { status: 200, body: { ...fileBody, absolutePath: "docs/a.md" } });
    await expect(h.client.files.read("/Users/me/proj", "a.md")).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
  });

  test("companion support follows the last connection.ready: unverified while not connected", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    expect(companionSupport(h.client.store.getState().connection, "files.read")).toEqual({
      support: "unverified",
      reason: "not connected to the companion",
    });
    const connecting = h.client.connect();
    await flush();
    FakeWebSocket.last.open();
    // An older companion: no files.read in its manifest.
    FakeWebSocket.last.receive(readyMsg());
    await connecting;
    expect(companionSupport(h.client.store.getState().connection, "files.read")).toEqual({
      support: "unsupported",
      reason: "files.read is not advertised by the companion",
    });
    expect(companionSupport(h.client.store.getState().connection, "omp.prompt")).toEqual({
      support: "unsupported",
      reason: "D1 is read-only",
    });

    FakeWebSocket.last.drop();
    expect(companionSupport(h.client.store.getState().connection, "files.read").support).toBe("unverified");
    h.timers.advance(BackoffMs.foregroundMax);
    await flush();
    FakeWebSocket.last.open();
    const upgraded = {
      ...capabilities,
      operations: [...capabilities.operations, { id: "files.read", support: "supported" as const }],
    };
    FakeWebSocket.last.receive({ ...readyMsg(), capabilities: upgraded } as ServerMessage);
    await flush();
    expect(companionSupport(h.client.store.getState().connection, "files.read")).toEqual({ support: "supported" });
  });

  const listBody: FileListResponse = {
    root: "/Users/me/proj",
    query: "plan #2",
    entries: [
      { path: "docs/My Plan #2.md", kind: "file", score: 42 },
      { path: "docs/plans", kind: "dir" },
    ],
    truncated: false,
  };

  test("list sends an authenticated GET to the encoded route and returns the parsed entries", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files/list", { status: 200, body: listBody });
    const list = await h.client.files.list("/Users/me/proj", "plan #2");
    expect(list).toEqual(listBody);
    const call = h.fetch.calls.at(-1)!;
    expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const params = new URL(call.url).searchParams;
    expect(params.get("root")).toBe("/Users/me/proj");
    expect(params.get("query")).toBe("plan #2");
    // Workspace listings are popover-local: they never enter client state.
    expect(JSON.stringify(h.client.store.getState())).not.toContain("My Plan #2.md");
  });

  test("list leaves out an entry the app cannot read and surfaces companion errors", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/files/list", {
      status: 200,
      body: { ...listBody, entries: [{ path: "a.md", kind: "symlink" }, { path: "b.md", kind: "file" }] },
    });
    expect((await h.client.files.list("/Users/me/proj", "a")).entries).toEqual([{ path: "b.md", kind: "file" }]);
    h.fetch.route("GET /v1/files/list", {
      status: 403,
      body: { error: { code: "forbidden", detail: "not a workspace root", reason: "outside-roots" } },
    });
    await expect(h.client.files.list("/etc", "a")).rejects.toMatchObject({ code: "forbidden", status: 403 });
    expect(h.client.store.getState().connection).toMatchObject({ kind: "connected" });
  });

  test("files.list is unverified while not connected and unsupported when the companion does not advertise it", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    expect(companionSupport(h.client.store.getState().connection, KnownCapabilityIds.filesList).support).toBe(
      "unverified",
    );
    const connecting = h.client.connect();
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    await connecting;
    expect(companionSupport(h.client.store.getState().connection, KnownCapabilityIds.filesList)).toEqual({
      support: "unsupported",
      reason: "files.list is not advertised by the companion",
    });
  });
});

describe("resolveReaderLink", () => {
  const cases: [base: string, href: string, expected: ReaderLinkTarget | null][] = [
    // Relative hrefs resolve against the linking document's directory, not the root.
    ["docs/GUIDE.md", "../notes/digests/t3.md", { path: "notes/digests/t3.md" }],
    ["docs/GUIDE.md", "./PLAN.md", { path: "docs/PLAN.md" }],
    ["docs/GUIDE.md", "PLAN.md", { path: "docs/PLAN.md" }],
    ["README.md", "../other/x.ts", { path: "../other/x.ts" }],
    ["/Users/me/proj/docs/a.md", "../../b.md", { path: "/Users/me/b.md" }],
    ["/a.md", "../../b.md", { path: "/b.md" }],
    ["~/notes/a.md", "./b.md", { path: "~/notes/b.md" }],
    // Rooted hrefs keep their own root.
    ["docs/a.md", "~/x/y.md", { path: "~/x/y.md" }],
    ["docs/a.md", "/Users/me/other/z.ts", { path: "/Users/me/other/z.ts" }],
    ["docs/a.md", "local://p-plan.md", { path: "local://p-plan.md" }],
    ["local://p-plan.md", "notes.md", { path: "local://notes.md" }],
    ["docs/a.md", "file:///Users/me/x.ts", { path: "/Users/me/x.ts" }],
    // Positions.
    ["docs/a.md", "#L12", { path: "docs/a.md", line: 12 }],
    ["docs/a.md", "#L12C3", { path: "docs/a.md", line: 12, column: 3 }],
    ["docs/a.md", "../src/x.ts#L7-L9", { path: "src/x.ts", line: 7 }],
    ["docs/a.md", "../src/x.ts:12:3", { path: "src/x.ts", line: 12, column: 3 }],
    ["docs/a.md", "README.md:40", { path: "docs/README.md", line: 40 }],
    ["docs/a.md", "x.md:721-724", { path: "docs/x.md", line: 721 }],
    // Anchors, encoding, queries.
    ["docs/a.md", "#open-decisions", { anchor: "open-decisions" }],
    ["docs/a.md", "b.md#setup", { path: "docs/b.md" }],
    ["docs/a.md", "My%20Plan.md?raw=1", { path: "docs/My Plan.md" }],
    // External or unknown targets are not files.
    ["docs/a.md", "https://example.com/a.md", null],
    ["docs/a.md", "mailto:me@example.com", null],
    ["docs/a.md", "agent://DiffCoreCode", null],
    ["docs/a.md", "//cdn.example.com/x.js", null],
    ["docs/a.md", "file://server/share/x.md", null],
    ["docs/a.md", "", null],
    ["docs/a.md", "#", null],
  ];
  for (const [base, href, expected] of cases) {
    test(`${base} + ${JSON.stringify(href)}`, () => {
      expect(resolveReaderLink(base, href)).toEqual(expected);
    });
  }
});

describe("terminal", () => {
  const gen = terminalSummary.generation;
  const status = (generation = gen, s: "attached" | "exited" = "attached") => ({
    t: "terminal.status" as const,
    terminalId: terminalSummary.terminalId,
    generation,
    status: s,
    owner: "external" as const,
    managedController: "phone" as const,
    independentLocalInputPossible: true as const,
  });
  const output = (seq: number, bytes: string, generation = gen) => ({
    t: "terminal.output" as const,
    terminalId: terminalSummary.terminalId,
    generation,
    seq,
    bytes,
  });

  async function attached() {
    const h = await connected();
    await h.client.refreshTerminals();
    const chunks: string[] = [];
    const states: string[] = [];
    const attachment = h.client.terminal.attach(terminalSummary.terminalId, {
      readOnly: false,
      onOutput: (b) => chunks.push(b),
      onStatus: () => {},
      onState: (s) => states.push(s),
    });
    h.ws.receive(status());
    return { ...h, attachment, chunks, states };
  }

  test("attach is fenced on the listed generation and output is delivered in order", async () => {
    const h = await attached();
    expect(h.ws.sentOf("terminal.attach")[0]).toMatchObject({ terminalId: "$3", expectedGeneration: gen, readOnly: false, scope });
    expect(h.attachment.state).toBe("attached");
    h.ws.receive(output(0, "YQ=="));
    h.ws.receive(output(1, "Yg=="));
    h.ws.receive(output(1, "Yg==")); // duplicate seq
    h.ws.receive(output(2, "eA==", "$3-1")); // stale generation
    h.ws.receive(output(2, "Yw=="));
    expect(h.chunks).toEqual(["YQ==", "Yg==", "Yw=="]);
  });

  test("input is sent as UTF-8 base64 on the attachment's generation", async () => {
    const h = await attached();
    h.attachment.input("é\r");
    expect(h.ws.sentOf("terminal.input")).toEqual([
      expect.objectContaining({ terminalId: "$3", generation: gen, bytes: Buffer.from("é\r").toString("base64") }),
    ]);
  });

  test("input after detach throws and sends nothing", async () => {
    const h = await attached();
    h.attachment.detach();
    expect(h.ws.sentOf("terminal.detach")).toEqual([expect.objectContaining({ terminalId: "$3", generation: gen })]);
    expect(() => h.attachment.input("ls\r")).toThrow(/detached/);
    expect(h.ws.sentOf("terminal.input")).toHaveLength(0);
    h.ws.receive(output(5, "YQ=="));
    expect(h.chunks).toEqual([]);
  });

  test("a stale-generation rejection ends the attachment", async () => {
    const h = await attached();
    h.attachment.input("a");
    const op = h.ws.sentOf("terminal.input")[0]?.clientOperationId ?? "";
    h.ws.receive({ t: "terminal.stale", clientOperationId: op, terminalId: "$3", generation: gen, currentGeneration: "$3-1790009999", outcome: "rejected" });
    expect(h.attachment.state).toBe("stale");
    expect(() => h.attachment.input("b")).toThrow();
  });

  test("a rejected attach (no terminal grant) is reported", async () => {
    const h = await connected();
    const rejected: string[] = [];
    const attachment = h.client.terminal.attach("$3", {
      readOnly: true,
      onOutput: () => {},
      onStatus: () => {},
      onRejected: (r) => rejected.push(r.code ?? ""),
    });
    const op = h.ws.sentOf("terminal.attach")[0]?.clientOperationId ?? "";
    h.ws.receive({ t: "request.result", clientOperationId: op, targetGeneration: null, outcome: "rejected", code: "forbidden" });
    expect(attachment.state).toBe("rejected");
    expect(rejected).toEqual(["forbidden"]);
  });

  test("read-only attachments refuse input", async () => {
    const h = await connected();
    const attachment = h.client.terminal.attach("$3", { readOnly: true, onOutput: () => {}, onStatus: () => {} });
    h.ws.receive(status());
    expect(() => attachment.input("x")).toThrow(/read-only/);
  });

  test("no input is queued or replayed across a reconnect; the attachment re-attaches on its generation", async () => {
    const h = await attached();
    h.attachment.input("before");
    h.ws.drop();
    expect(h.attachment.state).toBe("suspended");
    expect(() => h.attachment.input("while down")).toThrow();

    h.timers.advance(BackoffMs.initial * 2);
    await flush();
    const ws2 = FakeWebSocket.last;
    ws2.open();
    ws2.receive(readyMsg());
    expect(ws2.sentOf("terminal.attach")).toEqual([expect.objectContaining({ expectedGeneration: gen })]);
    expect(ws2.sentOf("terminal.input")).toHaveLength(0);
    ws2.receive(status());
    ws2.receive(output(0, "YQ==")); // seq restarts per attachment
    expect(h.chunks).toEqual(["YQ=="]);
    expect(h.states).toEqual(["attaching", "attached", "suspended", "attaching", "attached"]);
  });

  test("create and terminate go over HTTP with a clientOperationId and update the list", async () => {
    const h = await connected();
    const created = { ...terminalSummary, terminalId: "$9", generation: "$9-1790000001", name: "phone", owner: "companion" as const };
    h.fetch.route("POST /v1/terminals", { status: 200, body: created });
    h.fetch.route("POST /v1/terminals/%249/terminate", { status: 200, body: { ok: true } });
    expect(await h.client.terminal.create("phone")).toEqual(created);
    expect(h.fetch.calls.at(-1)?.body).toMatchObject({ t: "terminal.create", scope, name: "phone" });
    expect(h.fetch.calls.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h.client.store.getState().terminals.items.map((t) => t.terminalId)).toEqual(["$9"]);
    await h.client.terminal.terminate("$9", created.generation);
    expect(h.fetch.calls.at(-1)?.body).toMatchObject({ t: "terminal.terminate", terminalId: "$9", generation: created.generation, confirm: true });
    expect(h.client.store.getState().terminals.items).toEqual([]);
    expect(h.client.store.getState().pendingRequests).toEqual({});
  });
});

test("unknown session for abort is rejected locally", async () => {
  const h = await connected();
  expect(await h.client.omp.abort("nope-1")).toMatchObject({ outcome: "rejected", code: "client.unknown-session" });
  expect(h.ws.sentOf("omp.abort")).toHaveLength(0);
});

test("unknown session for answer and command is rejected locally", async () => {
  const h = await connected();
  expect(await h.client.omp.answer("nope-1", "ask:call-1", { kind: "cancel" })).toMatchObject({
    outcome: "rejected",
    code: "client.unknown-session",
  });
  expect(await h.client.omp.command("nope-1", { op: "rename", name: "x" })).toMatchObject({
    outcome: "rejected",
    code: "client.unknown-session",
  });
  expect(h.ws.sentOf("omp.answer")).toHaveLength(0);
  expect(h.ws.sentOf("omp.command")).toHaveLength(0);
});
