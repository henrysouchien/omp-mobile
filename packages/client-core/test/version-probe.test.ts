/**
 * A companion on another app-protocol version: the app must find that out from the number alone, say which side to
 * update, stop acting on that companion, and never lose a pairing whose code was already spent.
 */
import { describe, expect, test } from "bun:test";
import { AppProtocolVersion, probeAppProtocol } from "@omp-mobile/contracts";
import { APP_OUTDATED, COMPANION_OUTDATED, isProtocolMismatch, outdatedSide, PROTOCOL_MISMATCH } from "../src";
import { BASE, DEVICE, FakeWebSocket, flush, harness, readyMsg, TOKEN } from "./fakes";

const NEWER = AppProtocolVersion + 1;
const grants = { ompObserve: true, terminal: true };
/** `/v1/me` as a companion one protocol version ahead might answer: the number, and a body this build cannot validate. */
const newerMe = { status: 200, body: { protocol: NEWER, device: { id: DEVICE }, permissions: ["observe"] } };
const sameMe = { status: 200, body: { deviceId: DEVICE, label: "iPhone", grants, protocol: AppProtocolVersion } };

describe("probeAppProtocol", () => {
  test("only the number is read; anything that is not a positive integer is malformed, not a version", () => {
    expect(probeAppProtocol(AppProtocolVersion)).toBe("same");
    expect(probeAppProtocol(NEWER)).toBe("peer-newer");
    for (const value of [undefined, null, "1", 1.5, 0, -1, Number.NaN, {}]) expect([value, probeAppProtocol(value)]).toEqual([value, "malformed"]);
  });

  test("both mismatch codes are protocol mismatches that name a side; a plain mismatch names none", () => {
    expect([outdatedSide(APP_OUTDATED), outdatedSide(COMPANION_OUTDATED), outdatedSide(PROTOCOL_MISMATCH), outdatedSide(undefined)]).toEqual(["app", "companion", null, null]);
    expect([isProtocolMismatch(APP_OUTDATED), isProtocolMismatch(COMPANION_OUTDATED)]).toEqual([true, true]);
  });
});

describe("a companion on a newer protocol version", () => {
  test("connecting stops before the socket and says the app is the side to update", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", newerMe);
    await expect(h.client.connect()).rejects.toMatchObject({ code: APP_OUTDATED });
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected", reason: APP_OUTDATED });
    expect(FakeWebSocket.instances).toHaveLength(0);
    // No retry heals a version difference.
    h.timers.advance(5 * 60_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  test("every other action is held back too, and resumes by itself once the versions agree", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", newerMe);
    await expect(h.client.connect()).rejects.toBeDefined();

    await h.client.refreshHosts();
    expect(outdatedSide(h.client.store.getState().hosts.error)).toBe("app");
    await expect(h.client.launch({ projectCwd: "/tmp/project", mode: "fresh" })).rejects.toMatchObject({ code: APP_OUTDATED });
    expect(h.fetch.count("GET /v1/hosts")).toBe(0);
    expect(h.fetch.count("POST /v1/hosts/launch")).toBe(0);

    // The app was updated (or the companion rolled back): the next action asks again and goes through.
    h.fetch.route("GET /v1/me", sameMe);
    await h.client.refreshHosts();
    expect(h.client.store.getState().hosts.error).toBeUndefined();
    expect(h.client.store.getState().hosts.items).toHaveLength(1);
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    expect(h.client.store.getState().connection.kind).toBe("connected");
  });

  test("an answer that carries no readable number is an unreadable answer, not a version", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    h.fetch.route("GET /v1/me", { status: 200, body: { protocol: "two" } });
    await expect(h.client.connect()).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
    expect(h.client.store.getState().connection).toEqual({ kind: "disconnected", reason: PROTOCOL_MISMATCH });
  });
});

describe("pairing", () => {
  test("a spent code is never stranded: the credential is kept, and the app says which side to update", async () => {
    const h = harness();
    h.fetch.route("POST /v1/pair", {
      status: 200,
      body: { deviceId: DEVICE, token: TOKEN, companion: { protocol: NEWER, machine: { name: "mac" } }, welcome: "hi" },
    });
    h.fetch.route("GET /v1/me", newerMe);
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    expect(h.client.store.getState()).toMatchObject({
      environment: { baseUrl: BASE, deviceId: DEVICE },
      connection: { kind: "disconnected", reason: APP_OUTDATED },
    });
    expect([...h.store.data.values()].join(" ")).toContain(TOKEN);
    // The pairing survives until the app is updated: the same credential then connects, with no second code.
    h.fetch.route("GET /v1/me", sameMe);
    const connecting = h.client.connect();
    await flush();
    FakeWebSocket.last.open();
    FakeWebSocket.last.receive(readyMsg());
    await connecting;
    expect(h.fetch.count("POST /v1/pair")).toBe(1);
  });

  test("a reply without a usable credential is a failed pairing whatever its version", async () => {
    const h = harness();
    h.fetch.route("POST /v1/pair", { status: 200, body: { deviceId: DEVICE, token: "short", companion: { protocol: NEWER } } });
    await expect(h.client.pair(BASE, "ABCD-1234", "iPhone")).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
    expect(h.client.store.getState().connection.kind).toBe("unpaired");
  });
});
