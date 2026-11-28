import { describe, expect, test } from "bun:test";
import { PROTOCOL_MISMATCH, type ConnectionState, type PlatformServices } from "../src";
import { BackoffMs, type Preflight, SocketOwner } from "../src/socket";
import { BASE, DEVICE, FakeSecureStore, FakeTimers, FakeWebSocket, flush, readyMsg, scope, TOKEN } from "./fakes";

function socketHarness(preflight: (signal: AbortSignal) => Promise<Preflight> = async () => "ok") {
  FakeWebSocket.instances = [];
  const timers = new FakeTimers();
  const states: ConnectionState[] = [];
  const drops: boolean[] = [];
  const signals: AbortSignal[] = [];
  let readyCount = 0;
  const services: PlatformServices = {
    fetch: async () => { throw new Error("SocketOwner delegates HTTP to preflight"); },
    WebSocket: FakeWebSocket,
    secureStore: new FakeSecureStore(),
    now: () => timers.now,
    timers,
    random: () => 0.5,
  };
  const owner = new SocketOwner({
    services,
    url: () => `${BASE.replace(/^http/, "ws")}/v1/socket`,
    headers: () => ({ Authorization: `Bearer ${TOKEN}` }),
    hello: () => ({ t: "connection.hello", schemaVersion: 1, scope, authSessionId: DEVICE, deviceCredential: TOKEN, want: ["omp.observe"] }),
    preflight: (signal) => {
      signals.push(signal);
      return preflight(signal);
    },
    onState: (state) => states.push(state),
    onReady: () => { readyCount++; },
    onMessage: () => {},
    onDrop: (willReconnect) => drops.push(willReconnect),
  });
  return { owner, timers, states, drops, signals, get readyCount() { return readyCount; } };
}

/** Invoke callbacks already queued by the platform even though their socket handlers were detached. */
function queuedCallbacks(ws: FakeWebSocket): () => void {
  const open = ws.onopen;
  const message = ws.onmessage;
  const close = ws.onclose;
  const error = ws.onerror;
  return () => {
    open?.({});
    message?.({ data: JSON.stringify(readyMsg()) });
    message?.({ data: JSON.stringify({ t: "connection.error", code: "revoked", detail: "stale socket" }) });
    close?.({ code: 1006 });
    error?.({});
  };
}

async function makeReady(h: { owner: SocketOwner }): Promise<FakeWebSocket> {
  const starting = h.owner.start();
  await flush();
  const ws = FakeWebSocket.last;
  ws.open();
  ws.receive(readyMsg());
  await starting;
  return ws;
}

describe("socket recovery deadlines", () => {
  for (const phase of ["transport open", "hello reply"] as const) {
    test(`a missing ${phase} times out within the same 10-second connection deadline`, async () => {
      const h = socketHarness();
      const first = h.owner.start().catch((error: unknown) => error);
      await flush();
      const ws = FakeWebSocket.last;
      h.timers.advance(9_000);
      if (phase === "hello reply") {
        ws.open();
        expect(ws.sentOf("connection.hello")).toHaveLength(1);
      }
      h.timers.advance(999);
      expect(h.owner.isRunning).toBe(true);
      expect(h.drops).toEqual([]);
      h.timers.advance(1);
      expect(await first).toMatchObject({ code: "client.connection-lost" });
      expect(ws.readyState).toBe(3);
      expect(h.states.at(-1)).toEqual({ kind: "reconnecting", attempt: 1 });
      expect(h.timers.delays).toEqual([500]);
      h.timers.advance(500);
      await flush();
      const replacement = FakeWebSocket.last;
      expect(replacement).not.toBe(ws);
      replacement.open();
      replacement.receive(readyMsg());
      expect(h.owner.isReady).toBe(true);
      expect(h.timers.delays).toEqual([32_000]);
      h.owner.stop();
    });
  }

  test("stopping a stalled preflight aborts it, and a late fatal result cannot stop a new connection", async () => {
    let finish!: (result: Preflight) => void;
    const stalled = new Promise<Preflight>((resolve) => { finish = resolve; });
    let probes = 0;
    const h = socketHarness(() => ++probes === 1 ? stalled : Promise.resolve("ok"));
    const first = h.owner.start().catch((error: unknown) => error);
    await flush();
    h.owner.stop();
    expect(h.signals[0]?.aborted).toBe(true);
    expect(await first).toMatchObject({ code: "client.disconnected" });
    await makeReady(h);
    finish("revoked");
    await flush();
    expect(h.owner.isRunning).toBe(true);
    expect(h.owner.isReady).toBe(true);
    expect(h.readyCount).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    h.owner.stop();
  });

  for (const phase of ["transport", "hello", "ready", "backoff"] as const) {
    test(`stop clears ${phase} timers and ignores callbacks that were already queued`, async () => {
      const h = socketHarness(async () => phase === "backoff" ? "retry" : "ok");
      const first = h.owner.start().catch((error: unknown) => error);
      await flush();
      let stale = () => {};
      if (phase !== "backoff") {
        const ws = FakeWebSocket.last;
        if (phase !== "transport") ws.open();
        if (phase === "ready") ws.receive(readyMsg());
        stale = queuedCallbacks(ws);
      }
      const queuedTimer = [...h.timers.pending.values()][0]?.fn;
      h.owner.stop();
      await first;
      const states = h.states.length;
      const sockets = FakeWebSocket.instances.length;
      expect(h.timers.pending.size).toBe(0);
      stale();
      queuedTimer?.();
      h.owner.setForeground(false);
      h.owner.setForeground(true);
      h.owner.retryNow();
      h.timers.advance(60_000);
      await flush();
      expect(h.owner.isRunning).toBe(false);
      expect(h.owner.isReady).toBe(false);
      expect(h.timers.pending.size).toBe(0);
      expect(h.states).toHaveLength(states);
      expect(FakeWebSocket.instances).toHaveLength(sockets);
      expect(h.signals).toHaveLength(1);
    });
  }
});

