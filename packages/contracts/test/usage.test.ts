import { describe, expect, test } from "bun:test";
import { CompanionRoutes, HttpError, HttpErrorStatus, KnownCapabilityIds, UsageResponse } from "../src";

const snapshot = (): UsageResponse => ({
  generatedAt: "2026-10-30T12:00:00.000Z", cachedAt: "2026-10-30T12:00:01.000Z", cacheExpiresAt: "2026-10-30T12:00:31.000Z",
  sources: [{ id: "synthetic", label: "Synthetic provider", capacity: [{ id: "weekly", label: "Weekly", windowLabel: "Weekly", accountCount: 2, usedAccountEquivalents: 0.7, remainingAccountEquivalents: 1.3 }], accounts: [{ id: "opaque", label: "reader@example.test", availability: "available" as const, notices: [], meters: [{ id: "meter", label: "Weekly", amount: { unit: "percent" as const, usedFraction: 1.2, remaining: -20 }, status: "exhausted" as const, notices: [] }] }] }],
});

describe("neutral usage wire", () => {
  test("preserves overage, absent amounts, optional reset and explicit account-equivalents", () => {
    expect(UsageResponse.parse(snapshot())).toEqual(snapshot());
    const missing = snapshot();
    missing.sources[0]!.accounts[0]!.meters[0]!.amount = { unit: "unknown" };
    expect(UsageResponse.safeParse(missing).success).toBe(true);
    expect(UsageResponse.safeParse({ ...snapshot(), sources: [] }).success).toBe(true);
  });

  test("all object levels are strict and numbers are finite", () => {
    const bodies: unknown[] = [
      { ...snapshot(), metadata: {} },
      { ...snapshot(), generatedAt: 123 },
      { ...snapshot(), sources: [{ ...snapshot().sources[0], raw: {} }] },
    ];
    for (const body of bodies) expect(UsageResponse.safeParse(body).success).toBe(false);
    for (const path of ["account", "meter", "amount", "window", "capacity"] as const) {
      const body = snapshot();
      const source = body.sources[0]!;
      const account = source.accounts[0]!;
      const meter = account.meters[0]!;
      const target = path === "account" ? account : path === "meter" ? meter : path === "amount" ? meter.amount : path === "capacity" ? source.capacity[0]! : (meter.window = { label: "Weekly" });
      Object.assign(target, { metadata: "private" });
      expect(UsageResponse.safeParse(body).success).toBe(false);
    }
    for (const value of [NaN, Infinity, -Infinity]) {
      const body = snapshot();
      body.sources[0]!.accounts[0]!.meters[0]!.amount.usedFraction = value;
      expect(UsageResponse.safeParse(body).success).toBe(false);
    }
  });

  test("duplicate IDs are rejected at every scoped list", () => {
    for (const target of ["source", "account", "meter", "capacity"] as const) {
      const body = snapshot();
      const source = body.sources[0]!;
      if (target === "source") body.sources.push(source);
      else if (target === "account") source.accounts.push(source.accounts[0]!);
      else if (target === "meter") source.accounts[0]!.meters.push(source.accounts[0]!.meters[0]!);
      else source.capacity.push(source.capacity[0]!);
      expect(UsageResponse.safeParse(body).success).toBe(false);
    }
  });

  test("display bounds and account counts reject malformed wire data", () => {
    const body = snapshot();
    body.sources[0]!.accounts[0]!.label = "x".repeat(513);
    expect(UsageResponse.safeParse(body).success).toBe(false);
    body.sources[0]!.accounts[0]!.label = "account";
    body.sources[0]!.capacity[0]!.accountCount = 1.5;
    expect(UsageResponse.safeParse(body).success).toBe(false);
  });

  test("route, capability and isolated error codes are exported", () => {
    expect(CompanionRoutes.usage).toBe("/v1/usage");
    expect(KnownCapabilityIds.usageRead).toBe("usage.read");
    expect(HttpErrorStatus["usage-unavailable"]).toBe(503);
    expect(HttpErrorStatus["usage-timeout"]).toBe(504);
    for (const code of ["usage-unavailable", "usage-timeout"]) expect(HttpError.safeParse({ error: { code, detail: "safe", reason: "timeout" } }).success).toBe(true);
  });
});
