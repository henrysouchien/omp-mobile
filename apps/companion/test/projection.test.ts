import { describe, expect, test } from "bun:test";
import { type ToolCallView, TranscriptEntry } from "@omp-mobile/contracts";
import type { OmpMessage } from "../src/projection/raw";
import {
  ARG_STRING_MAX,
  SNAPSHOT_TRANSCRIPT_MAX,
  TOOL_PARTIAL_TAIL_MAX,
  TOOL_RESULT_MAX,
  TEXT_MAX,
  USER_TEXT_MAX,
  numberedDiffToUnified,
  projectMessageAt,
  projectSnapshotTranscript,
  projectStreaming,
  projectToolProgress,
  projectTranscript,
  proseOnlyThinking,
  settledEmpty,
} from "../src/projection/entries";

// Fixtures are untimed so shape assertions stay exact; the timestamp tests add `timestamp` explicitly.
const user = (content: unknown, extra: Record<string, unknown> = {}): OmpMessage => ({ role: "user", content, ...extra });
// OMP stops a message that ends in tool calls with `toolUse`.
const assistant = (content: unknown[], extra: Record<string, unknown> = {}): OmpMessage => ({
  role: "assistant",
  content,
  stopReason: content.some((block) => typeof block === "object" && block !== null && "type" in block && block.type === "toolCall") ? "toolUse" : "stop",
  ...extra,
});
const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ type: "toolCall", id, name, arguments: args });
const toolResult = (toolCallId: string, toolName: string, text: string, extra: Record<string, unknown> = {}): OmpMessage => ({
  role: "toolResult",
  toolCallId,
  toolName,
  content: [{ type: "text", text }],
  isError: false,
  ...extra,
});

/** Every projected entry must satisfy the wire contract. */
function valid(entries: readonly TranscriptEntry[]): readonly TranscriptEntry[] {
  for (const entry of entries) {
    const parsed = TranscriptEntry.safeParse(entry);
    if (!parsed.success) throw new Error(`${entry.id}: ${parsed.error.message}`);
  }
  return entries;
}

/** The settled view of one tool call and its result. */
function settled(name: string, args: Record<string, unknown>, result: Partial<OmpMessage> & { text?: string }): ToolCallView {
  const { text = "", ...extra } = result;
  const entries = valid(projectTranscript([assistant([call("c", name, args)]), toolResult("c", name, text, extra)]));
  const entry = entries.find((e) => e.id === "tool:c");
  if (entry?.kind !== "tool") throw new Error("no tool entry");
  return entry.call;
}

describe("entry timestamps", () => {
  test("entries carry their message's time; a tool row carries its result's; untimed messages stay untimed", () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const messages: OmpMessage[] = [
      user("hi", { timestamp: 1_790_597_839_463 }),
      assistant([{ type: "text", text: "reading" }, call("a", "read", { path: "a" })], { timestamp: 1_790_597_842_139 }),
      toolResult("a", "read", "A", { timestamp: 1_790_597_844_427 }),
      user("no clock", { timestamp: "yesterday" }),
    ];
    const entries = valid(projectTranscript(messages));
    expect(entries.map((e) => [e.id, e.timestamp])).toEqual([
      ["m0", iso(1_790_597_839_463)],
      ["m1", iso(1_790_597_842_139)],
      ["tool:a", iso(1_790_597_844_427)],
      ["m3", undefined],
    ]);
    // The live path (call emitted with the assistant message, then replaced by the result) agrees with the snapshot.
    expect(projectMessageAt(messages, 1).find((e) => e.id === "tool:a")?.timestamp).toBe(iso(1_790_597_842_139));
    expect(projectMessageAt(messages, 2)).toEqual([entries[2]!]);
  });
});

describe("user messages", () => {
  test("preserves complete accepted 100k prompts in live and snapshot projections", () => {
    const text = `${"0123456789".repeat(9_999)}end-of-msg`;
    expect(text).toHaveLength(100_000);
    for (const content of [text, [{ type: "text", text }]]) {
      const messages = [user(content, { liveSteered: true })];
      const expected = [{ id: "m0", kind: "user", text, liveSteered: true, partial: false }] satisfies TranscriptEntry[];
      expect(valid(projectMessageAt(messages, 0))).toEqual(expected);
      expect(valid(projectSnapshotTranscript(messages, null).transcript)).toEqual(expected);
    }
  });

  test("marks oversized terminal-origin user turns while retaining the hard cap", () => {
    for (const length of [USER_TEXT_MAX + 1, USER_TEXT_MAX * 10]) {
      const text = "x".repeat(length);
      const marker = `… [${length - USER_TEXT_MAX} more chars]`;
      const expected = [{ id: "m0", kind: "user", text: `${"x".repeat(USER_TEXT_MAX - marker.length)}${marker}`, partial: false }] satisfies TranscriptEntry[];
      expect(valid(projectMessageAt([user(text)], 0))).toEqual(expected);
      expect(valid(projectSnapshotTranscript([user(text)], null).transcript)).toEqual(expected);
    }
  });

  test("does not raise the cap for assistant text", () => {
    const text = "x".repeat(USER_TEXT_MAX);
    const marker = `… [${text.length - TEXT_MAX} more chars]`;
    expect(valid(projectTranscript([assistant([{ type: "text", text }])]))).toEqual([
      { id: "m0", kind: "assistant", markdown: `${"x".repeat(TEXT_MAX - marker.length)}${marker}`, stopReason: "stop", partial: false },
    ]);
  });
});

