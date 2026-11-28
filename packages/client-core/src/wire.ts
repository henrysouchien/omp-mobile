import { parseTolerant, type ParseResult, type RepairOptions } from "@omp-mobile/contracts";
import type { z } from "zod";

/**
 * How the app gives up what it cannot read from a newer companion (`packages/contracts/src/repair.ts` has the
 * rules): an unknown field is ignored, an unknown kind of transcript item or prompt becomes a stand-in with the same
 * id, an unreadable row of a list is left out. What is left must still satisfy the strict schema.
 */
const APP_REPAIR: RepairOptions = {
  rowLists: ["terminals", "projects"],
  entryText: (kind) => `This item needs a newer version of the app${kind === null ? "" : ` (${kind})`}.`,
  pendingTitle: "This prompt needs a newer version of the app. Answer it in the terminal.",
};

const MAX_LOGGED_PROBLEMS = 5;
/** Distinct problems remembered so a field on every frame is reported once, not per frame. */
const MAX_SEEN = 500;

/**
 * Reads everything the companion sends: HTTP bodies and WebSocket frames. The schemas stay strict; this reader is
 * where the app tolerates a companion newer than itself. Each distinct thing given up is logged once as
 * `wire.tolerated` with its source, field path and zod code, never content.
 */
export class WireReader {
  private readonly seen = new Set<string>();

  constructor(private readonly log?: (event: string, detail?: Record<string, unknown>) => void) {}

  /** `source` names the route or message kind for the log, e.g. `GET /v1/hosts` or `socket`. */
  read<S extends z.ZodType>(schema: S, raw: unknown, source: string): ParseResult<z.output<S>> {
    const result = parseTolerant(schema, raw, APP_REPAIR);
    if (!result.ok) return result;
    if (result.repaired.length > 0 && this.log) {
      const fresh = result.repaired.filter((problem) => {
        const key = `${source}|${problem.path.replace(/\.\d+(?=\.|$)/g, ".*")}|${problem.code}`;
        if (this.seen.has(key)) return false;
        if (this.seen.size >= MAX_SEEN) this.seen.clear();
        this.seen.add(key);
        return true;
      });
      if (fresh.length > 0) this.log("wire.tolerated", { source, issueCount: result.repaired.length, issues: fresh.slice(0, MAX_LOGGED_PROBLEMS) });
    }
    return { ok: true, message: result.message };
  }
}
