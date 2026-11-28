import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TerminalSummary, TerminalsResponse, parseWith, type PairResponse } from "@omp-mobile/contracts";
import { TmuxAdapter } from "@omp-mobile/terminal";
import { TERMINAL_FRAME_BYTES } from "../src/ws";
import { FakeExtension } from "./fakes/fake-extension";
import { authed, pairDevice, scope, startTestCompanion, tmuxSocket, WsClient, type TestCompanion } from "./helpers";

let t: TestCompanion;
let pairing: PairResponse;

beforeEach(async () => {
  t = await startTestCompanion();
  pairing = await pairDevice(t.companion);
});

afterEach(async () => {
  await t.close();
});

afterAll(async () => {
  // Private test server only; tmux 3.6 leaves the dead server's socket file behind, so remove it too.
  const tmux = new TmuxAdapter({ socketName: tmuxSocket });
  const socketPath = (await tmux.run(["display-message", "-p", "#{socket_path}"])).stdout.trim();
  await tmux.run(["kill-server"]);
  if (socketPath) rmSync(socketPath, { force: true });
});

async function createTerminal(name?: string): Promise<TerminalSummary> {
  const res = await fetch(
    `${t.companion.url}/v1/terminals`,
    authed(pairing.token, {
      method: "POST",
      body: JSON.stringify({ t: "terminal.create", clientOperationId: `create-${name}`, scope, ...(name ? { name } : {}) }),
    }),
  );
  expect(res.status).toBe(200);
  const parsed = parseWith(TerminalSummary, await res.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.message;
}

function decodeOutput(ws: WsClient, terminalId: string): string {
  return ws.messages
    .flatMap((m) => (m.t === "terminal.output" && m.terminalId === terminalId ? [Buffer.from(m.bytes, "base64")] : []))
    .map((b) => b.toString("utf8"))
    .join("");
}

const input = (terminalId: string, generation: string, text: string, clientOperationId = `in-${Math.random()}`) => ({
  t: "terminal.input" as const,
  clientOperationId,
  terminalId,
  generation,
  bytes: Buffer.from(text).toString("base64"),
});

describe("terminal channel", () => {
  test("create → list → attach → input → output → detach over WebSocket; the session survives", async () => {
    const created = await createTerminal("ws");
    expect(created).toMatchObject({ name: "ompm-ws", owner: "companion", kind: "tmux-session" });
    const list = parseWith(TerminalsResponse, await (await fetch(`${t.companion.url}/v1/terminals`, authed(pairing.token))).json());
    expect(list.ok && list.message.terminals.map((s) => s.terminalId)).toContain(created.terminalId);

    const ws = await WsClient.open(t.companion.url, pairing.token);
    const ready = await ws.hello(pairing);
    expect(ready.grants.terminal).toBe(true);
    ws.send({
      t: "terminal.attach",
      clientOperationId: "att-1",
      scope,
      terminalId: created.terminalId,
      expectedGeneration: created.generation,
      readOnly: false,
      grid: { cols: 100, rows: 30 },
    });
    const status = await ws.next("terminal.status");
    expect(status).toMatchObject({
      terminalId: created.terminalId,
      generation: created.generation,
      status: "attached",
      grid: { cols: 100, rows: 30 },
      owner: "companion",
      managedController: "phone",
      independentLocalInputPossible: true,
    });
    const firstOutput = await ws.next("terminal.output");
    expect(ws.indexOf(status)).toBeLessThan(ws.indexOf(firstOutput));

    ws.send(input(created.terminalId, created.generation, "echo hello-ws\r", "in-1"));
    expect(await ws.next("request.result", (r) => r.clientOperationId === "in-1")).toMatchObject({ outcome: "accepted" });
    // Typed command line + the command's own output.
    await ws.next("terminal.output", () => (decodeOutput(ws, created.terminalId).match(/hello-ws/g) ?? []).length >= 2);

    ws.send({
      t: "terminal.resize",
      clientOperationId: "rs-1",
      terminalId: created.terminalId,
      generation: created.generation,
      grid: { cols: 60, rows: 20 },
      role: "viewer-fit",
    });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "rs-1")).toMatchObject({ outcome: "accepted" });

    ws.send({ t: "terminal.detach", clientOperationId: "det-1", terminalId: created.terminalId, generation: created.generation });
    expect(await ws.next("terminal.status", (s) => s.status === "detached")).toMatchObject({ managedController: "none" });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "det-1")).toMatchObject({ outcome: "accepted" });

    const after = await t.companion.tmux.get(created.terminalId);
    expect(after).toMatchObject({ generation: created.generation, attachedClients: 0 });

    const seqs = ws.messages.flatMap((m) => (m.t === "terminal.output" ? [m.seq] : []));
    expect(seqs).toEqual(seqs.map((_, i) => i));
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("stale generations are rejected with terminal.stale and never retargeted", async () => {
    const created = await createTerminal("stale");
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);

    ws.send({ t: "terminal.attach", clientOperationId: "att-bad", scope, terminalId: created.terminalId, expectedGeneration: "$0-1", readOnly: false });
    expect(await ws.next("terminal.stale")).toMatchObject({
      clientOperationId: "att-bad",
      generation: "$0-1",
      currentGeneration: created.generation,
      outcome: "rejected",
    });

    ws.send({ t: "terminal.attach", clientOperationId: "att-ok", scope, terminalId: created.terminalId, expectedGeneration: created.generation, readOnly: false });
    await ws.next("terminal.status", (s) => s.status === "attached");
    ws.send(input(created.terminalId, "$0-1", "echo nope\r", "in-stale"));
    expect(await ws.next("terminal.stale", (s) => s.clientOperationId === "in-stale")).toMatchObject({ currentGeneration: created.generation });

    ws.send(input("$99999", "$99999-1", "x", "in-gone"));
    expect(await ws.next("terminal.stale", (s) => s.clientOperationId === "in-gone")).toMatchObject({ currentGeneration: null });
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("read-only attachments reject input", async () => {
    const created = await createTerminal("readonly");
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "terminal.attach", clientOperationId: "att", scope, terminalId: created.terminalId, readOnly: true });
    await ws.next("terminal.status");
    ws.send(input(created.terminalId, created.generation, "x", "in-ro"));
    expect(await ws.next("request.result", (r) => r.clientOperationId === "in-ro")).toMatchObject({ outcome: "rejected", code: "forbidden" });
    ws.close();
  });

  test("closing the socket detaches without killing the session", async () => {
    const created = await createTerminal("close");
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "terminal.attach", clientOperationId: "att", scope, terminalId: created.terminalId, readOnly: false });
    await ws.next("terminal.status");
    expect((await t.companion.tmux.get(created.terminalId))?.attachedClients).toBe(1);
    ws.close();
    await ws.closed;
    // The detach runs server-side after the close frame; poll tmux (another process) until the client is gone.
    const deadline = Date.now() + 5000;
    while ((await t.companion.tmux.get(created.terminalId))?.attachedClients !== 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(await t.companion.tmux.get(created.terminalId)).toMatchObject({ generation: created.generation, attachedClients: 0 });
  });

  test("a phone attachment turns tmux mouse on for its session so drags scroll history; detach and socket close restore it", async () => {
    // tmux 3.8 turned `mouse` on by default; this test is about a server where it starts off.
    await t.companion.tmux.run(["set-option", "-g", "mouse", "off"]);
    const created = await createTerminal("mouse");
    const mouse = async () => (await t.companion.tmux.run(["display-message", "-p", "-t", created.terminalId, "#{mouse}"])).stdout.trim();
    const sessionMouse = async () => (await t.companion.tmux.run(["show-options", "-qv", "-t", created.terminalId, "mouse"])).stdout.trim();
    expect(await mouse()).toBe("0");

    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "terminal.attach", clientOperationId: "att-1", scope, terminalId: created.terminalId, expectedGeneration: created.generation, readOnly: false });
    await ws.next("terminal.status", (s) => s.status === "attached");
    expect(await mouse()).toBe("1");
    // tmux asks the phone's emulator for SGR mouse reports, which the page turns drags into wheel events with.
    await ws.next("terminal.output", () => decodeOutput(ws, created.terminalId).includes("\x1b[?1006h"));
    // A wheel-up report (what a phone drag sends) enters copy-mode on the pane's history.
    ws.send(input(created.terminalId, created.generation, "\x1b[<64;10;10M", "in-wheel"));
    expect(await ws.next("request.result", (r) => r.clientOperationId === "in-wheel")).toMatchObject({ outcome: "accepted" });
    const inMode = async () => (await t.companion.tmux.run(["display-message", "-p", "-t", created.terminalId, "#{pane_in_mode}"])).stdout.trim();
    const modeDeadline = Date.now() + 5000;
    while ((await inMode()) !== "1" && Date.now() < modeDeadline) await Bun.sleep(20);
    expect(await inMode()).toBe("1");

    ws.send({ t: "terminal.detach", clientOperationId: "det-1", terminalId: created.terminalId, generation: created.generation });
    await ws.next("terminal.status", (s) => s.status === "detached");
    expect(await mouse()).toBe("0");
    expect(await sessionMouse()).toBe("");

    ws.send({ t: "terminal.attach", clientOperationId: "att-2", scope, terminalId: created.terminalId, expectedGeneration: created.generation, readOnly: false });
    await ws.next("terminal.status", (s) => s.status === "attached");
    expect(await mouse()).toBe("1");
    ws.close();
    await ws.closed;
    // The detach runs server-side after the close frame; poll tmux (another process) until mouse is restored.
    const deadline = Date.now() + 5000;
    while ((await mouse()) !== "0" && Date.now() < deadline) await Bun.sleep(20);
    expect(await mouse()).toBe("0");
    expect(await sessionMouse()).toBe("");
    expect(ws.invalid).toEqual([]);
  });

  test("output floods are coalesced into ≤16 KiB frames without loss of the final screen", async () => {
    const created = await createTerminal("flood");
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "terminal.attach", clientOperationId: "att", scope, terminalId: created.terminalId, readOnly: false, grid: { cols: 120, rows: 40 } });
    await ws.next("terminal.status");
    ws.send(input(created.terminalId, created.generation, "seq 1 60000; echo FLOOD-$((6*7))-DONE\r"));
    await ws.next("terminal.output", () => decodeOutput(ws, created.terminalId).includes("FLOOD-42-DONE"), 20_000);
    const frames = ws.messages.flatMap((m) => (m.t === "terminal.output" ? [m.bytes] : []));
    expect(Math.max(...frames.map((b) => b.length))).toBeLessThanOrEqual(16 * 1024);
    expect(Math.max(...frames.map((b) => Buffer.from(b, "base64").length))).toBeLessThanOrEqual(TERMINAL_FRAME_BYTES);
    ws.close();
  });

  test("terminate requires confirm and the live generation; attached sockets see terminated", async () => {
    const created = await createTerminal("doomed");
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "terminal.attach", clientOperationId: "att", scope, terminalId: created.terminalId, readOnly: false });
    await ws.next("terminal.status", (s) => s.status === "attached");

    const terminateUrl = `${t.companion.url}/v1/terminals/${encodeURIComponent(created.terminalId)}/terminate`;
    const body = { t: "terminal.terminate", clientOperationId: "kill-1", terminalId: created.terminalId, generation: created.generation };
    const noConfirm = await fetch(terminateUrl, authed(pairing.token, { method: "POST", body: JSON.stringify(body) }));
    expect(noConfirm.status).toBe(422);
    expect(((await noConfirm.json()) as { error: { code: string } }).error.code).toBe("invalid-request");
    expect(await t.companion.tmux.get(created.terminalId)).not.toBeNull();

    const stale = await fetch(terminateUrl, authed(pairing.token, { method: "POST", body: JSON.stringify({ ...body, generation: "$0-1", confirm: true }) }));
    expect(stale.status).toBe(409);
    expect(await t.companion.tmux.get(created.terminalId)).not.toBeNull();

    const ok = await fetch(terminateUrl, authed(pairing.token, { method: "POST", body: JSON.stringify({ ...body, confirm: true }) }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(await t.companion.tmux.get(created.terminalId)).toBeNull();
    expect(await ws.next("terminal.status", (s) => s.status !== "attached")).toMatchObject({ status: "terminated", managedController: "none" });

    const gone = await fetch(terminateUrl, authed(pairing.token, { method: "POST", body: JSON.stringify({ ...body, confirm: true }) }));
    expect(gone.status).toBe(404);

    // Over WebSocket the schema also demands confirm:true.
    const other = await createTerminal("doomed-ws");
    ws.send({ t: "terminal.terminate", clientOperationId: "kill-ws", terminalId: other.terminalId, generation: other.generation });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "kill-ws")).toMatchObject({ outcome: "rejected", code: "invalid-message" });
    ws.send({ t: "terminal.terminate", clientOperationId: "kill-ws2", terminalId: other.terminalId, generation: other.generation, confirm: true });
    expect(await ws.next("request.result", (r) => r.clientOperationId === "kill-ws2")).toMatchObject({ outcome: "accepted" });
    expect(await t.companion.tmux.get(other.terminalId)).toBeNull();
    ws.close();
    expect(ws.invalid).toEqual([]);
  });

  test("devices without the terminal grant cannot use the terminal channel", async () => {
    const created = await createTerminal("nogrant");
    const ws = await WsClient.open(t.companion.url, pairing.token);
    const ready = await ws.hello(pairing, ["omp.observe"]);
    expect(ready.grants.terminal).toBe(false);
    ws.send({ t: "terminal.attach", clientOperationId: "att", scope, terminalId: created.terminalId, readOnly: true });
    expect(await ws.next("request.result")).toMatchObject({ clientOperationId: "att", outcome: "rejected", code: "forbidden" });
    ws.close();
  });

  test("a session is owner 'omp' only when a live host's tmux socket is this server and its session id matches", async () => {
    const hosted = await createTerminal("hosted");
    const elsewhere = await createTerminal("elsewhere");
    const socketPath = await t.companion.tmux.socketPath();
    if (!socketPath) throw new Error("test tmux server has no socket");
    const fakes = [
      FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, tmux: { socketPath, sessionId: hosted.terminalId, paneId: "%0" } }),
      // Same `$N` as `elsewhere`, but on another tmux server: must not claim it.
      FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, tmux: { socketPath: "/tmp/tmux-0/other", sessionId: elsewhere.terminalId, paneId: "%0" } }),
    ];
    try {
      await t.companion.hosts.scan();
      expect(t.companion.hosts.list()).toHaveLength(2);
      const list = parseWith(TerminalsResponse, await (await fetch(`${t.companion.url}/v1/terminals`, authed(pairing.token))).json());
      if (!list.ok) throw new Error(list.error);
      const owners = Object.fromEntries(list.message.terminals.map((s) => [s.terminalId, s.owner]));
      expect(owners[hosted.terminalId]).toBe("omp");
      expect(owners[elsewhere.terminalId]).toBe("companion");

      const ws = await WsClient.open(t.companion.url, pairing.token);
      await ws.hello(pairing);
      ws.send({ t: "terminal.attach", clientOperationId: "att-omp", scope, terminalId: hosted.terminalId, readOnly: true });
      expect(await ws.next("terminal.status", (s) => s.terminalId === hosted.terminalId)).toMatchObject({ status: "attached", owner: "omp" });
      ws.close();
    } finally {
      for (const fake of fakes) fake.stop({ cleanup: true });
    }
  });

  test("a session whose OMP speaks another raw protocol says which side is behind; other sessions carry nothing", async () => {
    const older = await createTerminal("older-bridge");
    const newer = await createTerminal("newer-bridge");
    const plain = await createTerminal("plain");
    const socketPath = await t.companion.tmux.socketPath();
    if (!socketPath) throw new Error("test tmux server has no socket");
    const at = (sessionId: string) => ({ socketPath, sessionId, paneId: "%0" });
    const fakes = [
      FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, rawProtocol: null, tmux: at(older.terminalId) }),
      FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, rawProtocol: 2, tmux: at(newer.terminalId) }),
    ];
    try {
      await t.companion.hosts.scan();
      expect(t.companion.hosts.list()).toEqual([]);
      const list = parseWith(TerminalsResponse, await (await fetch(`${t.companion.url}/v1/terminals`, authed(pairing.token))).json());
      if (!list.ok) throw new Error(list.error);
      const byId = Object.fromEntries(list.message.terminals.map((s) => [s.terminalId, s]));
      expect(byId[older.terminalId]?.bridge).toBe("older");
      expect(byId[newer.terminalId]?.bridge).toBe("newer");
      expect(byId[plain.terminalId]).not.toHaveProperty("bridge");
    } finally {
      for (const fake of fakes) fake.stop({ cleanup: true });
    }
    // Once the OMP's registration is gone the note goes with it.
    await t.companion.hosts.scan();
    const after = parseWith(TerminalsResponse, await (await fetch(`${t.companion.url}/v1/terminals`, authed(pairing.token))).json());
    if (!after.ok) throw new Error(after.error);
    expect(after.message.terminals.find((s) => s.terminalId === older.terminalId)).not.toHaveProperty("bridge");
  });
});