describe("assistant messages", () => {
  test("become thinking entries, then raw Markdown, then one tool entry per call", () => {
    const markdown = "## Plan\n\n1. **list** files\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```";
    const entries = valid(
      projectTranscript([
        user("list files"),
        assistant([
          { type: "thinking", thinking: "Let me look." },
          { type: "text", text: markdown },
          { type: "text", text: "Second block." },
          call("c1", "bash", { command: "ls -la", i: "Listing" }),
        ]),
      ]),
    );
    expect(entries.map((e) => [e.id, e.kind, e.partial])).toEqual([
      ["m0", "user", false],
      ["m1:think0", "thinking", false],
      ["m1", "assistant", false],
      ["tool:c1", "tool", true],
    ]);
    expect(entries[1]).toEqual({ id: "m1:think0", kind: "thinking", text: "Let me look.", proseOnly: true, hidden: false, partial: false });
    expect(entries[2]).toEqual({ id: "m1", kind: "assistant", markdown: `${markdown}\n\nSecond block.`, stopReason: "toolUse", partial: false });
    expect(entries[3]).toEqual({
      id: "tool:c1",
      kind: "tool",
      partial: true,
      call: {
        toolCallId: "c1",
        toolName: "bash",
        view: "bash",
        args: { command: "ls -la", i: "Listing" },
        phase: "pending",
        command: "ls -la",
        outputTail: "",
        outputTruncated: false,
      },
    });
  });

  test("thinking is prose-only: fences collapse to an ellipsis and empty comment sentinels drop", () => {
    expect(proseOnlyThinking("Plan the edit.\n\n```ts\nconst a = 1;\n```\n<!-- -->\nThen verify")).toBe("Plan the edit...\n\nThen verify");
    expect(proseOnlyThinking("```\ncode only\n```")).toBe("...");
    // A thinking block that is only placeholder dots produces no entry, like the TUI.
    const entries = projectTranscript([assistant([{ type: "thinking", thinking: "..." }, { type: "text", text: "ok" }])]);
    expect(entries.map((e) => e.id)).toEqual(["m0"]);
  });

  test("errors and aborts carry the stop reason; thinking-only turns have no Markdown entry", () => {
    const entries = valid(
      projectTranscript([
        assistant([{ type: "thinking", thinking: "only thinking" }]),
        assistant([{ type: "text", text: "partial answer" }], { stopReason: "error", errorMessage: "rate limited" }),
        assistant([], { stopReason: "aborted" }),
        assistant([], { stopReason: "aborted", errorMessage: "Budget exhausted" }),
      ]),
    );
    expect(entries).toEqual([
      { id: "m0:think0", kind: "thinking", text: "only thinking", proseOnly: true, hidden: false, partial: false },
      { id: "m1", kind: "assistant", markdown: "partial answer", stopReason: "error", errorText: "rate limited", partial: false },
      // OMP `resolveAbortLabel`: a bare abort reads "Operation aborted", a threaded reason verbatim.
      { id: "m2", kind: "assistant", markdown: "", stopReason: "aborted", errorText: "Operation aborted", partial: false },
      { id: "m3", kind: "assistant", markdown: "", stopReason: "aborted", errorText: "Budget exhausted", partial: false },
    ]);
  });

  test("a user interrupt stops quietly, a silent abort and a superseded retry draw nothing, a recovered retry is a note", () => {
    const entries = valid(
      projectTranscript([
        assistant([{ type: "text", text: "half" }], { stopReason: "aborted", errorMessage: "Interrupted by user" }),
        assistant([], { stopReason: "aborted", errorId: 0x0400_0000 }),
        assistant([], { stopReason: "aborted", errorMessage: "__omp.silent_abort__" }),
        assistant([{ type: "text", text: "plan" }], { stopReason: "aborted", errorId: 0x0200_0000 }),
        assistant([], { stopReason: "error", errorMessage: "overloaded", retryRecovery: { status: "superseded", note: "x" } }),
        assistant([], { stopReason: "error", errorMessage: "overloaded", retryRecovery: { status: "recovered", note: "retried \n after  529" } }),
      ]),
    );
    expect(entries).toEqual([
      { id: "m0", kind: "assistant", markdown: "half", stopReason: "aborted", partial: false },
      { id: "m1", kind: "assistant", markdown: "", stopReason: "aborted", partial: false },
      { id: "m3", kind: "assistant", markdown: "plan", partial: false },
      { id: "m5:retry", kind: "notice", level: "info", text: "retried after 529", partial: false },
    ]);
  });

  test("prose after a tool call follows that call (OMP's tool timeline); the stop goes on the last piece", () => {
    const entries = valid(
      projectTranscript([
        assistant(
          [
            { type: "text", text: "Reading first." },
            call("a", "read", { path: "a" }),
            { type: "thinking", thinking: "now b" },
            { type: "text", text: "A looks fine." },
            call("b", "read", { path: "b" }),
            { type: "text", text: "Done." },
          ],
          { stopReason: "stop" },
        ),
        assistant([{ type: "text", text: "Trying" }, call("c", "bash", { command: "x" })], { stopReason: "error", errorMessage: "boom" }),
      ]),
    );
    expect(entries.map((e) => [e.id, e.kind, e.kind === "assistant" ? (e.stopReason ?? null) : null])).toEqual([
      ["m0", "assistant", null],
      ["tool:a", "tool", null],
      ["m0:think0", "thinking", null],
      ["m0:after:a", "assistant", null],
      ["tool:b", "tool", null],
      ["m0:after:b", "assistant", "stop"],
      ["m1", "assistant", null],
      ["tool:c", "tool", null],
      // A turn that ended on a tool call closes after it, so the error sits below the card.
      ["m1:after:c", "assistant", "error"],
    ]);
    expect(entries[3]).toMatchObject({ markdown: "A looks fine." });
    expect(entries[8]).toMatchObject({ markdown: "", errorText: "boom" });
  });

  test("streaming yields partial thinking, Markdown and pending calls under the ids the final message reuses", () => {
    const streaming = assistant([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Work" }, call("t", "read", { path: "a.ts", __partialJson: '{"path":"a.ts"' })]);
    const partial = valid(projectStreaming(streaming, 4));
    expect(partial.map((e) => [e.id, e.partial])).toEqual([
      ["m4:think0", true],
      ["m4", true],
      ["tool:t", true],
    ]);
    // Streaming internals never reach the wire; no stop reason until the message ends.
    expect(partial[1]).toEqual({ id: "m4", kind: "assistant", markdown: "Work", partial: true });
    expect(partial[2]?.kind === "tool" && partial[2].call.args).toEqual({ path: "a.ts" });
    expect(projectStreaming(assistant([{ type: "text", text: "" }]), 4)).toEqual([]);
    expect(projectStreaming(user("x"), 4)).toEqual([]);
  });

  test("a streamed entry the final message dropped settles empty", () => {
    expect(settledEmpty({ id: "m1", kind: "assistant", markdown: "Hel", partial: true, timestamp: "2026-09-28T00:00:00.000Z" })).toEqual({
      id: "m1",
      kind: "assistant",
      markdown: "",
      partial: false,
      timestamp: "2026-09-28T00:00:00.000Z",
    });
    expect(settledEmpty({ id: "m1:think0", kind: "thinking", text: "x", proseOnly: true, hidden: false, partial: true })).toEqual({
      id: "m1:think0",
      kind: "thinking",
      text: "",
      proseOnly: true,
      hidden: false,
      partial: false,
    });
  });
});

describe("tool views", () => {
  test("bash: command, exit code, wall time; OMP's notices leave the output tail", () => {
    const view = settled("bash", { command: "ls -la" }, { text: "total 4\nREADME.md\n\n\nWall time: 0.12 seconds", details: { timeoutSeconds: 300, wallTimeMs: 120.9 } });
    expect(view).toEqual({
      toolCallId: "c",
      toolName: "bash",
      view: "bash",
      args: { command: "ls -la" },
      phase: "success",
      isError: false,
      command: "ls -la",
      wallTimeMs: 120.9,
      outputTail: "total 4\nREADME.md",
      outputTruncated: false,
    });
    const failed = settled("bash", { command: "false" }, { text: "boom\nCommand exited with code 2", isError: true });
    expect([failed.phase, failed.view === "bash" && failed.exitCode, failed.contentText]).toEqual(["error", 2, undefined]);
    const long = settled("bash", { command: "yes" }, { text: `${"a".repeat(100)}${"b".repeat(TOOL_PARTIAL_TAIL_MAX)}` });
    expect(long.view === "bash" && [long.outputTail, long.outputTruncated]).toEqual(["b".repeat(TOOL_PARTIAL_TAIL_MAX), true]);
  });

  test("read: target path, selector and a numbered preview from OMP's displayContent", () => {
    const view = settled(
      "read",
      { path: "src/app.ts:10-12" },
      { text: "a\nb\nc", details: { totalLines: 40, displayContent: { text: "a\nb\nc", startLine: 10, lineNumbers: [10, 11, 12] } } },
    );
    expect(view.view === "read" && view.targets).toEqual([{ path: "src/app.ts", selector: "10-12", previewText: "a\nb\nc", startLine: 10, totalLines: 40 }]);
    expect(view.contentText).toBeUndefined();
    const url = settled("read", { path: "https://example.com:8080/x" }, { text: "page", details: { contentType: "text/html" } });
    expect(url.view === "read" && url.targets[0]).toEqual({ path: "https://example.com:8080/x", contentType: "text/html" });
  });

  test("write: path, line count and a head preview of the content", () => {
    const view = settled("write", { path: "run.sh", content: "#!/bin/sh\necho hi\n" }, { text: "Wrote run.sh", details: { madeExecutable: true } });
    expect(view.view === "write" && [view.path, view.lineCount, view.previewText, view.madeExecutable]).toEqual(["run.sh", 2, "#!/bin/sh\necho hi\n", true]);
  });

  test("edit: OMP's numbered diff becomes unified hunks with counts", () => {
    const diff =
      " 1|# OMP Mobile disposable workspace\n 2|\n 3|Scratch directory.\n+4|\n+5|Appended by the demo.";
    const view = settled("edit", { path: "README.md", old_string: "Scratch directory.", new_string: "…" }, {
      text: "[README.md]\n1:# …",
      details: { diff, firstChangedLine: 4, op: "update", path: "/tmp/w/README.md" },
    });
    expect(view.view === "edit" && view.files).toEqual([
      {
        path: "README.md",
        op: "update",
        diff: "@@ -1,3 +1,5 @@\n # OMP Mobile disposable workspace\n \n Scratch directory.\n+\n+Appended by the demo.",
        additions: 2,
        deletions: 0,
      },
    ]);
    expect(view.contentText).toBeUndefined();
  });

  test("edit: multi-file results, gaps, removals and an apply_patch failure", () => {
    expect(numberedDiffToUnified(" 3|a\n-4|old\n+4|new\n 5|b\n\n 20|c\n+21|added\n 21|d")).toEqual({
      diff: "@@ -3,3 +3,3 @@\n a\n-old\n+new\n b\n@@ -20,2 +20,3 @@\n c\n+added\n d",
      additions: 2,
      deletions: 1,
    });
    // Insertions join the following context row; line offsets carry across hunks (a net +2 shifts the next new start).
    expect(numberedDiffToUnified("+1|x\n+2|y\n 1|a\n\n 9|z\n-10|gone").diff).toBe("@@ -1,1 +1,3 @@\n+x\n+y\n a\n@@ -9,2 +11,1 @@\n z\n-gone");
    expect(numberedDiffToUnified(" 7|a\n+8|tail").diff).toBe("@@ -7,1 +7,2 @@\n a\n+tail");
    expect(numberedDiffToUnified("+3|only").diff).toBe("@@ -2,0 +3,1 @@\n+only");
    const multi = settled("apply_patch", { input: "*** Begin Patch" }, {
      text: "ok",
      details: {
        diff: "",
        perFileResults: [
          { path: "a.ts", diff: "-1|x\n+1|y", op: "update" },
          { path: "b.ts", diff: "", op: "delete" },
          { path: "c.ts", diff: "", displayErrorText: "anchor not found" },
        ],
      },
    });
    expect(multi.view === "edit" && [multi.toolName, multi.phase, multi.files]).toEqual([
      "apply_patch",
      "warning",
      [
        { path: "a.ts", op: "update", diff: "@@ -1,1 +1,1 @@\n-x\n+y", additions: 1, deletions: 1 },
        { path: "b.ts", op: "delete", diff: "" },
        { path: "c.ts", diff: "", error: "anchor not found" },
      ],
    ]);
    const failed = settled("apply_patch", { input: "*** Begin Patch\n*** Update File: src/x.ts\n@@\n" }, { text: "path is required.", isError: true, details: {} });
    expect(failed.view === "edit" && [failed.phase, failed.contentText, failed.files]).toEqual([
      "error",
      "path is required.",
      [{ path: "src/x.ts", diff: "", error: "path is required." }],
    ]);
  });

  test("grep: counts and OMP's display listing; missing paths are a warning", () => {
    const view = settled("grep", { pattern: "OMP", path: "." }, {
      text: "# README.md\n*1|# OMP",
      details: { matchCount: 1, fileCount: 1, displayContent: "# README.md\n*1│# OMP", missingPaths: ["gone/"] },
    });
    expect(view.view === "grep" && [view.phase, view.pattern, view.matchCount, view.fileCount, view.displayText, view.missingPaths]).toEqual([
      "warning",
      "OMP",
      1,
      1,
      "# README.md\n*1│# OMP",
      ["gone/"],
    ]);
  });

  test("glob and find list their paths", () => {
    const glob = settled("glob", { path: "**/*.ts" }, { text: "a.ts\nb.ts\n", details: {} });
    expect(glob.view === "glob" && [glob.pattern, glob.paths]).toEqual(["**/*.ts", ["a.ts", "b.ts"]]);
    const find = settled("find", { query: "session store" }, { text: "…", details: { query: "session store", hits: [{ rel: "src/store.ts" }, { rel: "src/a.ts" }] } });
    expect(find.view === "find" && [find.query, find.hits]).toEqual(["session store", ["src/store.ts", "src/a.ts"]]);
  });

  test("task: subagent progress (chronological output) and settled results with spawn names", () => {
    const progress = {
      index: 0,
      id: "ReadmeScout",
      agent: "sonic",
      agentSource: "bundled",
      status: "running",
      task: "Complete assignment thoroughly:\n\nRead README.md",
      assignment: "Read README.md",
      currentTool: "read",
      recentTools: [],
      recentOutput: ["newest", "older"],
      toolCount: 1,
      requests: 1,
      tokens: 20,
      cost: 0,
      durationMs: 800,
      retryState: { attempt: 1, maxAttempts: 3, delayMs: 500, errorMessage: "429", startedAtMs: 1 },
    };
    const args = { context: "ctx", tasks: [{ agent: "sonic", name: "ReadmeScout", task: "Read README.md", solutionSpace: "one" }] };
    const running = projectToolProgress([assistant([call("c", "task", args)])], {
      toolCallId: "c",
      partialResult: { content: [{ type: "text", text: "" }], details: { projectAgentsDir: null, results: [], totalDurationMs: 800, progress: [progress] } },
    });
    valid([running]);
    expect(running.kind === "tool" && running.partial).toBe(true);
    const view = running.kind === "tool" ? running.call : undefined;
    expect(view?.view === "task" && [view.phase, view.agent, view.name, view.task, view.progress]).toEqual([
      "partial",
      "sonic",
      "ReadmeScout",
      "Read README.md",
      [
        {
          id: "ReadmeScout",
          index: 0,
          agent: "sonic",
          name: "ReadmeScout",
          agentSource: "bundled",
          status: "running",
          task: "Read README.md",
          currentTool: "read",
          recentOutput: ["older", "newest"],
          toolCount: 1,
          requests: 1,
          tokens: 20,
          cost: 0,
          durationMs: 800,
          retryState: { attempt: 1, maxAttempts: 3, delayMs: 500, errorMessage: "429" },
        },
      ],
    ]);
    const done = settled("task", args, {
      text: "summary",
      details: {
        results: [
          { index: 0, id: "ReadmeScout", agent: "sonic", exitCode: 0, output: "README: scratch", stderr: "", truncated: false, durationMs: 900, tokens: 30 },
          { index: 1, id: "Other", agent: "task", exitCode: 1, output: "", stderr: "", truncated: false, durationMs: 5, error: "crashed" },
        ],
        progress: [{ ...progress, status: "completed" }],
      },
    });
    expect(done.view === "task" && [done.phase, done.results]).toEqual([
      "warning",
      [
        { id: "ReadmeScout", index: 0, agent: "sonic", name: "ReadmeScout", status: "completed", exitCode: 0, output: "README: scratch", outputTruncated: false, durationMs: 900, tokens: 30 },
        { id: "Other", index: 1, agent: "task", status: "failed", exitCode: 1, output: "", outputTruncated: false, error: "crashed", durationMs: 5 },
      ],
    ]);
  });

  test("a parked background job stays partial until an update reports it completed", () => {
    const messages = [assistant([call("c", "task", { agent: "sonic", task: "t" })])];
    const parked = { projectAgentsDir: null, results: [], totalDurationMs: 0, progress: [], async: { state: "running", jobId: "J", type: "task" } };
    const [entry] = projectMessageAt([...messages, toolResult("c", "task", "Spawned agent", { details: parked })], 1);
    expect(entry?.kind === "tool" && [entry.partial, entry.call.phase, entry.call.async]).toEqual([true, "running", { state: "running", jobId: "J", type: "task" }]);
    const finished = projectToolProgress(messages, {
      toolCallId: "c",
      partialResult: { content: [{ type: "text", text: "done" }], details: { ...parked, async: { state: "completed", jobId: "J", type: "task" } } },
    });
    expect(finished.kind === "tool" && [finished.partial, finished.call.phase]).toEqual([false, "success"]);
  });

  test("a rebuilt transcript settles a parked task from OMP's later async-result delivery", () => {
    const args = { tasks: [{ agent: "sonic", name: "ReadmeScout", task: "Summarize README.md" }, { agent: "sonic", name: "Linter", task: "Lint" }] };
    const row = (id: string, index: number) => ({ index, id, agent: "sonic", status: "pending", task: "t", toolCount: 0, requests: 0, tokens: 0, cost: 0, durationMs: 0 });
    // The persisted result is OMP's dispatch-time snapshot: members pending, job running.
    const parked = { results: [], totalDurationMs: 0, progress: [row("ReadmeScout", 0), row("Linter", 1)], async: { state: "running", jobId: "ReadmeScout", type: "task" } };
    const delivery = (jobs: { jobId: string; durationMs: number; status: string }[]): OmpMessage => ({
      role: "custom",
      customType: "async-result",
      display: true,
      content: `<system-notice>\n${jobs.map((j) => `<task-result id="${j.jobId}" agent="sonic" status="${j.status}" duration="1s">\n<output>\nok\n</output>\n</task-result>`).join("\n")}\n</system-notice>`,
      details: { jobs: jobs.map((j) => ({ jobId: j.jobId, type: "task", label: j.jobId, durationMs: j.durationMs })) },
    });
    const history = [assistant([call("c", "task", args)]), toolResult("c", "task", "Spawned 2 agents", { details: parked }), assistant([{ type: "text", text: "Waiting." }])];
    const taskCall = (messages: OmpMessage[]) => {
      const entry = valid(projectTranscript(messages)).find((e) => e.id === "tool:c");
      if (entry?.kind !== "tool" || entry.call.view !== "task") throw new Error("no task entry");
      return { partial: entry.partial, phase: entry.call.phase, async: entry.call.async?.state, members: entry.call.progress.map((p) => [p.id, p.status, p.durationMs]) };
    };
    // No delivery yet: still running, as OMP persisted it.
    expect(taskCall(history)).toEqual({ partial: true, phase: "running", async: "running", members: [["ReadmeScout", "pending", 0], ["Linter", "pending", 0]] });
    // One job delivered: that member settles with the job's duration; the job keeps running.
    const first = [...history, delivery([{ jobId: "ReadmeScout", durationMs: 2485, status: "completed" }])];
    expect(taskCall(first)).toEqual({ partial: true, phase: "running", async: "running", members: [["ReadmeScout", "completed", 2485], ["Linter", "pending", 0]] });
    // Both delivered (a later batch; OMP's `failed (exit 1)` status) → the job settles, as failed.
    const both = [...first, delivery([{ jobId: "Linter", durationMs: 900, status: "failed (exit 1)" }])];
    expect(taskCall(both)).toEqual({ partial: false, phase: "error", async: "failed", members: [["ReadmeScout", "completed", 2485], ["Linter", "failed", 900]] });
    // A delivery before the result (an earlier job reusing the id) does not settle it.
    expect(taskCall([delivery([{ jobId: "ReadmeScout", durationMs: 1, status: "completed" }]), ...history])).toEqual(taskCall(history));
  });

  test("a lone parked task settles by its primary job id, completed without an envelope", () => {
    const parked = { results: [], progress: [{ index: 0, id: "Scout", agent: "sonic", status: "pending", task: "t", durationMs: 0 }], async: { state: "running", jobId: "Scout-2", type: "task" } };
    const entries = valid(
      projectTranscript([
        assistant([call("c", "task", { agent: "sonic", name: "Scout", task: "t" })]),
        toolResult("c", "task", "Spawned", { details: parked }),
        { role: "custom", customType: "async-result", display: true, content: "done", details: { jobs: [{ jobId: "Scout-2", type: "task", durationMs: 1200 }] } },
      ]),
    );
    const entry = entries.find((e) => e.id === "tool:c");
    expect(entry?.kind === "tool" && entry.call.view === "task" && [entry.partial, entry.call.phase, entry.call.async?.state, entry.call.progress[0]?.status, entry.call.progress[0]?.durationMs]).toEqual([
      false,
      "success",
      "completed",
      "completed",
      1200,
    ]);
  });

  test("web_search, eval, todo and ask carry their typed fields", () => {
    const web = settled("web_search", { query: "zod" }, {
      text: "…",
      details: { response: { provider: "exa", answer: "A schema library.", sources: [{ title: "Zod", url: "https://zod.dev", snippet: "TS-first" }] } },
    });
    expect(web.view === "web_search" && [web.query, web.provider, web.answer, web.sources]).toEqual([
      "zod",
      "exa",
      "A schema library.",
      [{ title: "Zod", url: "https://zod.dev", snippet: "TS-first" }],
    ]);
    const evalView = settled("eval", { input: "1+1" }, {
      text: "2",
      details: { language: "python", cells: [{ index: 0, code: "1+1", output: "2", status: "complete", durationMs: 3 }] },
    });
    expect(evalView.view === "eval" && [evalView.language, evalView.cells]).toEqual(["python", [{ index: 0, code: "1+1", output: "2", status: "complete" }]]);
    const todo = settled("todo", { op: "start" }, {
      text: "ok",
      details: { op: "start", storage: "session", phases: [{ name: "Build", tasks: [{ content: "Wire", status: "in_progress" }, { content: "Ship", status: "blocked", blocker: "CI" }] }] },
    });
    expect(todo.view === "todo" && todo.phases).toEqual([
      { name: "Build", tasks: [{ content: "Wire", status: "in_progress" }, { content: "Ship", status: "blocked", blocker: "CI" }] },
    ]);
    const ask = settled("ask", { question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }, {
      text: "User selected: Yes",
      details: { question: "Proceed?", options: ["Yes", "No"], selectedOptions: ["Yes"], timedOut: true },
    });
    expect(ask.view === "ask" && [ask.phase, ask.questions]).toEqual(["warning", [{ question: "Proceed?", options: ["Yes", "No"], selected: ["Yes"], timedOut: true }]]);
    const html = `<form><fieldset><legend>Env?</legend><label><input type="radio" name="env" value="prod"> Prod</label><label><input type="radio" name="env" value="dev"> Dev</label></fieldset><label>Note <input type="text" name="note"></label></form>`;
    const ask19 = settled("ask", { html }, {
      text: 'User answers:\n{\n  "env": "prod",\n  "note": "now"\n}',
      details: {
        answers: [
          { name: "env", question: "Env?", answer: "Prod" },
          { name: "note", question: "Note", answer: "now" },
        ],
        notes: [{ name: "env", question: "Env?", option: "Prod", value: "prod", text: "canary first" }],
      },
    });
    expect(ask19.view === "ask" && [ask19.phase, ask19.questions]).toEqual([
      "success",
      [
        { id: "env", question: "Env?", options: ["Prod", "Dev"], multi: false, selected: ["Prod"], note: "Prod: canary first" },
        { id: "note", question: "Note", options: [], customInput: "now" },
      ],
    ]);
  });

  test("unknown tools get the generic view; oversized details and long args are bounded", () => {
    const view = settled("lsp", { q: "x".repeat(ARG_STRING_MAX * 2) }, { text: "3 results", details: { items: [1, 2, 3] } });
    expect(view.view === "generic" && [view.toolName, view.contentText, view.details]).toEqual(["lsp", "3 results", { items: [1, 2, 3] }]);
    const q = view.args && typeof view.args === "object" && "q" in view.args && typeof view.args.q === "string" ? view.args.q : "";
    expect([q.length, q.endsWith("more chars]")]).toEqual([ARG_STRING_MAX, true]);
    const huge = settled("custom_tool", {}, { text: "x".repeat(TOOL_RESULT_MAX * 3), details: { blob: "y".repeat(20_000) } });
    expect(huge.view === "generic" && [huge.details, huge.contentText?.length]).toEqual([undefined, TOOL_RESULT_MAX]);
  });

  test("MCP tools get OMP's server/tool card: names from the result details, else from the minted name", () => {
    // tool-bridge.ts mints `mcp__<server>_<tool>`; MCPToolDetails carries serverName/mcpToolName and rawContent.
    const done = settled("mcp__github_search_code", { q: "x" }, {
      text: "3 results",
      details: { serverName: "github", mcpToolName: "search_code", rawContent: [{ type: "text", text: "3 results" }], structuredContent: { total: 3 } },
    });
    expect(done.view === "mcp" && [done.server, done.tool, done.contentText, done.details]).toEqual(["github", "search_code", "3 results", { structuredContent: { total: 3 } }]);
    const pending = valid(projectTranscript([assistant([call("p", "mcp__github_search_code", { q: "x" })])]))[0];
    expect(pending?.kind === "tool" && pending.call.view === "mcp" && [pending.call.server, pending.call.tool]).toEqual(["github", "search_code"]);
  });

  test("wait gets OMP's poll card from its coordination details", () => {
    const empty = settled("wait", {}, { text: "Wait limit reached; background work may still be running.", details: { op: "wait", jobs: [] } });
    // OMP paints ⚠ Wait over its text when nothing was watched.
    expect(empty.view === "wait" && [empty.phase, empty.jobs, empty.agents, empty.contentText]).toEqual(["warning", [], [], "Wait limit reached; background work may still be running."]);
    const jobs = settled("wait", { ids: ["Scout", "build"] }, {
      text: "…",
      details: {
        op: "wait",
        jobs: [
          { id: "Scout", type: "task", status: "completed", label: "Scout", durationMs: 2485, resultText: '<task-result id="Scout" status="completed">\n<output>\nREADME summary\n</output>\n</task-result>' },
          { id: "build", type: "bash", status: "failed", label: "bun run build", durationMs: 900, exitCode: 1, errorText: "tsc failed" },
        ],
      },
    });
    expect(jobs.view === "wait" && [jobs.phase, jobs.jobs]).toEqual([
      "warning",
      [
        { id: "Scout", type: "task", status: "completed", label: "Scout", durationMs: 2485, resultText: "README summary" },
        { id: "build", type: "bash", status: "failed", label: "bun run build", durationMs: 900, exitCode: 1, errorText: "tsc failed" },
      ],
    ]);
    const message = settled("wait", {}, { text: "…", details: { op: "wait", jobs: [], waited: { id: "1", from: "Scout", to: "Main", body: "found it", ts: 1, replyTo: "0" } } });
    expect(message.view === "wait" && [message.phase, message.waited]).toEqual(["success", { from: "Scout", body: "found it", reply: true }]);
    const interrupted = settled("wait", {}, { text: "Wait interrupted by message.", details: { op: "wait", jobs: [], interrupted: true } });
    expect(interrupted.view === "wait" && [interrupted.phase, interrupted.interrupted]).toEqual(["success", true]);
  });

  test("a result whose call is not in history still becomes a typed tool entry", () => {
    const entries = valid(projectTranscript([toolResult("gone", "grep", "late output")]));
    expect(entries[0]?.kind === "tool" && [entries[0].id, entries[0].call.view, entries[0].call.phase]).toEqual(["tool:gone", "grep", "success"]);
  });

  test("tool result images become their own image entries", () => {
    const entries = valid(
      projectTranscript([
        assistant([call("s", "browser")]),
        { role: "toolResult", toolCallId: "s", toolName: "browser", content: [{ type: "text", text: "shot" }, { type: "image", data: "AAAA", mimeType: "image/png" }], isError: false },
      ]),
    );
    expect(entries.map((e) => [e.id, e.kind])).toEqual([
      ["tool:s", "tool"],
      ["tool:s:img0", "image"],
    ]);
    expect(entries[1]).toEqual({ id: "tool:s:img0", kind: "image", mimeType: "image/png", source: "tool", toolCallId: "s", partial: false });
  });
});

describe("other message kinds", () => {
  test("user blocks, synthetic and steered turns; developer reminders draw nothing, like OMP", () => {
    expect(
      valid(
        projectTranscript([
          user([
            { type: "text", text: "see" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
          ]),
          user("continue", { synthetic: true }),
          { role: "developer", content: [{ type: "text", text: "<system-reminder>nag</system-reminder>" }] },
          user("also this", { liveSteered: true }),
        ]),
      ),
    ).toEqual([
      { id: "m0", kind: "user", text: "see\n[image]", partial: false },
      { id: "m1", kind: "user", text: "continue", synthetic: true, partial: false },
      { id: "m3", kind: "user", text: "also this", liveSteered: true, partial: false },
    ]);
  });

  test("hidden custom messages are omitted; displayed ones, dividers and shell runs keep their kinds", () => {
    const entries = valid(
      projectTranscript([
        { role: "custom", customType: "x", content: "hidden", display: false },
        { role: "custom", customType: "async-result", content: "<system-notice>\nBackground job J has completed.\n\njob done\n</system-notice>", display: true, details: { jobs: [{ jobId: "J" }] } },
        { role: "custom", customType: "handoff", content: "<handoff-context>doc</handoff-context>", display: true },
        { role: "bashExecution", command: "echo hi", output: "hi", exitCode: 2, cancelled: false, truncated: false, excludeFromContext: true },
        { role: "pythonExecution", code: "print(1)", output: "1", exitCode: 0, cancelled: false, truncated: false },
        { role: "compactionSummary", summary: "long", shortSummary: "short", tokensBefore: 256_000, tokensAfter: 20_000, method: "compacted" },
        { role: "branchSummary", summary: "tried X", fromId: "root" },
        { role: "fileMention", files: [{ path: "a.ts" }, { path: "b.ts" }] },
        { role: "mystery", content: "?" },
      ]),
    );
    expect(entries).toEqual([
      { id: "m1", kind: "custom", customType: "async-result", text: "Background job J has completed.\n\njob done", details: { jobs: [{ jobId: "J" }] }, presentation: "framed", partial: false },
      // OMP `extractHandoffDocument`: the tags are not part of the document.
      { id: "m2", kind: "handoff", document: "doc", partial: false },
      { id: "m3", kind: "bashExecution", command: "echo hi", output: "hi", exitCode: 2, cancelled: false, excludeFromContext: true, partial: false },
      { id: "m4", kind: "pythonExecution", code: "print(1)", output: "1", exitCode: 0, cancelled: false, partial: false },
      { id: "m5", kind: "compaction", method: "compacted", summary: "long", shortSummary: "short", tokensBefore: 256_000, tokensAfter: 20_000, partial: false },
      { id: "m6", kind: "branchSummary", summary: "tried X", fromId: "root", partial: false },
      { id: "m7", kind: "fileMention", files: [{ path: "a.ts" }, { path: "b.ts" }], partial: false },
      { id: "m8", kind: "custom", customType: "role:mystery", text: "?", presentation: "framed", partial: false },
    ]);
  });
});

/** A displayed custom message as OMP records it (`CustomMessage`, tui/src/chat/messages.ts). */
const custom = (customType: string, content: string, details?: unknown, extra: Record<string, unknown> = {}): OmpMessage => ({
  role: "custom",
  customType,
  content,
  display: true,
  ...(details === undefined ? {} : { details }),
  attribution: "agent",
  ...extra,
});

describe("OMP's designed custom cards", () => {
  test("advisor notes come from details, never the model-facing <advisory> XML; old sessions parse the XML", () => {
    // session-advisors.ts: content = formatAdvisorBatchContent(notes), details = { notes }.
    const xml =
      '<advisory severity="blocker" guidance="weigh, don\'t blindly obey">\nTests &amp; types fail\n</advisory>\n' +
      '<advisory advisor="Perf" severity="nit" guidance="weigh, don\'t blindly obey">\nCache &lt;this&gt;\n</advisory>';
    const notes = [{ note: "Tests & types fail", severity: "blocker" as const }, { note: "Cache <this>", severity: "nit" as const, advisor: "Perf" }];
    const entries = valid(projectTranscript([custom("advisor", xml, { notes }), custom("advisor", xml), custom("advisor", "no notes here")]));
    expect(entries).toEqual([
      { id: "m0", kind: "advisor", notes, blockerCount: 1, partial: false },
      { id: "m1", kind: "advisor", notes, blockerCount: 1, partial: false },
    ]);
  });

  test("tan dispatch and launch completions are status lines; the <system-notice> content is never carried", () => {
    const entries = valid(
      projectTranscript([
        custom("background-tan-dispatch", "<system-notice>Tangent dispatched as job T1…</system-notice>", {
          jobId: "T1",
          work: "Investigate   the flaky\tintegration test in the companion and report back what broke",
          sessionFile: "/s/T1.jsonl",
        }),
        custom("launch-completion", "<system-notice>2 supervised processes exited</system-notice>", {
          daemons: [
            { name: "web", state: "exited", exitCode: 0, startedAt: 1000, exitedAt: 5000 },
            { name: "worker", state: "failed", exitCode: 3 },
          ],
        }),
      ]),
    );
    expect(entries).toEqual([
      { id: "m0", kind: "status", label: "Tangent dispatched", tone: "neutral", tag: "task", jobId: "T1", detail: "Investigate the flaky integration test in the companion…", partial: false },
      { id: "m1", kind: "status", label: "Supervised process completed", tone: "success", jobId: "web", exitCode: 0, durationMs: 4000, partial: false },
      { id: "m1:status1", kind: "status", label: "Supervised process failed", tone: "failure", jobId: "worker", exitCode: 3, partial: false },
    ]);
  });

  test("IRC traffic is a card with the peer's body only", () => {
    // irc-bridge.ts (incoming: details.message), irc/bus.ts (relay: details.body), task/workpool.ts (workpool).
    const entries = valid(
      projectTranscript([
        custom("irc:incoming", "<system-notice>IRC from `A`…</system-notice>", { id: "i1", from: "A", message: "ping", replyTo: "i0" }),
        custom("irc:relay", "[IRC `A` → `B`]\n\nhello B", { from: "A", to: "B", body: "hello B" }),
        custom("irc:workpool", "[pool p → W1]\n\ndo X", { pool: "p", from: "pool:p", to: "W1", body: "do X", mode: "dispatched" }),
      ]),
    );
    expect(entries).toEqual([
      { id: "m0", kind: "irc", direction: "incoming", from: "A", body: "ping", reply: true, partial: false },
      { id: "m1", kind: "irc", direction: "relay", from: "A", to: "B", body: "hello B", partial: false },
      { id: "m2", kind: "irc", direction: "workpool", from: "pool:p", to: "W1", pool: "p", mode: "dispatched", body: "do X", partial: false },
    ]);
  });

  test("late diagnostics, collab and skill prompts, framed and accent fallbacks", () => {
    const entries = valid(
      projectTranscript([
        custom("lsp-late-diagnostic", "Late diagnostics: …", { files: [{ path: "a.ts", summary: "1 error", errored: true, messages: ["a.ts:3:1 error TS2304"] }] }),
        custom("collab-prompt", "please review", { from: " Ana " }, { attribution: "user" }),
        custom("skill-prompt", "# Commit skill\nSteps…", { name: "commit", path: "/s/commit/SKILL.md", args: "fix", prompt: "/skill:commit fix", lineCount: 2 }, { attribution: "user" }),
        custom("live-delegation", "Delegated **x** to W1"),
        { role: "hookMessage", customType: "lint-hook", content: "Lint passed", display: true },
        custom("collab-entry-too-large", "Entry omitted: 3 MB exceeds the replication limit."),
      ]),
    );
    expect(entries).toEqual([
      { id: "m0", kind: "diagnostics", title: "Late diagnostics", files: [{ path: "a.ts", summary: "1 error", errored: true, messages: ["a.ts:3:1 error TS2304"] }], partial: false },
      { id: "m1", kind: "collabPrompt", from: "Ana", text: "please review", partial: false },
      {
        id: "m2",
        kind: "skillPrompt",
        name: "commit",
        path: "/s/commit/SKILL.md",
        args: "fix",
        prompt: "/skill:commit fix",
        lineCount: 2,
        text: "# Commit skill\nSteps…",
        attribution: "user",
        partial: false,
      },
      { id: "m3", kind: "custom", customType: "live-delegation", text: "Delegated **x** to W1", presentation: "accent", partial: false },
      { id: "m4", kind: "custom", customType: "lint-hook", text: "Lint passed", presentation: "framed", partial: false },
      { id: "m5", kind: "notice", level: "warning", text: "Entry omitted: 3 MB exceeds the replication limit.", partial: false },
    ]);
  });

  test("file mentions keep OMP's per-file facts (line count, skip reason, size, image)", () => {
    const entries = valid(
      projectTranscript([
        {
          role: "fileMention",
          files: [
            { path: "src/a.ts", content: "x", lineCount: 12 },
            { path: "big.bin", content: "", byteSize: 4_000_000, skippedReason: "binary" },
            { path: "shot.png", content: "", image: { type: "image", data: "", mimeType: "image/png" } },
          ],
        },
      ]),
    );
    expect(entries).toEqual([
      {
        id: "m0",
        kind: "fileMention",
        files: [{ path: "src/a.ts", lineCount: 12 }, { path: "big.bin", skippedReason: "binary", byteSize: 4_000_000 }, { path: "shot.png", image: true }],
        partial: false,
      },
    ]);
  });
});

describe("projectTranscript merging", () => {
  test("results replace their pending call in place, in call order; unanswered calls stay pending", () => {
    const entries = valid(projectTranscript([assistant([call("a", "read", { path: "x" }), call("b", "read", { path: "y" })]), toolResult("b", "read", "Y")]));
    expect(entries.map((e) => [e.id, e.partial, e.kind === "tool" && e.call.phase])).toEqual([
      ["tool:a", true, "pending"],
      ["tool:b", false, "success"],
    ]);
  });

  test("the streaming message is projected at the next position, never duplicated once appended", () => {
    const history = [user("hi")];
    const streaming = assistant([{ type: "text", text: "Hel" }]);
    expect(projectTranscript(history, streaming)).toEqual([
      { id: "m0", kind: "user", text: "hi", partial: false },
      { id: "m1", kind: "assistant", markdown: "Hel", partial: true },
    ]);
    expect(projectTranscript([...history, streaming], streaming).map((e) => [e.id, e.partial])).toEqual([
      ["m0", false],
      ["m1", false],
    ]);
  });

  test("snapshot ids stay unique when a provider repeats a tool call id", () => {
    const entries = projectTranscript([assistant([call("dup", "read")]), assistant([call("dup", "read")]), toolResult("dup", "read", "ok")]);
    expect(entries.map((e) => [e.id, e.partial])).toEqual([["tool:dup", false]]);
  });
});

describe("projectSnapshotTranscript", () => {
  test("keeps the newest 200 entries with full-history ids and counts the rest", () => {
    const messages = Array.from({ length: 250 }, (_, index) => user(`u${index}`));
    const { transcript, truncatedBefore } = projectSnapshotTranscript(messages, assistant([{ type: "text", text: "typing" }]));
    expect(transcript).toHaveLength(SNAPSHOT_TRANSCRIPT_MAX);
    expect(truncatedBefore).toBe(51);
    expect(transcript[0]).toEqual({ id: "m51", kind: "user", text: "u51", partial: false });
    // The streaming partial keeps the id its `message_end` append will reuse.
    expect(transcript.at(-1)).toEqual({ id: "m250", kind: "assistant", markdown: "typing", partial: true });
  });

  test("a tool result after the cut still merges into its call's entry", () => {
    const messages = [assistant([call("c", "bash", { command: "make" })]), user("one"), user("two"), toolResult("c", "bash", "built")];
    const { transcript, truncatedBefore } = projectSnapshotTranscript(messages, null, 3);
    expect(truncatedBefore).toBe(0);
    expect(transcript[0]?.kind === "tool" && [transcript[0].partial, transcript[0].call.view === "bash" && transcript[0].call.outputTail]).toEqual([false, "built"]);
    expect(projectSnapshotTranscript(messages, null, 2).transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
  });
});

describe("projectToolProgress", () => {
  test("start is running with the authoritative args; an update without a known call uses the event's name and args", () => {
    const messages = [assistant([call("c", "bash", { command: "sleep 1; echo" })], { timestamp: 1_790_597_842_139 })];
    const started = projectToolProgress(messages, { toolCallId: "c", toolName: "bash", args: { command: "sleep 1; echo" } });
    expect(started.kind === "tool" && [started.partial, started.call.phase, started.timestamp]).toEqual([true, "running", new Date(1_790_597_842_139).toISOString()]);
    const orphan = projectToolProgress([], { toolCallId: "c9", toolName: "python", args: { code: "run()" }, partialResult: { content: [{ type: "text", text: "step 1" }] } });
    valid([orphan]);
    expect(orphan).toEqual({
      id: "tool:c9",
      kind: "tool",
      partial: true,
      call: { toolCallId: "c9", toolName: "python", view: "generic", args: { code: "run()" }, phase: "partial", contentText: "step 1" },
    });
  });

  test("streaming bash output keeps its newest tail", () => {
    const output = `${"a".repeat(100)}${"b".repeat(TOOL_PARTIAL_TAIL_MAX)}`;
    const entry = projectToolProgress([], { toolCallId: "c1", toolName: "bash", partialResult: { content: [{ type: "text", text: output }] } });
    expect(entry.kind === "tool" && entry.call.view === "bash" && [entry.call.phase, entry.call.outputTail.length, entry.call.outputTruncated]).toEqual([
      "partial",
      TOOL_PARTIAL_TAIL_MAX,
      true,
    ]);
  });
});
