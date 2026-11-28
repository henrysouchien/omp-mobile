import { describe, expect, test } from "bun:test";
import type { UsageCapacity, UsageMeter, UsageResponse } from "@omp-mobile/contracts";
import {
  companionSupport,
  presentUsageMeter,
  PROTOCOL_MISMATCH,
  usageAgeText,
  usageCapacityText,
} from "../src";
import { BASE, connected, harness, TOKEN } from "./fakes";

const now = Date.parse("2026-10-30T12:00:00.000Z");

function meter(amount: UsageMeter["amount"], overrides: Partial<UsageMeter> = {}): UsageMeter {
  return { id: "meter-1", label: "Weekly", amount, status: "ok", notices: [], ...overrides };
}

const response: UsageResponse = {
  generatedAt: "2026-10-30T11:59:00.000Z",
  cachedAt: "2026-10-30T12:00:00.000Z",
  cacheExpiresAt: "2026-10-30T12:00:30.000Z",
  sources: [{
    id: "synthetic",
    label: "Synthetic provider",
    capacity: [],
    accounts: [{
      id: "opaque-account-1",
      label: "Example account",
      availability: "available",
      fetchedAt: "2026-10-30T11:55:00.000Z",
      notices: [],
      meters: [meter({ unit: "percent", used: 25 })],
    }],
  }],
};

describe("usage.read", () => {
  test("uses authenticated GET and leaves global state unchanged", async () => {
    const h = await connected({ terminalGrant: false });
    h.fetch.route("GET /v1/usage", { status: 200, body: response });
    const before = h.client.store.getState();
    await expect(h.client.usage.read()).resolves.toEqual(response);
    const call = h.fetch.calls.at(-1)!;
    expect(call.url).toBe(`${BASE}/v1/usage`);
    expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h.client.store.getState()).toBe(before);
  });

  test("waits past the shared 15 s deadline for the companion's 30 s usage-timeout response", async () => {
    const h = harness();
    await h.client.pair(BASE, "ABCD-1234", "iPhone");
    let signal: AbortSignal | undefined;
    h.services.fetch = async (_url, init) => {
      signal = init?.signal;
      return new Promise((resolve) => {
        h.timers.setTimeout(() => resolve({
          status: 504,
          ok: false,
          text: async () => JSON.stringify({
            error: { code: "usage-timeout", reason: "deadline", detail: "Checking usage took too long" },
          }),
        }), 30_000);
      });
    };
    const request = h.client.usage.read();
    expect(h.timers.delays).toContain(40_000);
    h.timers.advance(15_000);
    expect(signal?.aborted).toBe(false);
    h.timers.advance(15_000);
    await expect(request).rejects.toMatchObject({
      status: 504,
      code: "usage-timeout",
      reason: "deadline",
    });
    expect(signal?.aborted).toBe(false);
    expect(h.timers.pending.size).toBe(0);
  });

  test("empty sources are a valid successful snapshot", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/usage", { status: 200, body: { ...response, sources: [] } });
    await expect(h.client.usage.read()).resolves.toEqual({ ...response, sources: [] });
  });

  test("reads past an unknown field, a value it cannot use and a repeated id; a body without its required parts is a mismatch", async () => {
    const h = await connected();
    const source = response.sources[0]!;
    const account = source.accounts[0]!;
    const bare = meter({ unit: "percent" });
    const tolerated: [unknown, unknown][] = [
      [{ ...response, metadata: {} }, response],
      [
        { ...response, sources: [{ ...source, accounts: [{ ...account, meters: [{ ...bare, amount: { unit: "percent", used: "25" } }] }] }] },
        { ...response, sources: [{ ...source, accounts: [{ ...account, meters: [bare] }] }] },
      ],
      [{ ...response, sources: [source, source] }, response],
    ];
    for (const [body, read] of tolerated) {
      h.fetch.route("GET /v1/usage", { status: 200, body });
      expect(await h.client.usage.read()).toEqual(read as never);
    }
    h.fetch.route("GET /v1/usage", { status: 200, body: { sources: [] } });
    await expect(h.client.usage.read()).rejects.toMatchObject({ code: PROTOCOL_MISMATCH });
  });

  test("401 follows the existing revocation flow", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/usage", { status: 401, body: { error: { code: "revoked", detail: "device revoked" } } });
    await expect(h.client.usage.read()).rejects.toMatchObject({ code: "revoked" });
    expect(h.client.store.getState().connection).toEqual({ kind: "revoked" });
    expect(h.ws.readyState).toBe(3);
  });

  test.each([
    [503, "usage-unavailable", "missing-executable"],
    [504, "usage-timeout", "deadline"],
  ] as const)("preserves safe usage error %s %s", async (status, code, reason) => {
    const h = await connected();
    h.fetch.route("GET /v1/usage", { status, body: { error: { code, reason, detail: "Usage is unavailable on this Mac" } } });
    await expect(h.client.usage.read()).rejects.toMatchObject({ status, code, reason });
  });

  test("requires pairing and old companions remain unsupported without a new store", async () => {
    const unpaired = harness();
    await unpaired.client.ready;
    await expect(unpaired.client.usage.read()).rejects.toMatchObject({ code: "client.unpaired" });
    const h = await connected();
    expect(companionSupport(h.client.store.getState().connection, "usage.read")).toEqual({
      support: "unsupported",
      reason: "usage.read is not advertised by the companion",
    });
    expect(h.fetch.count("GET /v1/usage")).toBe(0);
  });
});

