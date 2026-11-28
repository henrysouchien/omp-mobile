import { describeProblem, repairWire, type RepairProblem } from "@omp-mobile/contracts";
import type { z } from "zod";
import type { Logger } from "./log";

/**
 * Wire guard: OMP-derived data never fails a strict parser, in either direction.
 *
 * Outbound (`encode`): every OMP-derived WebSocket frame and HTTP body is validated with the contracts schema the
 * app parses it with. A valid one goes out as serialized. An invalid one is repaired on a private copy (the
 * projector's objects are shared and never touched) and validated again.
 * Inbound (`decode`): a bridge frame the strict IPC schema rejects is repaired with the same rules, so a value a newer
 * OMP introduces costs one field or row, not the host.
 * The repair rules are the shared ones in `packages/contracts/src/repair.ts`: an unknown key or invalid optional
 * field is removed, an unreadable transcript entry or pending prompt becomes a placeholder with the same id, an
 * unreadable row of an independent list is dropped, and what cannot be made valid is dropped whole (`encode`/`decode`
 * return null) and never sent or applied.
 * Callers decide what a dropped message means (see `WsSession.send`, `server.ts`, `IpcClient`).
 *
 * Each distinct problem is logged once per host generation as `wire.repaired` or `wire.dropped`: route or message
 * type, zod issue paths (array indexes as `*`) and codes, host generation and OMP version; never message content.
 */

export interface WireOrigin {
  /** HTTP route (`GET /v1/hosts`), WebSocket message type (`app.snapshot`) or bridge frame (`ipc:ipc.hello.ok`). */
  source: string;
  hostGeneration: string | null;
  /** OMP version for the log line when the host is not live yet (a bridge frame during connect); else looked up. */
  ompVersion?: string | null;
}

export interface Encoded {
  /** The JSON to send: byte-identical to `JSON.stringify(value)` unless `repaired`. */
  text: string;
  repaired: boolean;
}

export interface WireGuardOptions {
  log: Logger;
  /** OMP version of a live host, for log lines; null when unknown. */
  ompVersionOf(hostGeneration: string): string | null;
}

const MAX_LOGGED_ISSUES = 5;
/** Distinct problems remembered for log de-duplication before the memory is reset. */
const MAX_SEEN = 1000;
const MAX_MESSAGE_CHARS = 160;

export class WireGuard {
  private readonly seen = new Map<string, Set<string>>();
  private seenCount = 0;

  constructor(private readonly opts: WireGuardOptions) {}

  /**
   * Serializes `value` for the wire: as is when `schema` accepts it, repaired when it can be, null when it cannot
   * (never throws). `schema` is the one the app parses the message with.
   */
  encode(schema: z.ZodType, value: unknown, origin: WireOrigin): Encoded | null {
    let text: string;
    let wire: unknown;
    try {
      text = JSON.stringify(value);
      // Validate what the app will parse: the JSON round trip, not the in-memory object.
      wire = JSON.parse(text);
    } catch (error) {
      this.report("wire.dropped", origin, [{ path: "", code: "unserializable", message: String(error).slice(0, MAX_MESSAGE_CHARS) }], 1);
      return null;
    }
    const first = schema.safeParse(wire);
    if (first.success) return { text, repaired: false };
    return this.repair(schema, wire, first.error.issues, origin) && { text: JSON.stringify(wire), repaired: true };
  }

  /**
   * The inbound twin of {@link encode}: `raw` is a decoded bridge frame (owned by the caller, repaired in place). Returns
   * the parsed value when `schema` accepts it, as is or once repaired; null when it cannot be made valid (never throws).
   */
  decode<S extends z.ZodType>(schema: S, raw: unknown, origin: WireOrigin): z.output<S> | null {
    const first = schema.safeParse(raw);
    if (first.success) return first.data;
    return (this.repair(schema, raw, first.error.issues, origin)?.data as z.output<S> | undefined) ?? null;
  }

  /** Repairs `wire` in place until `schema` accepts it, and logs the outcome; the accepted parse, or null. */
  private repair(schema: z.ZodType, wire: unknown, issues: z.core.$ZodIssue[], origin: WireOrigin): { data: unknown } | null {
    try {
      const problems = issues.map((issue) => describeProblem(issue, wire));
      const repaired = repairWire(schema, wire, issues);
      this.report(repaired ? "wire.repaired" : "wire.dropped", origin, problems, issues.length);
      return repaired;
    } catch (error) {
      this.report("wire.dropped", origin, [{ path: "", code: "guard-error", message: String(error).slice(0, MAX_MESSAGE_CHARS) }], 1);
      return null;
    }
  }

  /** One log line per message, naming only problems not yet logged for this host generation. */
  private report(event: "wire.repaired" | "wire.dropped", origin: WireOrigin, problems: RepairProblem[], total: number): void {
    const generation = origin.hostGeneration ?? "";
    let known = this.seen.get(generation);
    if (!known) {
      known = new Set();
      this.seen.set(generation, known);
    }
    const fresh: RepairProblem[] = [];
    for (const problem of problems) {
      const key = `${event}|${origin.source}|${problem.path.replace(/\.\d+(?=\.|$)/g, ".*")}|${problem.code}`;
      if (known.has(key)) continue;
      known.add(key);
      this.seenCount += 1;
      fresh.push(problem);
    }
    if (this.seenCount > MAX_SEEN) {
      this.seen.clear();
      this.seenCount = 0;
    }
    if (fresh.length === 0) return;
    const ompVersion = origin.ompVersion ?? (origin.hostGeneration === null ? null : this.opts.ompVersionOf(origin.hostGeneration));
    const fields = {
      source: origin.source,
      hostGeneration: origin.hostGeneration,
      ompVersion,
      issueCount: total,
      issues: fresh.slice(0, MAX_LOGGED_ISSUES).map((p) => ({ ...p, path: p.path.replace(/\.\d+(?=\.|$)/g, ".*") })),
    };
    if (event === "wire.dropped") this.opts.log.error(event, fields);
    else this.opts.log.warn(event, fields);
  }
}
