import type { Logger } from "./log";

/**
 * Why a request or socket was turned away before it reached a route:
 * - `no-token`: no bearer header.
 * - `unknown-token`: a token that matches no paired device, or is not shaped like one.
 * - `revoked`: a token of a revoked device.
 * - `wrong-device`: a hello whose credential belongs to another device than it names.
 * - `no-hello`: a socket that sent no `connection.hello` in time.
 * - `bad-hello`: a first frame that is not a valid `connection.hello`.
 * - `wrong-product`: a hello for a product this companion does not serve.
 * - `wrong-version`: a hello on another app-protocol version than this companion speaks.
 */
export type RefusalReason = "no-token" | "unknown-token" | "revoked" | "wrong-device" | "no-hello" | "bad-hello" | "wrong-product" | "wrong-version";

export interface Refusal {
  reason: RefusalReason;
  /** The request path; never the query, a header or a body. */
  route: string;
  /** Known only when the token named a stored device. */
  deviceId: string | null;
}

export interface RefusalLog {
  record(refusal: Refusal): void;
}

/** A client that keeps retrying gets one line per reason and device this often; the rest are counted. */
export const REFUSAL_QUIET_MS = 60_000;
const ROUTE_MAX = 120;

/**
 * Logs `request.refused` so a phone that reached the companion and was turned away can be told from one that never
 * arrived. Repeats of one reason and device inside {@link REFUSAL_QUIET_MS} are not written; the next line that is
 * written carries their number as `suppressed`. The token is never passed in, so it cannot be logged.
 */
export function createRefusalLog(log: Logger, now: () => number = Date.now): RefusalLog {
  // Bounded: a device id is present only for a stored device.
  const last = new Map<string, { loggedAt: number; suppressed: number }>();
  return {
    record({ reason, route, deviceId }) {
      const key = `${reason} ${deviceId ?? ""}`;
      const at = now();
      const previous = last.get(key);
      if (previous && at - previous.loggedAt < REFUSAL_QUIET_MS) {
        previous.suppressed += 1;
        return;
      }
      log.warn("request.refused", {
        reason,
        route: route.slice(0, ROUTE_MAX),
        ...(deviceId === null ? {} : { deviceId }),
        ...(previous && previous.suppressed > 0 ? { suppressed: previous.suppressed } : {}),
      });
      last.set(key, { loggedAt: at, suppressed: 0 });
    },
  };
}
