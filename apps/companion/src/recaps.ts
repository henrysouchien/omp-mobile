import { Database, type Statement } from "bun:sqlite";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OmpSessionRecap } from "@omp-mobile/contracts";
import { realpathOrResolved } from "./config";
import type { Logger } from "./log";

export type RecapResult = OmpSessionRecap | null | undefined;
interface RecapRow {
  id: unknown;
  id_type: unknown;
  session_id: unknown;
  cwd: unknown;
  recap: unknown;
  created_at: unknown;
}

export interface RecapLookup {
  /** Undefined means unavailable; null means a successful lookup with no row. */
  latest(sessionId: string, cwd: string): RecapResult;
}

/** Trusted service configuration only; independent of the sessions directory and phone requests. */
export function defaultHistoryDb(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string {
  return env.OMP_MOBILE_HISTORY_DB ?? join(home, ".omp", "agent", "history.db");
}

/** One short-lived SELECT snapshot per lookup, sharing a read-only connection for the service lifetime. */
export class RecapRepository implements RecapLookup {
  private db: Database | null = null;
  private statement: Statement<RecapRow, [string]> | null = null;
  private identity: string | null = null;

  constructor(private readonly path: string, private readonly log?: Logger) {}

  latest(sessionId: string, cwd: string): RecapResult {
    if (!sessionId || !cwd) return undefined;
    try {
      const stat = statSync(this.path);
      if (!stat.isFile()) throw new Error("not-file");
      const identity = `${stat.dev}:${stat.ino}`;
      if (this.identity !== identity) this.close();
      if (!this.db) {
        this.db = new Database(this.path, { readonly: true, create: false, strict: true });
        this.identity = identity;
        // The decimal ID avoids rounding SQLite's 64-bit row IDs through a JS number.
        this.statement = this.db.query<RecapRow, [string]>(
          "SELECT CAST(id AS TEXT) AS id, typeof(id) AS id_type, session_id, cwd, recap, created_at FROM session_recaps WHERE session_id = ? ORDER BY created_at DESC, session_recaps.id DESC LIMIT 1",
        );
      }
      const row = this.statement!.get(sessionId);
      if (!row) return null;
      if (
        row.id_type !== "integer" ||
        row.session_id !== sessionId || typeof row.cwd !== "string" || !row.cwd ||
        realpathOrResolved(row.cwd) !== realpathOrResolved(cwd) ||
        typeof row.recap !== "string" || !row.recap.trim() ||
        typeof row.created_at !== "number" || !Number.isSafeInteger(row.created_at)
      ) {
        this.log?.warn("recap.unavailable", { path: this.path, reason: "invalid-row" });
        return undefined;
      }
      const date = new Date(row.created_at * 1000);
      if (!Number.isFinite(date.getTime())) return undefined;
      const parsed = OmpSessionRecap.safeParse({ id: row.id, text: row.recap, createdAt: date.toISOString() });
      return parsed.success ? parsed.data : undefined;
    } catch {
      // Retry on the next normal refresh, including when the DB/table appears after startup.
      this.close();
      this.log?.warn("recap.unavailable", { path: this.path, reason: "read-failed" });
      return undefined;
    }
  }

  close(): void {
    this.statement = null;
    this.db?.close();
    this.db = null;
    this.identity = null;
  }
}
