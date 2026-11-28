import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmpAgentSnapshot } from "@omp-mobile/contracts";
import { persistedChildIds } from "../src/host";

describe("persistedChildIds", () => {
  test("lists direct child transcripts of the session, skipping advisors, backups and nested agents", () => {
    const base = mkdtempSync(join(tmpdir(), "ompm-children-"));
    try {
      const sessionFile = join(base, "2026-09-28T12-16-20-547Z_abc.jsonl");
      writeFileSync(sessionFile, "");
      const dir = sessionFile.slice(0, -".jsonl".length);
      mkdirSync(join(dir, "SleepCheck"), { recursive: true });
      for (const name of ["SleepCheck.jsonl", "CountReadmeLines.jsonl", "__advisor.jsonl", "__advisor.review.jsonl", "Old.jsonl.bak", "notes.md"]) {
        writeFileSync(join(dir, name), "");
      }
      writeFileSync(join(dir, "SleepCheck", "Nested.jsonl"), "");
      expect(persistedChildIds(sessionFile)).toEqual(["CountReadmeLines", "SleepCheck"]);
      // Rows built from them are valid roster entries.
      const row = { ns: "omp.agent", agentId: "SleepCheck", parentAgentId: "main", logicalSessionId: "unknown", role: "child", label: "SleepCheck", runState: "idle" };
      expect(OmpAgentSnapshot.safeParse(row).success).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("no session file, a non-JSONL path or a missing directory yields nothing", () => {
    expect(persistedChildIds(null)).toEqual([]);
    expect(persistedChildIds("/var/empty/session.txt")).toEqual([]);
    expect(persistedChildIds("/var/empty/does-not-exist.jsonl")).toEqual([]);
  });
});
