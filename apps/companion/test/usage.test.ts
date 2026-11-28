import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageResponse } from "@omp-mobile/contracts";
import { companionCapabilities } from "../src/capabilities";
import { defaultConfig, resolveOmpProfile } from "../src/config";
import { UsageAdapter, UsageError, USAGE_STDERR_LIMIT, USAGE_STDOUT_LIMIT, projectUsageSnapshot, type UsageCommandRunner, type UsageProcess } from "../src/usage";
import { authed, pairDevice, startTestCompanion, WsClient, type TestCompanion } from "./helpers";

const epoch = Date.parse("2026-10-30T12:00:00.000Z");
function limit(overrides: Record<string, unknown> = {}) {
  return { id: "weekly", label: "Weekly", scope: { provider: "synthetic" }, window: { id: "7d", label: "7 Day", resetsAt: epoch + 86_400_000 }, amount: { unit: "percent", usedFraction: 0.2 }, ...overrides };
}
function report(metadata: Record<string, unknown> = {}, limits: unknown[] = [limit()]) {
  return { provider: "synthetic", fetchedAt: epoch - 400_000, metadata, limits };
}
function snapshot(reports: unknown[] = [report()]) {
  return { generatedAt: epoch, reports, accountsWithoutUsage: [], disabledCredentials: [], capacity: {} };
}
function stream(chunks: Uint8Array[] = [], close = true): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); if (close) controller.close(); } });
}
function completed(value: unknown = snapshot(), stderr = "", exitCode = 0): UsageProcess {
  return { stdout: stream([new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value))]), stderr: stream([new TextEncoder().encode(stderr)]), exited: Promise.resolve(exitCode), kill() {} };
}
function pending(stdout = stream([], false), stderr = stream([], false)) {
  const exited = Promise.withResolvers<number>();
  let killed = false;
  let reaped = false;
  const child: UsageProcess = {
    stdout, stderr,
    exited: exited.promise.then((code) => { reaped = true; return code; }),
    kill() { killed = true; exited.resolve(137); },
  };
  return { child, exit: exited.resolve, killed: () => killed, reaped: () => reaped };
}