describe("presentUsageMeter", () => {
  test("derives remaining capacity from percentage used and rounds separately from fill", () => {
    const row = presentUsageMeter(meter({ unit: "percent", used: 12.34 }), now);
    expect(row.valueText).toBe("87.7% left");
    expect(row.fillFraction).toBeCloseTo(0.8766);
    expect(row.detailText).toContain("12.3% used");
    expect(row.tone).toBe("ok");
  });

  test("follows OMP used fraction, used/limit, percent used, remaining fraction precedence", () => {
    expect(presentUsageMeter(meter({ unit: "percent", usedFraction: 0.2, used: 70, limit: 100, remainingFraction: 0.1 }), now).fillFraction).toBeCloseTo(0.8);
    expect(presentUsageMeter(meter({ unit: "percent", used: 30, limit: 60, remainingFraction: 0.1 }), now).fillFraction).toBe(0.5);
    expect(presentUsageMeter(meter({ unit: "percent", used: 30, remainingFraction: 0.1 }), now).fillFraction).toBeCloseTo(0.7);
    expect(presentUsageMeter(meter({ unit: "tokens", remainingFraction: 0.4 }), now).fillFraction).toBe(0.4);
  });

  test("derives remaining-only ratios and formats USD without pretending it is billing analytics", () => {
    const row = presentUsageMeter(meter({ unit: "usd", limit: 10, remaining: 3.25 }), now);
    expect(row.valueText).toBe("32.5% left");
    expect(row.detailText).toContain("$10.00 limit");
    expect(row.detailText).toContain("$3.25 left");
    expect(presentUsageMeter(meter({ unit: "percent", remaining: 45 }), now).valueText).toBe("45% left");
  });

  test("never invents full capacity or divides by zero", () => {
    const absent = presentUsageMeter(meter({ unit: "requests" }, { status: "unknown" }), now);
    expect(absent.valueText).toBe("Remaining not reported");
    expect(absent.fillFraction).toBeUndefined();
    expect(absent.tone).toBe("neutral");
    const zero = presentUsageMeter(meter({ unit: "requests", used: 0, limit: 0 }), now);
    expect(zero.valueText).toBe("Remaining not reported");
    expect(zero.fillFraction).toBeUndefined();
    expect(zero.detailText).toContain("0 requests of 0 requests used");
  });

  test("remaining without a limit is an amount, not an invented ratio", () => {
    const row = presentUsageMeter(meter({ unit: "credits", remaining: 12.5 }), now);
    expect(row.valueText).toBe("12.5 credits left");
    expect(row.fillFraction).toBeUndefined();
  });

  test("zero reported remaining amount is exhausted without inventing a ratio", () => {
    const row = presentUsageMeter(meter({ unit: "credits", remaining: 0 }), now);
    expect(row.valueText).toBe("0 credits left");
    expect(row.fillFraction).toBeUndefined();
    expect(row.tone).toBe("exhausted");
    expect(row.detailText).toContain("Exhausted");
    expect(row.detailText).not.toContain("Available");
    expect(row.accessibilityLabel).toContain("Exhausted");
  });

  test.each(["tokens", "requests", "credits", "minutes", "bytes"] as const)("keeps explicit %s units", (unit) => {
    const row = presentUsageMeter(meter({ unit, used: 2_000 }), now);
    expect(row.detailText).toContain(`2,000 ${unit} used`);
    expect(row.fillFraction).toBeUndefined();
  });

  test("unknown units and nonfinite values do not become a percentage", () => {
    const unknown = presentUsageMeter(meter({ unit: "unknown", used: 4 }), now);
    expect(unknown.valueText).toBe("Remaining not reported");
    expect(unknown.detailText).toContain("4 units (unit not reported) used");
    const invalid = presentUsageMeter(meter({ unit: "tokens", usedFraction: Infinity, used: NaN }), now);
    expect(invalid.fillFraction).toBeUndefined();
    expect(invalid.accessibilityLabel).not.toMatch(/NaN|Infinity/);
  });

  test("preserves overage and negative amounts while clamping only the drawing", () => {
    const row = presentUsageMeter(meter({ unit: "usd", used: 12, limit: 10, remaining: -2 }), now);
    expect(row.valueText).toBe("-20% left");
    expect(row.detailText).toContain("$12.00 of $10.00 used");
    expect(row.detailText).toContain("-$2.00 left");
    expect(row.detailText).toContain("Exhausted");
    expect(row.fillFraction).toBe(0);
    expect(row.tone).toBe("exhausted");
    const aboveFull = presentUsageMeter(meter({ unit: "credits", remainingFraction: 1.2 }), now);
    expect(aboveFull.valueText).toBe("120% left");
    expect(aboveFull.fillFraction).toBe(1);
  });

  test("large finite fractions never overflow into nonfinite display text", () => {
    const row = presentUsageMeter(meter({ unit: "credits", remainingFraction: Number.MAX_VALUE }), now);
    expect(row.valueText).not.toMatch(/Infinity|∞|NaN/);
    expect(row.fillFraction).toBe(1);
  });

  test("conveys warning and exhaustion with text as well as color", () => {
    const warning = presentUsageMeter(meter({ unit: "percent", used: 80 }, { status: "warning" }), now);
    expect(warning.tone).toBe("warning");
    expect(warning.detailText).toContain("Low capacity");
    expect(warning.accessibilityLabel).toContain("Low capacity");
    const exhausted = presentUsageMeter(meter({ unit: "percent", used: 10 }, { status: "exhausted" }), now);
    expect(exhausted.detailText).toContain("Exhausted");
  });

  test("shows reset countdown without duration, with exact local time in accessibility", () => {
    const resetAt = "2026-10-30T14:13:00.000Z";
    const row = presentUsageMeter(meter({ unit: "percent", used: 25 }, { window: { label: "Five hour", resetsAt: resetAt } }), now);
    expect(row.resetText).toBe("Resets in 2h 13m");
    expect(row.accessibilityLabel).toContain("2026");
    expect(row.accessibilityLabel).toContain("Five hour");
    expect(row.accessibilityLabel).toContain(new Date(resetAt).toLocaleString(undefined, {
      year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
    }));
  });

  test("retains regeneration verbs and does not claim a full reset", () => {
    const row = presentUsageMeter(meter({ unit: "credits", remaining: 2 }, {
      window: { label: "Rolling", resetsAt: "2026-11-02T16:00:00.000Z", resetLabel: "Regen" },
    }), now);
    expect(row.resetText).toBe("Regen in 3d 4h");
    expect(row.accessibilityLabel).not.toContain("Resets");
  });

  test("elapsed reset asks for refresh but retains the reported meter", () => {
    const row = presentUsageMeter(meter({ unit: "percent", used: 80 }, {
      window: { label: "Weekly", resetsAt: "2026-10-30T12:00:00.000Z" },
    }), now);
    expect(row.resetText).toBe("Reset time reached · refresh to check");
    expect(row.valueText).toBe("20% left");
    expect(row.fillFraction).toBeCloseTo(0.2);
  });

  test("missing reset is omitted and safe provider caveats remain readable", () => {
    const row = presentUsageMeter(meter({ unit: "usd", used: 4 }, { notices: ["Observed spend only"] }), now);
    expect(row.resetText).toBeUndefined();
    expect(row.detailText).toContain("Observed spend only");
    expect(row.accessibilityLabel).toContain("Observed spend only");
  });
});

