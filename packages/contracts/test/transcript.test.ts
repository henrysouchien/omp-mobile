import { describe, expect, test } from "bun:test";
import { ToolCallView, TranscriptEntry, waitStatus, type WaitToolCall } from "../src";

const at = "2026-09-28T10:00:00.000Z";

const progress = {
  id: "0-Scout",
  index: 0,
  agent: "sonic",
  name: "Scout",
  agentSource: "bundled",
  status: "running",
  task: "List the files",
  parentToolCallId: "call-task",
  currentTool: "read",
  currentToolArgs: "README.md",
  recentOutput: ["line two", "line one"],
  toolCount: 2,
  requests: 1,
  tokens: 1200,
  contextTokens: 900,
  contextWindow: 200_000,
  cost: 0.01,
  durationMs: 1500,
  resolvedModel: "anthropic/claude",
  retryState: { attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429" },
} as const;

const base = { toolCallId: "call-1", args: { any: "thing" }, phase: "success" } as const;

/** One valid call per view, and a mutation that must be rejected at `path` (relative to the call). */
const tools: Record<ToolCallView["view"], { valid: Record<string, unknown>; invalid: Record<string, unknown>; path: string }> = {
  bash: {
    valid: { ...base, view: "bash", toolName: "bash", command: "ls -la", exitCode: 0, wallTimeMs: 12, outputTail: "total 8", outputTruncated: false },
    invalid: { ...base, view: "bash", toolName: "read", command: "ls", outputTail: "", outputTruncated: false },
    path: "toolName",
  },
  read: {
    valid: { ...base, view: "read", toolName: "read", targets: [{ path: "README.md", selector: "1-20", previewText: "# Hi", startLine: 1, totalLines: 3 }] },
    invalid: { ...base, view: "read", toolName: "read", targets: [{ selector: "1-20" }] },
    path: "targets.0.path",
  },
  write: {
    valid: { ...base, view: "write", toolName: "write", path: "a.sh", lineCount: 2, previewText: "#!/bin/sh", madeExecutable: true },
    invalid: { ...base, view: "write", toolName: "write", lineCount: 2 },
    path: "path",
  },
  edit: {
    valid: {
      ...base,
      view: "edit",
      toolName: "apply_patch",
      files: [{ path: "README.md", diff: "@@ -1,1 +1,2 @@\n a\n+b\n", op: "update", additions: 1, deletions: 0 }],
    },
    invalid: { ...base, view: "edit", toolName: "write", files: [] },
    path: "toolName",
  },
  grep: {
    valid: { ...base, view: "grep", toolName: "grep", pattern: "TODO", matchCount: 3, fileCount: 1, displayText: "a.ts\n│ *1 TODO", missingPaths: [] },
    invalid: { ...base, view: "grep", toolName: "grep", matchCount: 3 },
    path: "pattern",
  },
  glob: {
    valid: { ...base, view: "glob", toolName: "glob", pattern: "**/*.ts", paths: ["a.ts", "b.ts"], truncated: false },
    invalid: { ...base, view: "glob", toolName: "glob", paths: "a.ts" },
    path: "paths",
  },
  find: {
    valid: { ...base, view: "find", toolName: "find", query: "session", hits: ["src/session.ts"] },
    invalid: { ...base, view: "find", toolName: "find", query: "session" },
    path: "hits",
  },
  task: {
    valid: {
      ...base,
      view: "task",
      toolName: "task",
      agent: "sonic",
      name: "Scout",
      task: "List the files",
      progress: [progress],
      results: [{ id: "0-Scout", index: 0, agent: "sonic", status: "completed", exitCode: 0, output: "done", outputTruncated: false, durationMs: 1500 }],
    },
    invalid: { ...base, view: "task", toolName: "task", progress: [{ ...progress, status: "stuck" }] },
    path: "progress.0.status",
  },
  web_search: {
    valid: { ...base, view: "web_search", toolName: "web_search", query: "zod", provider: "exa", answer: "A schema lib.", sources: [{ title: "Zod", url: "https://zod.dev" }] },
    invalid: { ...base, view: "web_search", toolName: "web_search", sources: [{ title: "Zod" }] },
    path: "sources.0.url",
  },
  eval: {
    valid: { ...base, view: "eval", toolName: "eval", language: "python", cells: [{ index: 0, code: "1+1", output: "2", status: "complete", exitCode: 0 }] },
    invalid: { ...base, view: "eval", toolName: "eval", cells: [{ index: 0, language: "ruby", code: "1", output: "", status: "complete" }] },
    path: "cells.0.language",
  },
  todo: {
    valid: { ...base, view: "todo", toolName: "todo", op: "start", phases: [{ name: "Build", tasks: [{ content: "Wire it", status: "in_progress" }] }] },
    invalid: { ...base, view: "todo", toolName: "todo", phases: [{ name: "Build", tasks: [{ status: "pending" }] }] },
    path: "phases.0.tasks.0.content",
  },
  ask: {
    valid: { ...base, view: "ask", toolName: "ask", questions: [{ question: "Proceed?", options: ["Yes", "No"], selected: ["Yes"] }] },
    invalid: { ...base, view: "ask", toolName: "ask", questions: [{ question: "Proceed?" }] },
    path: "questions.0.options",
  },
  mcp: {
    valid: { ...base, view: "mcp", toolName: "mcp__github__search", server: "github", tool: "search", contentText: "3 results", isError: false },
    invalid: { ...base, view: "mcp", toolName: "mcp__github__search", server: "github" },
    path: "tool",
  },
  wait: {
    valid: {
      ...base,
      view: "wait",
      toolName: "wait",
      jobs: [{ id: "Scout", type: "task", status: "completed", label: "Scout", durationMs: 2485, resultText: "done" }],
      agents: [{ id: "Helper", ageMs: 4000, live: true }],
    },
    invalid: { ...base, view: "wait", toolName: "wait", jobs: [{ id: "Scout", type: "task", status: "done", label: "Scout", durationMs: 1 }], agents: [] },
    path: "jobs.0.status",
  },
  generic: {
    valid: { ...base, view: "generic", toolName: "ast_grep", contentText: "3 matches", details: { raw: true } },
    invalid: { ...base, view: "generic", toolName: "" },
    path: "toolName",
  },
};

const entries: Record<TranscriptEntry["kind"], { valid: Record<string, unknown>; invalid: Record<string, unknown>; path: string }> = {
  user: {
    valid: { id: "m0", kind: "user", text: "hello", partial: false, timestamp: at, synthetic: false },
    invalid: { id: "m0", kind: "user", partial: false },
    path: "text",
  },
  assistant: {
    valid: { id: "m1", kind: "assistant", markdown: "# Title\n\n**bold**", partial: true, stopReason: "stop" },
    invalid: { id: "m1", kind: "assistant", markdown: "x", partial: false, stopReason: "done" },
    path: "stopReason",
  },
  thinking: {
    valid: { id: "m1:think0", kind: "thinking", text: "Considering…", proseOnly: true, hidden: false, partial: false },
    invalid: { id: "m1:think0", kind: "thinking", text: "x", hidden: false, partial: false },
    path: "proseOnly",
  },
  image: {
    valid: { id: "tool:call-1:img0", kind: "image", mimeType: "image/png", source: "tool", toolCallId: "call-1", partial: false },
    invalid: { id: "m1:img0", kind: "image", mimeType: "image/png", source: "user", partial: false },
    path: "source",
  },
  bashExecution: {
    valid: { id: "m2", kind: "bashExecution", command: "ls", output: "a\n", exitCode: 0, cancelled: false, partial: false },
    invalid: { id: "m2", kind: "bashExecution", command: "ls", output: "", partial: false },
    path: "cancelled",
  },
  pythonExecution: {
    valid: { id: "m3", kind: "pythonExecution", code: "print(1)", output: "1\n", cancelled: false, excludeFromContext: true, partial: false },
    invalid: { id: "m3", kind: "pythonExecution", code: "print(1)", output: "1", cancelled: false, exitCode: 1.5, partial: false },
    path: "exitCode",
  },
  compaction: {
    valid: { id: "m4", kind: "compaction", method: "compacted", summary: "…", tokensBefore: 256_000, tokensAfter: 20_000, partial: false },
    invalid: { id: "m4", kind: "compaction", summary: "…", tokensBefore: -1, partial: false },
    path: "tokensBefore",
  },
  branchSummary: {
    valid: { id: "m5", kind: "branchSummary", summary: "tried X", fromId: "root", partial: false },
    invalid: { id: "m5", kind: "branchSummary", summary: "tried X", partial: false },
    path: "fromId",
  },
  handoff: {
    valid: { id: "m6", kind: "handoff", document: "<handoff-context>…</handoff-context>", partial: false },
    invalid: { id: "m6", kind: "handoff", text: "x", partial: false },
    path: "document",
  },
  custom: {
    valid: { id: "m7", kind: "custom", customType: "async-result", text: "job done", details: { jobId: "j1" }, partial: false },
    invalid: { id: "m7", kind: "custom", text: "job done", partial: false },
    path: "customType",
  },
  advisor: {
    valid: {
      id: "m8",
      kind: "advisor",
      notes: [{ note: "Tests are missing", severity: "blocker", advisor: "reviewer" }, { note: "Rename x" }],
      blockerCount: 1,
      partial: false,
    },
    invalid: { id: "m8", kind: "advisor", notes: [{ note: "x", severity: "fatal" }], blockerCount: 0, partial: false },
    path: "notes.0.severity",
  },
  status: {
    valid: { id: "m9:status0", kind: "status", label: "Supervised process failed", tone: "failure", jobId: "db", exitCode: 1, durationMs: 4000, partial: false },
    invalid: { id: "m9:status0", kind: "status", label: "x", tone: "ok", partial: false },
    path: "tone",
  },
  notice: {
    valid: { id: "notice-1", kind: "notice", level: "error", text: "Retry failed after 3 attempts", source: "retry", partial: false },
    invalid: { id: "notice-1", kind: "notice", level: "fatal", text: "x", partial: false },
    path: "level",
  },
  todoReminder: {
    valid: { id: "todo-1", kind: "todoReminder", todos: [{ content: "Wire it", status: "pending" }], attempt: 1, maxAttempts: 3, partial: false },
    invalid: { id: "todo-1", kind: "todoReminder", todos: ["Wire it"], attempt: 1, maxAttempts: 3, partial: false },
    path: "todos.0",
  },
  irc: {
    valid: { id: "m10", kind: "irc", direction: "workpool", from: "main", to: "mapfix-2", pool: "mapfix", mode: "batch", body: "go", partial: false },
    invalid: { id: "m10", kind: "irc", direction: "outgoing", body: "go", partial: false },
    path: "direction",
  },
  diagnostics: {
    valid: {
      id: "m11",
      kind: "diagnostics",
      title: "Late diagnostics",
      files: [{ path: "a.ts", summary: "1 error", errored: true, messages: ["a.ts:1:1 error TS2304"] }],
      partial: false,
    },
    invalid: { id: "m11", kind: "diagnostics", title: "Late diagnostics", files: [{ summary: "1 error" }], partial: false },
    path: "files.0.path",
  },
  fileMention: {
    valid: { id: "m12", kind: "fileMention", files: [{ path: "a.ts", lineCount: 12 }, { path: "b.bin", skippedReason: "binary", byteSize: 2048 }], partial: false },
    invalid: { id: "m12", kind: "fileMention", files: [{ path: "a.ts", lineCount: -1 }], partial: false },
    path: "files.0.lineCount",
  },
  collabPrompt: {
    valid: { id: "m13", kind: "collabPrompt", from: "alice", text: "Can you check CI?", partial: false },
    invalid: { id: "m13", kind: "collabPrompt", text: "Can you check CI?", partial: false },
    path: "from",
  },
  skillPrompt: {
    valid: {
      id: "m14",
      kind: "skillPrompt",
      name: "review",
      path: "/skills/review/SKILL.md",
      args: "the diff",
      lineCount: 40,
      text: "# Review\n…",
      attribution: "user",
      partial: false,
    },
    invalid: { id: "m14", kind: "skillPrompt", name: "review", text: "x", partial: false },
    path: "attribution",
  },
  tool: {
    valid: { id: "tool:call-1", kind: "tool", call: tools.bash.valid, partial: false },
    invalid: { id: "tool:call-1", kind: "tool", call: { ...tools.bash.valid, phase: "done" }, partial: false },
    path: "call.phase",
  },
};

function rejectedPaths(schema: typeof TranscriptEntry | typeof ToolCallView, raw: unknown): string[] {
  const result = schema.safeParse(raw);
  expect(result.success).toBe(false);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
}

describe("TranscriptEntry", () => {
  for (const [kind, { valid, invalid, path }] of Object.entries(entries)) {
    test(`${kind}: accepts a valid entry unchanged and rejects a malformed one`, () => {
      expect(TranscriptEntry.parse(valid)).toEqual(valid as TranscriptEntry);
      expect(rejectedPaths(TranscriptEntry, invalid)).toContain(path);
    });
  }

  test("rejects the removed flat role/text shape", () => {
    expect(rejectedPaths(TranscriptEntry, { id: "m0", role: "user", text: "hello", partial: false })).toContain("kind");
  });

  test("rejects unknown fields (strict)", () => {
    expect(rejectedPaths(TranscriptEntry, { ...entries.user.valid, expanded: true })).toContain("");
  });
});

describe("ToolCallView", () => {
  for (const [view, { valid, invalid, path }] of Object.entries(tools)) {
    test(`${view}: accepts a valid call unchanged and rejects a malformed one`, () => {
      expect(ToolCallView.parse(valid)).toEqual(valid as ToolCallView);
      expect(rejectedPaths(ToolCallView, invalid)).toContain(path);
    });
  }

  test("a typed view cannot drop its typed fields to pass as generic", () => {
    expect(rejectedPaths(ToolCallView, { ...base, view: "bash", toolName: "bash" })).toContain("command");
  });
});

describe("waitStatus", () => {
  const wait = (extra: Partial<WaitToolCall>): WaitToolCall => ({ ...base, view: "wait", toolName: "wait", jobs: [], agents: [], ...extra });
  const job = (id: string, status: WaitToolCall["jobs"][number]["status"], durationMs: number) => ({ id, type: "bash", status, label: id, durationMs });

  test("orders jobs running, failed, cancelled, completed (longest first) and counts the settled ones", () => {
    const jobs = [job("done-short", "completed", 1), job("run", "running", 5), job("done-long", "completed", 9), job("bad", "failed", 2), job("stop", "cancelled", 3)];
    const live = waitStatus(wait({ phase: "running", jobs }));
    expect([live.title, live.meta, live.jobs.map((j) => j.id)]).toEqual([
      "waiting on 1 of 5 jobs",
      ["2 done", "1 failed", "1 cancelled"],
      ["run", "bad", "stop", "done-long", "done-short"],
    ]);
    // Settled with no agents: OMP drops the still-running rows from the sealed card.
    const sealed = waitStatus(wait({ jobs }));
    expect([sealed.title, sealed.jobs.map((j) => j.id)]).toEqual(["4 jobs settled", ["bad", "stop", "done-long", "done-short"]]);
  });

  test("agents without jobs, a consumed message and an empty wait", () => {
    expect(waitStatus(wait({ agents: [{ id: "a", ageMs: 1, live: true }] })).title).toBe("1 running agent — no jobs");
    expect(waitStatus(wait({ waited: { from: "Scout", body: "hi", reply: true } }))).toMatchObject({ title: "IRC ← Scout", meta: ["reply"] });
    expect(waitStatus(wait({}))).toEqual({ title: "Wait", meta: [], jobs: [], agents: [] });
  });
});