describe("socket foreground recovery", () => {
  test("actual background return replaces stalled preflight immediately and ignores its late revocation", async () => {
    let finish!: (result: Preflight) => void;
    const stalled = new Promise<Preflight>((resolve) => { finish = resolve; });
    let probes = 0;
    const h = socketHarness(() => ++probes === 1 ? stalled : Promise.resolve("ok"));
    const first = h.owner.start();
    await flush();
    h.owner.setForeground(true);
    expect(probes).toBe(1);
    h.owner.setForeground(false);
    h.owner.setForeground(true, false);
    await flush();
    expect(h.signals[0]?.aborted).toBe(true);
    expect(probes).toBe(2);
    const ws = FakeWebSocket.last;
    ws.open();
    ws.receive(readyMsg());
    await first;
    finish("revoked");
    await flush();
    expect(h.owner.isRunning).toBe(true);
    expect(h.owner.isReady).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.timers.delays).toEqual([32_000]);
    h.owner.stop();
  });

  for (const phase of ["transport", "hello"] as const) {
    test(`actual background return replaces a stalled ${phase} immediately, including after a brief absence`, async () => {
      const h = socketHarness();
      const first = h.owner.start();
      await flush();
      const old = FakeWebSocket.last;
      if (phase === "hello") old.open();
      const stale = queuedCallbacks(old);
      const queuedDeadline = [...h.timers.pending.values()][0]?.fn;
      h.owner.setForeground(false);
      h.owner.setForeground(true, false);
      await flush();
      const replacement = FakeWebSocket.last;
      expect(replacement).not.toBe(old);
      expect(old.readyState).toBe(3);
      expect(h.drops).toEqual([true]);
      replacement.open();
      replacement.receive(readyMsg());
      await first;
      stale();
      queuedDeadline?.();
      expect(h.readyCount).toBe(1);
      expect(h.owner.isReady).toBe(true);
      expect(h.timers.delays).toEqual([32_000]);
      h.owner.stop();
    });
  }

  test("a ready socket survives active/inactive/active and a brief absence, but a longer return replaces it", async () => {
    const h = socketHarness();
    const old = await makeReady(h);
    const stale = queuedCallbacks(old);
    const queuedWatchdog = [...h.timers.pending.values()][0]?.fn;
    h.owner.setForeground(true);
    h.owner.setForeground(true);
    h.owner.setForeground(false);
    h.owner.setForeground(true, false);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.drops).toEqual([]);
    h.owner.setForeground(false);
    h.owner.setForeground(true, true);
    await flush();
    const replacement = FakeWebSocket.last;
    expect(replacement).not.toBe(old);
    expect(old.readyState).toBe(3);
    replacement.open();
    replacement.receive(readyMsg());
    stale();
    queuedWatchdog?.();
    expect(h.owner.isReady).toBe(true);
    expect(h.readyCount).toBe(2);
    expect(h.timers.delays).toEqual([32_000]);
    h.owner.stop();
  });

  test("foreground accelerates scheduled backoff and retries remain unlimited at the cap", async () => {
    let available = false;
    const h = socketHarness(async () => available ? "ok" : "retry");
    await expect(h.owner.start()).rejects.toMatchObject({ code: "client.network" });
    h.owner.setForeground(true);
    await flush();
    expect(h.signals).toHaveLength(2);
    expect(h.timers.delays).toEqual([1_000]);
    for (let attempt = 3; attempt <= 64; attempt++) {
      h.timers.advance(h.timers.delays[0] ?? 0);
      await flush();
      expect(h.states.at(-1)).toEqual({ kind: "reconnecting", attempt });
      expect(h.timers.delays[0]).toBeLessThanOrEqual(BackoffMs.foregroundMax);
    }
    expect(h.owner.isRunning).toBe(true);
    expect(h.timers.delays).toEqual([5_000]);
    h.owner.setForeground(false);
    h.timers.advance(5_000);
    await flush();
    expect(h.timers.delays).toEqual([30_000]);
    const attempts = h.signals.length;
    h.owner.setForeground(true);
    await flush();
    expect(h.signals).toHaveLength(attempts + 1);
    expect(h.states.at(-1)).toEqual({ kind: "reconnecting", attempt: 1 });
    expect(h.timers.delays).toEqual([500]);
    available = true;
    h.owner.retryNow();
    await flush();
    const ws = FakeWebSocket.last;
    ws.open();
    ws.receive(readyMsg());
    expect(h.owner.isReady).toBe(true);
    ws.drop();
    expect(h.states.at(-1)).toEqual({ kind: "reconnecting", attempt: 1 });
    expect(h.timers.delays).toEqual([500]);
    h.owner.stop();
  });

  for (const result of ["revoked", "mismatch"] as const) {
    test(`foreground cannot restart a fatal ${result} preflight`, async () => {
      const h = socketHarness(async () => result);
      await expect(h.owner.start()).rejects.toMatchObject({ code: result === "revoked" ? "revoked" : PROTOCOL_MISMATCH });
      const state = h.states.at(-1);
      h.owner.setForeground(false);
      h.owner.setForeground(true);
      h.owner.retryNow();
      h.timers.advance(60_000);
      await flush();
      expect(h.owner.isRunning).toBe(false);
      expect(h.states.at(-1)).toBe(state);
      expect(h.signals).toHaveLength(1);
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(h.timers.pending.size).toBe(0);
    });
  }
});