describe("usage freshness and capacity copy", () => {
  test("keeps source/check age distinct and handles future device-clock skew", () => {
    expect(usageAgeText("2026-10-30T11:59:45.000Z", now)).toBe("Provider updated 15 s ago");
    expect(usageAgeText("2026-10-30T12:00:00.000Z", now, "Updated")).toBe("Updated 0 s ago");
    expect(usageAgeText("2026-10-30T11:59:00.001Z", now, "Updated")).toBe("Updated 59 s ago");
    expect(usageAgeText("2026-10-30T11:55:00.000Z", now, "Checked")).toBe("Checked 5m ago");
    expect(usageAgeText("2026-10-30T09:47:00.000Z", now)).toBe("Provider updated 2h 13m ago");
    expect(usageAgeText("2026-10-27T08:00:00.000Z", now)).toBe("Provider updated 3d 4h ago");
    expect(usageAgeText("2026-10-30T12:01:00.000Z", now)).toBe("Provider updated: Timestamp differs from this device");
    expect(usageAgeText(undefined, now)).toBe("Provider updated: time not reported");
    expect(usageAgeText("not a date", now)).toBe("Provider updated: time not reported");
  });

  test("labels projected provider capacity as account-equivalents without summing accounts", () => {
    const capacity: UsageCapacity = {
      id: "pool", label: "Shared weekly pool", windowLabel: "Weekly", accountCount: 8,
      usedAccountEquivalents: 4.4, remainingAccountEquivalents: 3.6,
    };
    expect(usageCapacityText(capacity)).toBe("3.6 of 8 account-equivalents left");
  });
});
