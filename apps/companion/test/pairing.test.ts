import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { HttpError, MeResponse, parseWith, type HttpErrorCode } from "@omp-mobile/contracts";
import { addAllowedOrigin, loadConfig, saveConfig } from "../src/config";
import { authed, pairDevice, startTestCompanion, WsClient, type TestCompanion } from "./helpers";

let t: TestCompanion;

beforeEach(async () => {
  t = await startTestCompanion();
});

afterEach(async () => {
  await t.close();
});

async function expectError(res: Response, status: number, code: HttpErrorCode): Promise<void> {
  expect(res.status).toBe(status);
  const parsed = parseWith(HttpError, await res.json());
  expect(parsed.ok).toBe(true);
  if (parsed.ok) expect(parsed.message.error.code).toBe(code);
}

function pairWith(code: string, deviceName = "Phone"): Promise<Response> {
  return fetch(`${t.companion.url}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName }),
  });
}

describe("pairing and bearer auth", () => {
  test("a one-time code yields a token that authenticates /v1/me; the code cannot be reused", async () => {
    const { code } = t.companion.devices.createPairing();
    const first = await pairWith(code.toLowerCase(), "My iPhone");
    expect(first.status).toBe(200);
    const pairing = (await first.json()) as { deviceId: string; token: string };

    const me = await fetch(`${t.companion.url}/v1/me`, authed(pairing.token));
    expect(me.status).toBe(200);
    const body = parseWith(MeResponse, await me.json());
    expect(body.ok && body.message).toEqual({
      deviceId: pairing.deviceId,
      label: "My iPhone",
      grants: { ompObserve: true, terminal: true },
      protocol: 1,
    });

    await expectError(await pairWith(code), 401, "unauthenticated");
  });

  test("only digests reach disk", async () => {
    const { code } = t.companion.devices.createPairing();
    const pairingFile = readFileSync(t.companion.paths.pairingFile, "utf8");
    expect(pairingFile).not.toContain(code);
    const pairing = await pairDevice(t.companion);
    const devicesFile = readFileSync(t.companion.paths.devicesFile, "utf8");
    expect(devicesFile).not.toContain(pairing.token);
    expect(devicesFile).toContain(new Bun.CryptoHasher("sha256").update(pairing.token).digest("hex"));
  });

  test("expired codes and repeated wrong guesses are refused", async () => {
    const expired = t.companion.devices.createPairing(Date.now() - 6 * 60 * 1000);
    await expectError(await pairWith(expired.code), 401, "unauthenticated");

    const { code } = t.companion.devices.createPairing();
    for (let i = 0; i < 5; i++) await expectError(await pairWith("WRNG-CODE"), 401, "unauthenticated");
    // Five misses burn the code, so even the right one no longer works.
    await expectError(await pairWith(code), 401, "unauthenticated");
  });

  test("a code minted by the CLI while serving is picked up (pairing.json is re-read)", async () => {
    const cli = Bun.spawnSync(["bun", "src/cli.ts", "pair"], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, OMP_MOBILE_HOME: t.home },
    });
    expect(cli.exitCode).toBe(0);
    const code = cli.stdout.toString().match(/Pairing code: (\S+)/)?.[1];
    expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect((await pairWith(code!)).status).toBe(200);
  });

  test("missing, malformed and wrong tokens get 401 unauthenticated", async () => {
    await expectError(await fetch(`${t.companion.url}/v1/me`), 401, "unauthenticated");
    await expectError(await fetch(`${t.companion.url}/v1/me`, authed("not-a-token")), 401, "unauthenticated");
    const forged = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    await expectError(await fetch(`${t.companion.url}/v1/hosts`, authed(forged)), 401, "unauthenticated");
    await expectError(await pairWith("bad code!"), 422, "invalid-request");
  });

  test("revoked tokens get 401 revoked; a device may only revoke itself", async () => {
    const a = await pairDevice(t.companion, "A");
    const b = await pairDevice(t.companion, "B");
    await expectError(
      await fetch(`${t.companion.url}/v1/devices/${b.deviceId}/revoke`, authed(a.token, { method: "POST", body: "{}" })),
      403,
      "forbidden",
    );
    const revoke = await fetch(`${t.companion.url}/v1/devices/${a.deviceId}/revoke`, authed(a.token, { method: "POST", body: "{}" }));
    expect(await revoke.json()).toEqual({ revoked: true });
    await expectError(await fetch(`${t.companion.url}/v1/me`, authed(a.token)), 401, "revoked");
    expect((await fetch(`${t.companion.url}/v1/me`, authed(b.token))).status).toBe(200);
  });

  test("the log says why a request or socket was turned away and which device it was, without the token", async () => {
    const kept = await pairDevice(t.companion, "Kept");
    const gone = await pairDevice(t.companion, "Gone");
    const forged = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

    await fetch(`${t.companion.url}/v1/me`);
    await fetch(`${t.companion.url}/v1/hosts?probe=${forged}`, authed(forged));
    await fetch(`${t.companion.url}/v1/devices/${gone.deviceId}/revoke`, authed(gone.token, { method: "POST", body: "{}" }));
    await fetch(`${t.companion.url}/v1/me`, authed(gone.token));
    const mismatched = await WsClient.open(t.companion.url);
    mismatched.send({
      t: "connection.hello",
      schemaVersion: 1,
      scope: { product: "omp", environment: "e", principal: "p" },
      authSessionId: gone.deviceId,
      deviceCredential: kept.token,
      want: ["omp.observe"],
    });
    await mismatched.next("connection.error");

    const log = readFileSync(t.companion.paths.logFile, "utf8");
    const refused = log
      .split("\n")
      .filter((line) => line.includes('"request.refused"'))
      .map((line) => {
        const { reason, route, deviceId } = JSON.parse(line) as { reason: string; route: string; deviceId?: string };
        return { reason, route, deviceId };
      });
    expect(refused).toEqual([
      { reason: "no-token", route: "/v1/me", deviceId: undefined },
      { reason: "unknown-token", route: "/v1/hosts", deviceId: undefined },
      { reason: "revoked", route: "/v1/me", deviceId: gone.deviceId },
      { reason: "wrong-device", route: "/v1/ws", deviceId: kept.deviceId },
    ]);
    for (const secret of [forged, kept.token, gone.token]) expect(log).not.toContain(secret);
  });

  test("revoking from the CLI closes the device's open sockets with connection.error revoked", async () => {
    const pairing = await pairDevice(t.companion);
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    const cli = Bun.spawnSync(["bun", "src/cli.ts", "revoke", "--yes", pairing.deviceId], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, OMP_MOBILE_HOME: t.home },
    });
    expect(cli.exitCode).toBe(0);
    const error = await ws.next("connection.error");
    expect(error.code).toBe("revoked");
    expect((await ws.closed).code).toBe(4403);
    expect(ws.invalid).toEqual([]);
  });

  test("terminal routes need the terminal grant", async () => {
    const pairing = await pairDevice(t.companion);
    const file = t.companion.paths.devicesFile;
    const stored = JSON.parse(readFileSync(file, "utf8")) as { devices: { terminalAllowed: boolean }[] };
    stored.devices[0]!.terminalAllowed = false;
    writeFileSync(file, JSON.stringify(stored));
    await expectError(await fetch(`${t.companion.url}/v1/terminals`, authed(pairing.token)), 403, "forbidden");
    const me = (await (await fetch(`${t.companion.url}/v1/me`, authed(pairing.token))).json()) as { grants: unknown };
    expect(me.grants).toEqual({ ompObserve: true, terminal: false });
  });

  test("WebSocket: the first frame must be a valid hello with a matching credential", async () => {
    const pairing = await pairDevice(t.companion);
    const unauthenticatedUpgrade = await fetch(`${t.companion.url}/v1/ws`, authed("x".repeat(43)));
    expect(unauthenticatedUpgrade.status).toBe(401);

    const early = await WsClient.open(t.companion.url);
    early.send({ t: "omp.unsubscribe", clientOperationId: "op", hostGeneration: "g" });
    expect((await early.next("connection.error")).code).toBe("unauthenticated");
    await early.closed;

    const other = await pairDevice(t.companion, "Other");
    const mismatched = await WsClient.open(t.companion.url, pairing.token);
    mismatched.send({
      t: "connection.hello",
      schemaVersion: 1,
      scope: { product: "omp", environment: "e", principal: "p" },
      authSessionId: other.deviceId,
      deviceCredential: other.token,
      want: ["omp.observe"],
    });
    expect((await mismatched.next("connection.error")).code).toBe("unauthenticated");

    // Header-less clients authenticate with the hello frame alone.
    const headerless = await WsClient.open(t.companion.url);
    const ready = await headerless.hello(pairing, ["omp.observe"]);
    expect(ready.grants).toEqual({ ompObserve: true, terminal: false });
    expect(ready.host).toEqual({ available: false, unavailableReason: "unprepared-host" });
    headerless.close();
    expect([...early.invalid, ...mismatched.invalid, ...headerless.invalid]).toEqual([]);
  });

  test("an app on another protocol version is told which side to update, not that its hello is malformed", async () => {
    const pairing = await pairDevice(t.companion);
    const newer = await WsClient.open(t.companion.url);
    // What a later app might send: the number, and a shape this companion has never seen.
    newer.send({ t: "connection.hello", schemaVersion: 2, session: { device: pairing.deviceId, key: pairing.token }, features: ["observe"] });
    const refused = await newer.next("connection.error");
    expect(refused.code).toBe("unsupported-schema");
    expect(refused.detail).toBe("this companion speaks app protocol 1 and the app sent 2: update the companion");
    expect((await newer.closed).code).toBe(4400);

    const garbled = await WsClient.open(t.companion.url);
    garbled.send({ t: "connection.hello", schemaVersion: "two" });
    expect((await garbled.next("connection.error")).code).toBe("invalid-message");

    const log = readFileSync(t.companion.paths.logFile, "utf8");
    expect(log).toContain('"event":"request.refused","reason":"wrong-version","route":"/v1/ws"');
    expect(log).not.toContain(pairing.token);
    expect([...newer.invalid, ...garbled.invalid]).toEqual([]);
  });

  test("a protocol-1 app's frames are accepted as they are, the reply has exactly the protocol-1 fields, and an unknown request key is refused at any depth", async () => {
    const pairing = await pairDevice(t.companion);
    const scope = { product: "omp", environment: t.companion.url, principal: pairing.deviceId };
    const app = await WsClient.open(t.companion.url, pairing.token);
    app.send({ t: "connection.hello", schemaVersion: 1, scope, authSessionId: pairing.deviceId, deviceCredential: pairing.token, want: ["omp.observe", "terminal"] });
    const ready = await app.next("connection.ready");
    // An app built before the tolerant reader rejects a frame over one field it does not know.
    expect(Object.keys(ready).sort()).toEqual(["attachmentId", "capabilities", "grants", "host", "scope", "t"]);
    expect(Object.keys(ready.capabilities).sort()).toEqual([
      "authRequirements", "concurrentClients", "disconnect", "historyScope", "hostGeneration", "interactionRecovery",
      "operations", "product", "protocol", "rendererAvailable", "replay", "schema", "schemaVersion", "submissionGuarantees",
    ]);

    app.send({ t: "omp.subscribe", clientOperationId: "op-top", scope, hostGeneration: "gen-x", priority: "high" });
    expect(await app.next("request.result", (m) => m.clientOperationId === "op-top")).toMatchObject({ outcome: "rejected", code: "invalid-message" });
    app.send({ t: "omp.subscribe", clientOperationId: "op-nested", scope: { ...scope, tenant: "acme" }, hostGeneration: "gen-x" });
    expect(await app.next("request.result", (m) => m.clientOperationId === "op-nested")).toMatchObject({ outcome: "rejected", code: "invalid-message" });
    // The connection survives a refused request: a well-formed one is understood (and turned down for its own reason).
    app.send({ t: "omp.subscribe", clientOperationId: "op-valid", scope, hostGeneration: "gen-x" });
    expect(await app.next("request.result", (m) => m.clientOperationId === "op-valid")).toMatchObject({ outcome: "rejected", code: "stale-generation" });

    const nestedHello = await WsClient.open(t.companion.url, pairing.token);
    nestedHello.send({ t: "connection.hello", schemaVersion: 1, scope: { ...scope, tenant: "acme" }, authSessionId: pairing.deviceId, deviceCredential: pairing.token, want: ["omp.observe"] });
    expect((await nestedHello.next("connection.error")).code).toBe("invalid-message");
    app.close();
    expect([...app.invalid, ...nestedHello.invalid]).toEqual([]);
  });

  test("WebSocket upgrades: a foreign Origin is refused, the socket's own origin is allowed", async () => {
    const pairing = await pairDevice(t.companion);
    await expectError(await fetch(`${t.companion.url}/v1/ws`, { headers: { origin: "https://evil.example" } }), 403, "forbidden");
    await expectError(await fetch(`${t.companion.url}/v1/ws`, { headers: { origin: "null" } }), 403, "forbidden");
    await expect(WsClient.open(t.companion.url, undefined, { origin: "https://evil.example" })).rejects.toThrow();

    // React Native's iOS WebSocket sends the socket URL's own origin.
    const native = await WsClient.open(t.companion.url, undefined, { origin: t.companion.url });
    expect((await native.hello(pairing, ["omp.observe"])).grants.ompObserve).toBe(true);
    native.close();
  });

  test("an Origin added with `serve --allow-origin` is accepted for upgrades; others stay refused", async () => {
    const pairing = await pairDevice(t.companion);
    const proxied = "https://mac.tailnet.ts.net";
    await expectError(await fetch(`${t.companion.url}/v1/ws`, { headers: { origin: proxied } }), 403, "forbidden");

    // Read per upgrade, so a running server picks up the change.
    saveConfig(t.companion.paths.configFile, addAllowedOrigin(loadConfig(t.companion.paths.configFile), `${proxied}/any/path`).config);
    expect(loadConfig(t.companion.paths.configFile).allowedOrigins).toEqual([proxied]);
    const viaProxy = await WsClient.open(t.companion.url, undefined, { origin: proxied });
    expect((await viaProxy.hello(pairing, ["omp.observe"])).grants.ompObserve).toBe(true);
    viaProxy.close();
    await expectError(await fetch(`${t.companion.url}/v1/ws`, { headers: { origin: "https://mac.tailnet.ts.net:8443" } }), 403, "forbidden");
    await expectError(await fetch(`${t.companion.url}/v1/ws`, { headers: { origin: "http://mac.tailnet.ts.net" } }), 403, "forbidden");
  });

  test("WebSocket before hello: oversized frames close the socket; beyond 16 waiting sockets the oldest is closed", async () => {
    const big = await WsClient.open(t.companion.url);
    big.send({ t: "connection.hello", pad: "x".repeat(64 * 1024) });
    expect((await big.next("connection.error")).code).toBe("invalid-message");
    expect((await big.closed).code).toBe(1009);

    const waiting: WsClient[] = [];
    for (let i = 0; i < 16; i++) waiting.push(await WsClient.open(t.companion.url));
    const newest = await WsClient.open(t.companion.url);
    expect((await waiting[0]!.closed).code).toBe(4408);
    // The rest (and the newcomer) still get their full hello window.
    const pairing = await pairDevice(t.companion);
    expect((await newest.hello(pairing, ["omp.observe"])).t).toBe("connection.ready");
    expect((await waiting[1]!.hello(pairing, ["omp.observe"])).t).toBe("connection.ready");
    for (const ws of [...waiting, newest]) ws.close();
  });
});