const adapters: UsageAdapter[] = [];
const homes: string[] = [];
const servers: TestCompanion[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.dispose()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function adapter(runner: UsageCommandRunner, extra: Partial<ConstructorParameters<typeof UsageAdapter>[0]> = {}) {
  const current = new UsageAdapter({ config: defaultConfig, env: {}, runner, ...extra });
  adapters.push(current);
  return current;
}

describe("usage projection", () => {
  test("preserves OMP text-mode base labels, plan and provider observation time", () => {
    const body = projectUsageSnapshot(snapshot([
      report({ email: "Reader+Case@example.test", accountId: "opaque-private-account", planType: "Pro" }),
      report({ accountId: "Synthetic account name" }),
      report(),
      report({ projectId: "never-forward-project" }),
    ]), epoch);
    expect(UsageResponse.safeParse(body).success).toBe(true);
    const accounts = body.sources[0]!.accounts;
    expect(accounts.map((account) => account.label)).toEqual(["Reader+Case@example.test", "Synthetic account name", "account 3", "account 4"]);
    expect(accounts[0]!.plan).toBe("Pro");
    expect(accounts[0]!.fetchedAt).toBe(new Date(epoch - 400_000).toISOString());
    expect(accounts[2]!.plan).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("never-forward-project");
  });

  test("IDs are stable truncated SHA256 across adapters/reordering and distinguish same-email orgs", () => {
    const a = report({ email: "synthetic@example.test", orgId: "private-org-a" });
    const b = report({ email: "synthetic@example.test", orgId: "private-org-b" });
    const first = projectUsageSnapshot(snapshot([a, b]), epoch).sources[0]!.accounts;
    const next = projectUsageSnapshot(snapshot([b, a]), epoch + 1).sources[0]!.accounts;
    expect(first[0]!.id).toMatch(/^[a-f0-9]{24}$/);
    expect(first[0]!.id).toBe(next[1]!.id);
    expect(first[1]!.id).toBe(next[0]!.id);
    expect(first[0]!.id).not.toBe(first[1]!.id);
    expect(projectUsageSnapshot(snapshot([report(), report()]), epoch).sources[0]!.accounts).toHaveLength(2);
  });

  test("projects partial, unavailable, disabled and empty-limit accounts without a provider-wide merge", () => {
    const raw = {
      ...snapshot([report({ email: "healthy@example.test" }), report({ email: "no-quota@example.test" }, [])]),
      accountsWithoutUsage: [{ provider: "synthetic", type: "oauth", email: "missing@example.test" }, { provider: "synthetic", type: "oauth", email: "healthy@example.test" }],
      disabledCredentials: [{ provider: "synthetic", type: "oauth", id: 818181, email: "disabled@example.test", cause: "oauth failure with a SECRET" }],
    };
    const accounts = projectUsageSnapshot(raw, epoch).sources[0]!.accounts;
    expect(accounts).toHaveLength(4);
    expect(accounts.map((account) => account.availability)).toEqual(["available", "available", "unavailable", "disabled"]);
    expect(accounts[1]!.notices).toContain("This provider does not report remaining capacity");
    expect(accounts[2]!.fetchedAt).toBeUndefined();
    expect(accounts[3]!.fetchedAt).toBeUndefined();
    expect(JSON.stringify(accounts)).not.toContain("SECRET");
    expect(JSON.stringify(accounts)).not.toContain("818181");
  });

  test("preserves OMP capacity numbers and collapses only true shared routing copies", () => {
    const shared = (modelId: string) => limit({ id: `routing:${modelId}`, scope: { provider: "synthetic", modelId, sharedGroup: "private-shared-pool" } });
    const raw = {
      ...snapshot([report({ email: "shared@example.test" }, [shared("one"), shared("two"), limit({ scope: { provider: "synthetic", tier: "independent" } })])]),
      capacity: { synthetic: [{ window: "7d", meter: "Shared", accounts: 8, usedAccounts: 4.4, remainingAccounts: 3.6 }] },
    };
    const source = projectUsageSnapshot(raw, epoch).sources[0]!;
    expect(source.accounts[0]!.meters).toHaveLength(2);
    expect(source.accounts[0]!.meters[0]!.sharedGroup).toMatch(/^[a-f0-9]{24}$/);
    expect(source.capacity[0]).toMatchObject({ accountCount: 8, usedAccountEquivalents: 4.4, remainingAccountEquivalents: 3.6, label: "7d · Shared" });
    expect(JSON.stringify(source)).not.toContain("private-shared-pool");
  });

  test("allowlisted projection removes private strings outside the intentional account label", () => {
    const raw = snapshot([report({
      email: "visible@example.test", accountId: "ACCOUNT_SENTINEL", orgId: "ORG_SENTINEL", orgName: "ORG_NAME_SENTINEL", projectId: "PROJECT_SENTINEL", enterpriseUrl: "https://enterprise.example.test", credentialId: "CREDENTIAL_SENTINEL", nested: { token: "TOKEN_SENTINEL" }, planType: "ORG_SENTINEL plan",
    }, [limit({
      id: "ACCOUNT_SENTINEL:limit", label: "PROJECT_SENTINEL meter", window: { id: "private", label: "https://enterprise.example.test", resetLabel: "regen ORG_SENTINEL", resetsAt: epoch + 1 },
      scope: { provider: "synthetic", sharedGroup: "CREDENTIAL_SENTINEL" },
      amount: { unit: "usd", used: 4, raw: "TOKEN_SENTINEL" }, notes: ["Observed spend only", "usage for visible@example.test", "ORG_NAME_SENTINEL", "TOKEN_SENTINEL"], raw: { secret: "NEVER_RAW" },
    })])]);
    const body = projectUsageSnapshot(raw, epoch);
    const wire = JSON.stringify(body);
    expect(body.sources[0]!.accounts[0]!.label).toBe("visible@example.test");
    expect(body.sources[0]!.accounts[0]!.plan).toBeUndefined();
    expect(body.sources[0]!.accounts[0]!.meters[0]!.notices).toContain("Observed spend only");
    for (const sentinel of ["ACCOUNT_SENTINEL", "ORG_SENTINEL", "ORG_NAME_SENTINEL", "PROJECT_SENTINEL", "CREDENTIAL_SENTINEL", "TOKEN_SENTINEL", "enterprise.example.test", "NEVER_RAW"]) expect(wire).not.toContain(sentinel);
    expect(wire.match(/visible@example.test/g)).toHaveLength(1);
  });

  test("keeps overage, unknown amounts, regeneration and additive optional upstream fields", () => {
    const raw = { ...snapshot([report({ futureOptional: { anything: true } }, [limit({ amount: { unit: "percent", usedFraction: 1.2, remaining: -20 }, window: { id: "rolling", label: "Rolling", resetLabel: "regen", resetsAt: epoch } }), limit({ id: "unknown", amount: { unit: "unknown" }, window: undefined })])]), futureField: true };
    const meters = projectUsageSnapshot(raw, epoch).sources[0]!.accounts[0]!.meters;
    expect(meters[0]).toMatchObject({ amount: { usedFraction: 1.2, remaining: -20 }, status: "exhausted", window: { resetLabel: "regen" } });
    expect(meters[1]!.amount).toEqual({ unit: "unknown" });
    expect(meters[1]!.window).toBeUndefined();
    expect(projectUsageSnapshot(snapshot([]), epoch).sources).toEqual([]);
  });

  test("status derivation follows OMP fraction precedence, including percent-unit amounts", () => {
    const meters = projectUsageSnapshot(snapshot([report({}, [
      limit({ id: "explicit", amount: { unit: "percent", usedFraction: 0.1, used: 100, limit: 100, remainingFraction: 0 } }),
      limit({ id: "ratio", amount: { unit: "requests", used: 90, limit: 100, remainingFraction: 1 } }),
      limit({ id: "percent", amount: { unit: "percent", used: 100, remainingFraction: 1 } }),
    ])]), epoch).sources[0]!.accounts[0]!.meters;
    expect(meters.map((meter) => meter.status)).toEqual(["ok", "warning", "exhausted"]);
  });

  test("history, malformed required structure, nonfinite amounts and invalid timestamps fail safely", () => {
    for (const raw of [
      { generatedAt: epoch, sinceMs: epoch, entries: [] },
      { ...snapshot(), reports: "not-reports" },
      snapshot([report({}, [limit({ amount: { unit: "percent", usedFraction: Infinity } })])]),
      snapshot([{ ...report(), fetchedAt: 1e30 }]),
    ]) {
      expect(() => projectUsageSnapshot(raw, epoch)).toThrow(UsageError);
      try { projectUsageSnapshot(raw, epoch); } catch (error) { expect(error).toMatchObject({ code: "internal", reason: "invalid-output" }); }
    }
  });
});

describe("usage command lifecycle", () => {
  test("extracts only profile, inherits/overlays env and invokes argv without shell/session flags", async () => {
    const config = defaultConfig();
    config.launch = { ...config.launch, ompPath: "/synthetic/omp", extraArgs: ["--resume", "private-session", "--profile=work", "--trusted-extension", "private-extension"], env: { FROM_CONFIG: "yes", OMP_PROFILE: "overlay" } };
    let called = false;
    const current = adapter((argv, options) => {
      called = true;
      expect(argv).toEqual(["/synthetic/omp", "usage", "--json"]);
      expect(options.cwd).toBe("/synthetic/home");
      expect(options.env).toEqual({ OMP_PROFILE: "work", PI_PROFILE: "inherited-pi", PI_CODING_AGENT_DIR: "relative-dir", INHERITED: "yes", FROM_CONFIG: "yes" });
      return completed();
    }, { config: () => config, env: { OMP_PROFILE: "inherited", PI_PROFILE: "inherited-pi", PI_CODING_AGENT_DIR: "relative-dir", INHERITED: "yes" }, cwd: "/synthetic/home" });
    await current.read();
    expect(called).toBe(true);
    expect(resolveOmpProfile({ PI_PROFILE: "fallback" }, [])).toBe("fallback");
    expect(resolveOmpProfile({ OMP_PROFILE: " env " }, ["--profile", " default "])).toBe("default");
  });

  test("all concurrent reads share one child; successful cache expires after 30 seconds", async () => {
    let now = epoch;
    let calls = 0;
    const child = pending(stream([new TextEncoder().encode(JSON.stringify(snapshot()))]), stream());
    const current = adapter(() => { calls++; return calls === 1 ? child.child : completed(); }, { now: () => now });
    const first = current.read();
    const second = current.read();
    child.exit(0);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(calls).toBe(1);
    now += 29_999;
    expect(await current.read()).toEqual(a);
    expect(calls).toBe(1);
    now += 1;
    expect((await current.read()).cachedAt).toBe(new Date(now).toISOString());
    expect(calls).toBe(2);
    expect(a.cacheExpiresAt).toBe(new Date(epoch + 30_000).toISOString());
  });

  test("changing executable/profile/environment discards cached data", async () => {
    const config = defaultConfig();
    let calls = 0;
    const current = adapter(() => { calls++; return completed(); }, { config: () => config });
    await current.read();
    config.launch.extraArgs = ["--profile", "new-profile"];
    await current.read();
    config.launch.env.NEW_ENV = "new-value";
    await current.read();
    config.launch.ompPath = "new-omp";
    await current.read();
    expect(calls).toBe(4);
  });

  test("failed refresh never returns expired cache and releases single-flight for retry", async () => {
    let now = epoch;
    let calls = 0;
    const current = adapter(() => { calls++; return calls === 2 ? completed("not JSON SECRET", "stderr SECRET") : completed(); }, { now: () => now });
    await current.read();
    now += 30_000;
    await expect(current.read()).rejects.toMatchObject({ code: "internal", reason: "invalid-output" });
    await expect(current.read()).resolves.toMatchObject({ cachedAt: new Date(now).toISOString() });
    expect(calls).toBe(3);
  });

  test("configuration changes cancel and reap the old flight before acquiring the new profile", async () => {
    const config = defaultConfig();
    const child = pending();
    let calls = 0;
    const current = adapter(() => ++calls === 1 ? child.child : completed(), { config: () => config });
    const oldRead = current.read();
    // Bun's rejects matcher unwraps eagerly; attach a native handler before triggering cancellation.
    const oldOutcome = oldRead.catch((error: unknown) => error);
    config.launch.extraArgs = ["--profile", "replacement"];
    await current.read();
    expect(await oldOutcome).toMatchObject({ code: "usage-unavailable", reason: "configuration-changed" });
    expect(child.killed()).toBe(true);
    expect(child.reaped()).toBe(true);
    expect(calls).toBe(2);
  });

  test("invalid UTF-8 is incompatible output rather than an empty or unavailable account", async () => {
    const current = adapter(() => ({ stdout: stream([new Uint8Array([0xff])]), stderr: stream(), exited: Promise.resolve(0), kill() {} }));
    await expect(current.read()).rejects.toMatchObject({ code: "internal", reason: "invalid-output" });
  });

  test("missing/unlaunchable binary and nonzero exit have safe distinct reasons", async () => {
    const missing = adapter(() => { throw new Error("binary path PRIVATE and token SECRET"); });
    await expect(missing.read()).rejects.toMatchObject({ code: "usage-unavailable", reason: "executable-unavailable" });
    const failed = adapter(() => completed("PRIVATE stdout", "PRIVATE stderr", 1));
    try { await failed.read(); } catch (error) {
      expect(error).toMatchObject({ code: "usage-unavailable", reason: "command-failed" });
      expect(String(error)).not.toContain("PRIVATE");
    }
  });

  test("deadline kills/reaps its child, settles every waiter and permits a later read", async () => {
    const child = pending();
    let calls = 0;
    const current = adapter(() => ++calls === 1 ? child.child : completed(), { timeoutMs: 5 });
    const results = await Promise.allSettled([current.read(), current.read()]);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "usage-timeout", reason: "timeout" } });
    expect(child.killed()).toBe(true);
    expect(child.reaped()).toBe(true);
    await current.read();
    expect(calls).toBe(2);
  });

  test("stdout and stderr have independent byte bounds and overflow kills/reaps", async () => {
    for (const channel of ["stdout", "stderr"] as const) {
      const bytes = new Uint8Array((channel === "stdout" ? USAGE_STDOUT_LIMIT : USAGE_STDERR_LIMIT) + 1);
      const child = pending(channel === "stdout" ? stream([bytes], false) : stream([], false), channel === "stderr" ? stream([bytes], false) : stream([], false));
      const current = adapter(() => child.child);
      await expect(current.read()).rejects.toMatchObject({ code: "internal", reason: "output-limit" });
      expect(child.killed()).toBe(true);
      expect(child.reaped()).toBe(true);
    }
  });

  test("dispose cancels and reaps an outstanding child and refuses future reads", async () => {
    const child = pending();
    const current = adapter(() => child.child);
    const read = current.read();
    const outcome = read.catch((error: unknown) => error);
    await current.dispose();
    expect(await outcome).toMatchObject({ code: "usage-unavailable", reason: "disposed" });
    expect(child.killed()).toBe(true);
    expect(child.reaped()).toBe(true);
    await expect(current.read()).rejects.toMatchObject({ reason: "disposed" });
  });

  test("explicit development fixture uses the same projection and is ignored in production", async () => {
    const home = mkdtempSync("/tmp/ompm-usage-fixture-");
    homes.push(home);
    const fixture = join(home, "synthetic.json");
    mkdirSync(home, { recursive: true });
    writeFileSync(fixture, JSON.stringify(snapshot([report({ email: "fixture@example.test" })])));
    let calls = 0;
    const runner: UsageCommandRunner = () => { calls++; return completed(snapshot([])); };
    const dev = adapter(runner, { env: { NODE_ENV: "development", OMP_MOBILE_USAGE_FIXTURE: fixture } });
    expect((await dev.read()).sources[0]!.accounts[0]!.label).toBe("fixture@example.test");
    expect(calls).toBe(0);
    const production = adapter(runner, { env: { NODE_ENV: "production", OMP_MOBILE_USAGE_FIXTURE: fixture } });
    expect((await production.read()).sources).toEqual([]);
    expect(calls).toBe(1);
  });
});

