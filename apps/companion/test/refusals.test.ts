import { expect, test } from "bun:test";
import type { Logger } from "../src/log";
import { createRefusalLog, REFUSAL_QUIET_MS } from "../src/refusals";

function recorder(): { log: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const write = (event: string, fields?: Record<string, unknown>) => void lines.push({ event, ...fields });
  return { log: { debug: write, info: write, warn: write, error: write }, lines };
}

test("a client that keeps retrying writes one line per quiet period, and the next line counts what was skipped", () => {
  const { log, lines } = recorder();
  let now = 1_000_000;
  const refusals = createRefusalLog(log, () => now);
  const revoked = { reason: "revoked", route: "/v1/hosts", deviceId: "dev_a" } as const;

  for (let i = 0; i < 50; i++) {
    refusals.record(revoked);
    now += 1000;
  }
  expect(lines).toEqual([{ event: "request.refused", reason: "revoked", route: "/v1/hosts", deviceId: "dev_a" }]);

  now += REFUSAL_QUIET_MS;
  refusals.record({ ...revoked, route: "/v1/ws" });
  expect(lines[1]).toEqual({ event: "request.refused", reason: "revoked", route: "/v1/ws", deviceId: "dev_a", suppressed: 49 });
});

test("another device or another reason is not held back by the first", () => {
  const { log, lines } = recorder();
  const refusals = createRefusalLog(log, () => 0);
  refusals.record({ reason: "revoked", route: "/v1/me", deviceId: "dev_a" });
  refusals.record({ reason: "revoked", route: "/v1/me", deviceId: "dev_b" });
  refusals.record({ reason: "wrong-device", route: "/v1/ws", deviceId: "dev_a" });
  refusals.record({ reason: "no-token", route: "/v1/me", deviceId: null });
  expect(lines.map((line) => `${line.reason} ${line.deviceId ?? "-"}`)).toEqual(["revoked dev_a", "revoked dev_b", "wrong-device dev_a", "no-token -"]);
});
