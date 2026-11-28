import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARCHIVE_FILE_MAX_BYTES, readSessionDisplay, SessionJournal } from "../src/projection/archive";
import { asyncResultText, projectSessionDisplay } from "../src/projection/entries";
import { SecureFile } from "../src/secure-files";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ompm-archive-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const at = "2026-09-29T01:00:00.000Z";
const msg = (id: string, parentId: string | null, role: string, text: string) => ({
  type: "message",
  id,
  parentId,
  timestamp: at,
  message: { role, content: [{ type: "text", text }], timestamp: 1 },
});

function sessionFile(entries: object[]): string {
  const file = join(dir, "s.jsonl");
  writeFileSync(file, [{ type: "session", version: 3, id: "s", cwd: "/w" }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return file;
}

test("archived history is the branch before the latest compaction's first kept entry, earlier compactions as dividers", async () => {
  const file = sessionFile([
    msg("u1", null, "user", "first"),
    msg("a1", "u1", "assistant", "one"),
    { type: "compaction", id: "c1", parentId: "a1", timestamp: at, summary: "old", firstKeptEntryId: "a1", tokensBefore: 900, tokensAfter: 300, method: "handoff" },
    msg("u2", "c1", "user", "second"),
    // an abandoned branch off u2: not on the current path
    msg("x1", "u2", "assistant", "abandoned"),
    msg("a2", "u2", "assistant", "two"),
    { type: "compaction", id: "c2", parentId: "a2", timestamp: at, summary: "new", firstKeptEntryId: "a2", tokensBefore: 7000, tokensAfter: 5000 },
    msg("a3", "c2", "assistant", "after"),
  ]);
  const { archived, branch } = await readSessionDisplay(file);
  expect(archived.map((m) => [m.role, m.role === "compactionSummary" ? m.tokensBefore : (m.content as { text: string }[])[0]!.text])).toEqual([
    ["user", "first"],
    ["assistant", "one"],
    ["compactionSummary", 900],
    ["user", "second"],
  ]);
  // The branch resumes at the latest compaction's first kept entry.
  expect(branch.map(({ message, displayOnly }) => [message.role, displayOnly])).toEqual([
    ["assistant", false],
    ["compactionSummary", false],
    ["assistant", false],
  ]);
});

test("no compaction archives nothing; unreadable and oversized files have explicit diagnostics", async () => {
  expect((await readSessionDisplay(sessionFile([msg("u1", null, "user", "hi")]))).archived).toEqual([]);
  await expect(readSessionDisplay(join(dir, "missing.jsonl"))).rejects.toMatchObject({ code: "read-failed" });
  const file = sessionFile([]);
  truncateSync(file, ARCHIVE_FILE_MAX_BYTES + 1);
  await expect(readSessionDisplay(file)).rejects.toMatchObject({ code: "source-too-large" });
});

test("archive reports short descriptor reads and concurrent rewrites rather than partial success", async () => {
  const file = sessionFile([msg("u", null, "user", "saved history")]);
  const original = SecureFile.prototype.read;
  let calls = 0;
  const short = spyOn(SecureFile.prototype, "read").mockImplementation(function (this: SecureFile, buffer, offset, length, position) {
    if (calls++ > 0) return Promise.resolve({ bytesRead: 0 });
    return original.call(this, buffer, offset, Math.min(32, length), position);
  });
  try { await expect(readSessionDisplay(file)).rejects.toMatchObject({ code: "read-failed" }); }
  finally { short.mockRestore(); }
  const rewrite = spyOn(SecureFile.prototype, "read").mockImplementation(async function (this: SecureFile, buffer, offset, length, position) {
    const result = await original.call(this, buffer, offset, length, position);
    writeFileSync(file, JSON.stringify({ type: "session", id: "changed", cwd: "/another" }) + "\n");
    return result;
  });
  try { await expect(readSessionDisplay(file)).rejects.toMatchObject({ code: "read-failed" }); }
  finally { rewrite.mockRestore(); }
});

test("turns the context rebuild drops (retried errors, empty error turns, plan messages) are flagged display-only in branch order", async () => {
  const error = (id: string, parentId: string, extra: object) => ({
    type: "message",
    id,
    parentId,
    timestamp: at,
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider unavailable", timestamp: 2, ...extra },
  });
  const file = sessionFile([
    msg("u1", null, "user", "hi"),
    error("e1", "u1", { retryRecovery: { status: "recovered", note: "retried after 1 attempt" } }),
    msg("a1", "e1", "assistant", "hello"),
    { type: "model_change", id: "mc", parentId: "a1", timestamp: at },
    msg("u2", "mc", "user", "again"),
    error("e2", "u2", {}),
    { type: "custom_message", id: "p1", parentId: "e2", timestamp: at, customType: "prewalk-plan", content: "plan", display: true },
  ]);
  const { branch } = await readSessionDisplay(file);
  expect(branch.map(({ message, displayOnly }) => [message.role, displayOnly, message.role === "custom" ? message.customType : message.errorMessage])).toEqual([
    ["user", false, undefined],
    ["assistant", true, "provider unavailable"],
    ["assistant", false, undefined],
    ["user", false, undefined],
    ["assistant", true, "provider unavailable"],
    ["custom", true, "prewalk-plan"],
  ]);
});

test("a background-job delivery keeps only each job's output", () => {
  const raw = `<system-notice>
2 background jobs have completed. Resume your work using the results below.

── Job A ──
<task-result id="A" agent="sonic" status="completed" duration="2.5s">
<meta lines="1" size="75B" />
<output>
"README: **scratch** workspace."
</output>
</task-result>

A is now idle — message it via \`write agent://A\` to follow up; transcript at history://A
── Job B ──
plain bash output
</system-notice>`;
  expect(asyncResultText(raw)).toBe("── Job A ──\nREADME: **scratch** workspace.\n\n── Job B ──\nplain bash output");
});

test("activeLeafId restores captured branches, explicit null clears them, missing capture falls back", async () => {
  const entries = [
    msg("u", null, "user", "first"),
    msg("a", "u", "assistant", "selected"),
    msg("abandoned", "u", "assistant", "abandoned"),
    { type: "model_usage", id: "usage", parentId: "abandoned", activeLeafId: "a" },
  ];
  const display = await readSessionDisplay(sessionFile(entries));
  expect(display.branch.map(({ message }) => (message.content as { text: string }[])[0]!.text)).toEqual(["first", "selected"]);
  expect((await readSessionDisplay(sessionFile([...entries, { type: "custom", id: "clear", parentId: "usage", activeLeafId: null }]))).branch).toEqual([]);
  const fallback = await readSessionDisplay(sessionFile([...entries, { type: "model_usage", id: "missing", parentId: "usage", activeLeafId: "deleted" }]));
  expect((fallback.branch.at(-1)!.message.content as { text: string }[])[0]!.text).toBe("abandoned");
});

test("incremental parser retains torn JSON and UTF-8 but rejects invalid interior records", () => {
  const journal = new SessionJournal();
  journal.append(Buffer.from(JSON.stringify({ type: "session", id: "s", cwd: "/w" }) + "\n"));
  const line = Buffer.from(JSON.stringify(msg("u", null, "user", "hello 🌍")) + "\n");
  const split = line.indexOf(Buffer.from("🌍")) + 2;
  journal.append(line.subarray(0, split));
  expect(journal.display().branch).toEqual([]);
  expect(journal.incomplete).toBe(true);
  journal.append(line.subarray(split));
  expect(journal.display().branch).toHaveLength(1);
  expect(journal.incomplete).toBe(false);
  expect(() => journal.append(Buffer.from("{bad json}\n"))).toThrow("incomplete or corrupt");
});

test("saved display shares retry assembly, never runs discarded calls, merges results and bounds stable ids", () => {
  const journal = new SessionJournal();
  const rows: object[] = [{ type: "session", id: "s", cwd: "/w" }, msg("u", null, "user", "task")];
  rows.push({ type: "message", id: "retry", parentId: "u", message: { role: "assistant", timestamp: 2, stopReason: "error", retryRecovery: { status: "recovered" }, content: [{ type: "text", text: "retry text" }, { type: "toolCall", id: "never", name: "bash", arguments: { command: "false" } }] } });
  rows.push({ type: "message", id: "call", parentId: "retry", message: { role: "assistant", content: [{ type: "toolCall", id: "real", name: "bash", arguments: { command: "pwd" } }] } });
  rows.push({ type: "custom", id: "start", parentId: "call", customType: "tool_execution_start", data: { toolCallId: "real", toolName: "bash" } });
  journal.append(Buffer.from(rows.map((row) => JSON.stringify(row)).join("\n") + "\n"));
  const pending = projectSessionDisplay(journal.display(), journal.toolStarts());
  expect(pending.transcript.some((entry) => entry.id === "tool:never")).toBe(false);
  expect(pending.transcript.some((entry) => entry.kind === "assistant" && entry.markdown.includes("retry text"))).toBe(true);
  expect(pending.transcript.find((entry) => entry.id === "tool:real")).toMatchObject({ kind: "tool", partial: true, call: { phase: "running" } });
  const archived = projectSessionDisplay({ archived: journal.display().branch.map(({ message }) => message), branch: [] });
  expect(archived.transcript.some((entry) => entry.id === "a:tool:never")).toBe(false);
  expect(archived.transcript.some((entry) => entry.kind === "assistant" && entry.markdown.includes("retry text"))).toBe(true);
  journal.append(Buffer.from(JSON.stringify({ type: "message", id: "result", parentId: "start", message: { role: "toolResult", toolCallId: "real", toolName: "bash", content: [{ type: "text", text: "/w" }], isError: false } }) + "\n"));
  const finished = projectSessionDisplay(journal.display(), journal.toolStarts());
  expect(finished.transcript.filter((entry) => entry.id === "tool:real")).toHaveLength(1);
  expect(finished.transcript.find((entry) => entry.id === "tool:real")).toMatchObject({ partial: false });
  let parentId = "result";
  for (let index = 0; index < 205; index++) {
    const id = `more${index}`;
    journal.append(Buffer.from(JSON.stringify(msg(id, parentId, "user", String(index))) + "\n"));
    parentId = id;
  }
  const window = projectSessionDisplay(journal.display());
  expect(window.transcript).toHaveLength(200);
  expect(window.truncatedBefore).toBeGreaterThan(0);
  expect(window.transcript.at(-1)!.id).toBe("m207");
});