describe("usage route and capability", () => {
  test("advertises companion ownership without a live host", () => {
    expect(companionCapabilities(null).operations.find((operation) => operation.id === "usage.read")).toEqual({ id: "usage.read", support: "supported" });
  });

  test("requires pairing but neither host nor terminal grant, validates response and disables HTTP caching", async () => {
    let calls = 0;
    const server = await startTestCompanion({ usageRunner: () => { calls++; return completed(); }, usageEnv: {} });
    servers.push(server);
    const unauthenticated = await fetch(`${server.companion.url}/v1/usage`);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
    expect(calls).toBe(0);
    const device = await pairDevice(server.companion);
    const stored = JSON.parse(readFileSync(server.companion.paths.devicesFile, "utf8")) as { devices: { terminalAllowed: boolean }[] };
    stored.devices[0]!.terminalAllowed = false;
    writeFileSync(server.companion.paths.devicesFile, JSON.stringify(stored));
    const ws = await WsClient.open(server.companion.url);
    const ready = await ws.hello(device, ["omp.observe"]);
    expect(ready.capabilities.operations.find((operation) => operation.id === "usage.read")?.support).toBe("supported");
    expect(ready.grants.terminal).toBe(false);
    ws.close();
    const response = await fetch(`${server.companion.url}/v1/usage`, authed(device.token));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(UsageResponse.safeParse(await response.json()).success).toBe(true);
    expect(server.companion.hosts.list()).toHaveLength(0);
    expect(calls).toBe(1);
  });

  test("usage outlives Bun's default HTTP idle deadline and returns its bounded timeout before retry", async () => {
    const child = pending();
    let calls = 0;
    const server = await startTestCompanion({ usageRunner: () => ++calls === 1 ? child.child : completed(), usageEnv: {} });
    servers.push(server);
    const device = await pairDevice(server.companion);
    const response = await fetch(`${server.companion.url}/v1/usage`, authed(device.token));
    expect(response.status).toBe(504);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: { code: "usage-timeout", reason: "timeout" } });
    expect(child.killed()).toBe(true);
    expect(child.reaped()).toBe(true);
    const retry = await fetch(`${server.companion.url}/v1/usage`, authed(device.token));
    expect(retry.status).toBe(200);
    expect(UsageResponse.safeParse(await retry.json()).success).toBe(true);
    expect(calls).toBe(2);
  }, 40_000);

  test("HTTP command failure contains neither stdout nor stderr", async () => {
    const server = await startTestCompanion({ usageRunner: () => completed("PRIVATE_STDOUT", "PRIVATE_STDERR", 1), usageEnv: {} });
    servers.push(server);
    const device = await pairDevice(server.companion);
    const response = await fetch(`${server.companion.url}/v1/usage`, authed(device.token));
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toContain("usage-unavailable");
    expect(body).toContain("command-failed");
    expect(body).not.toContain("PRIVATE");
    expect(readFileSync(server.companion.paths.logFile, "utf8")).not.toContain("PRIVATE");
  });
});
