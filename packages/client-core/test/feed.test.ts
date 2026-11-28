import { describe, expect, test } from "bun:test";
import type { SubagentProgress, ToolCallView, TranscriptEntry } from "@omp-mobile/contracts";
import {
  LIVE_ACTIVITY_ROW_ID,
  compactionLabel,
  deriveFeed,
  releasableHeldTurns,
  settledTurnEnds,
  type DeriveFeedOptions,
  type FeedRow,
} from "../src";

const none: ReadonlySet<string> = new Set();
const opts = (extra: Partial<DeriveFeedOptions> = {}): DeriveFeedOptions => ({
  expandedGroupIds: none,
  expandedReasoningIds: none,
  ...extra,
});

const user = (id: string, text = "go", timestamp?: string): TranscriptEntry => ({
  id,
  kind: "user",
  text,
  partial: false,
  ...(timestamp ? { timestamp } : {}),
});
const assistant = (id: string, markdown: string, partial = false, timestamp?: string): TranscriptEntry => ({
  id,
  kind: "assistant",
  markdown,
  partial,
  ...(timestamp ? { timestamp } : {}),
});
const thought = (id: string, text: string, partial = false): TranscriptEntry => ({
  id,
  kind: "thinking",
  text,
  proseOnly: true,
  hidden: false,
  partial,
});

type Phase = ToolCallView["phase"];
const tool = (call: ToolCallView, partial = false, timestamp?: string): TranscriptEntry => ({
  id: `tool:${call.toolCallId}`,
  kind: "tool",
  partial,
  call,
  ...(timestamp ? { timestamp } : {}),
});
const bash = (id: string, command: string, phase: Phase = "success", exitCode?: number): TranscriptEntry =>
  tool(
    {
      view: "bash",
      toolName: "bash",
      toolCallId: id,
      args: { command },
      phase,
      command,
      outputTail: "",
      outputTruncated: false,
      ...(exitCode !== undefined ? { exitCode } : {}),
    },
    phase === "running" || phase === "partial",
  );
const read = (id: string, path: string): TranscriptEntry =>
  tool({ view: "read", toolName: "read", toolCallId: id, args: { path }, phase: "success", targets: [{ path }] });
const edit = (id: string, path: string, diff: string): TranscriptEntry =>
  tool({ view: "edit", toolName: "edit", toolCallId: id, args: { path }, phase: "success", files: [{ path, diff }] });
const write = (id: string, path: string, lineCount: number): TranscriptEntry =>
  tool({ view: "write", toolName: "write", toolCallId: id, args: { path }, phase: "success", path, lineCount });
const member = (id: string, status: SubagentProgress["status"], extra: Partial<SubagentProgress> = {}): SubagentProgress => ({
  id,
  index: Number(id.replace(/\D/g, "")) || 0,
  agent: "task",
  status,
  task: `Investigate ${id}`,
  toolCount: 0,
  requests: 0,
  tokens: 0,
  cost: 0,
  durationMs: 0,
  ...extra,
});
const task = (id: string, progress: SubagentProgress[], phase: Phase = "partial"): TranscriptEntry =>
  tool(
    { view: "task", toolName: "task", toolCallId: id, args: {}, phase, progress },
    phase === "running" || phase === "partial",
  );
type AskQuestion = Extract<ToolCallView, { view: "ask" }>["questions"][number];
const database: AskQuestion = { id: "db", question: "Which database should the demo use?", options: ["SQLite", "Postgres"] };
const ask = (id: string, questions: AskQuestion[], phase: Phase = "success", contentText?: string): TranscriptEntry =>
  tool(
    {
      view: "ask",
      toolName: "ask",
      toolCallId: id,
      args: {},
      phase,
      questions,
      ...(phase === "error" ? { isError: true } : {}),
      ...(contentText ? { contentText } : {}),
    },
    phase === "running" || phase === "partial",
  );
const askItem = (entry: TranscriptEntry) => only(deriveFeed([user("m0"), entry, assistant("m1", "ok")], opts()), "work-log")[0]!.items[0]!;

const types = (rows: readonly FeedRow[]) => rows.map((row) => row.type);
const only = <T extends FeedRow["type"]>(rows: readonly FeedRow[], type: T) =>
  rows.filter((row): row is Extract<FeedRow, { type: T }> => row.type === type);

describe("tool grouping", () => {
  test("consecutive settled tools collapse into one toggle; expanding reveals the members in order", () => {
    const transcript = [user("m0"), bash("c1", "ls -la"), read("c2", "src/a.ts"), read("c3", "src/b.ts"), assistant("m1", "done")];
    const collapsed = deriveFeed(transcript, opts());
    expect(types(collapsed)).toEqual(["message", "work-toggle", "message"]);
    const [toggle] = only(collapsed, "work-toggle");
    expect(toggle).toMatchObject({ summary: "Ran 3 tools", hiddenCount: 3, live: false, shimmer: false, icon: "tool" });

    const expanded = deriveFeed(transcript, opts({ expandedGroupIds: new Set([toggle!.groupId]) }));
    expect(types(expanded)).toEqual(["message", "work-toggle", "work-log", "message"]);
    const [log] = only(expanded, "work-log");
    expect(log!.grouped).toBe(true);
    expect(log!.items.map((item) => item.label)).toEqual(["ls -la", "Read src/a.ts", "Read src/b.ts"]);
  });

  test("summary labels: one action names it, one settled non-edit tool uses its own label, edits count files", () => {
    const label = (...entries: TranscriptEntry[]) =>
      only(deriveFeed([user("m0"), ...entries, assistant("m9", "ok")], opts()), "work-toggle")[0]!.summary;
    expect(label(read("a", "x.ts"), read("b", "y.ts"))).toBe("Read 2 files");
    // A lone tool folded with a thought keeps its own label (an edit counts files).
    expect(label(thought("t:think0", "hm"), bash("a", "  /bin/zsh -lc 'npm   test'  "))).toBe("npm test");
    expect(label(thought("t:think0", "hm"), edit("a", "x.ts", "@@ -1 +1 @@\n-a\n+b"))).toBe("Edited 1 file");
    expect(label(bash("a", "ls"), edit("b", "x.ts", ""), edit("c", "y.ts", ""), edit("d", "x.ts", ""))).toBe(
      "Ran 4 tools · edited 2 files",
    );
  });

  test("a settled lone tool is its own row that expands straight to its detail, not a toggle over one member", () => {
    const fixture: TranscriptEntry = tool({
      view: "generic",
      toolName: "mapping_fixture",
      toolCallId: "g1",
      args: {},
      phase: "success",
      contentText: "Delivered mapping review cards through OMP.",
    });
    const transcript = [user("m0"), fixture, assistant("m1", "done")];
    const rows = deriveFeed(transcript, opts());
    expect(types(rows)).toEqual(["message", "work-log", "message"]);
    const [row] = only(rows, "work-log");
    expect(row).toMatchObject({ id: "work-log:tool:g1", grouped: false });
    expect(row!.items[0]).toMatchObject({ label: "Used mapping fixture", expanded: false, canExpand: true });
    // One tap (the item's own id) opens the result; no second row repeats the label.
    const open = deriveFeed(transcript, opts({ expandedGroupIds: new Set(["tool:g1"]) }));
    expect(types(open)).toEqual(["message", "work-log", "message"]);
    expect(only(open, "work-log")[0]!.items[0]!.expanded).toBe(true);
    // While it is the live tail it is still the shimmering toggle (the live slot); two tools still fold.
    expect(deriveFeed([user("m0"), fixture], opts({ running: true })).at(-1)).toMatchObject({ type: "work-toggle", id: LIVE_ACTIVITY_ROW_ID });
    expect(types(deriveFeed([user("m0"), fixture, read("c2", "a.ts"), assistant("m1", "done")], opts()))).toEqual(["message", "work-toggle", "message"]);
  });

  test("wait labels follow OMP's poll card status line", () => {
    const wait = (extra: Partial<Extract<ToolCallView, { view: "wait" }>>, phase: Phase = "success"): TranscriptEntry =>
      tool({ view: "wait", toolName: "wait", toolCallId: "w", args: {}, phase, jobs: [], agents: [], ...extra }, phase === "running");
    const item = (entry: TranscriptEntry) => only(deriveFeed([user("m0"), entry, assistant("m1", "ok")], opts()), "work-log")[0]!.items[0]!;
    const job = (id: string, status: "running" | "completed" | "failed" | "cancelled", durationMs = 1000) => ({ id, type: "task", status, label: id, durationMs });
    expect(item(wait({ contentText: "Wait limit reached." }, "warning"))).toMatchObject({ label: "Waited", status: "warning", canExpand: true });
    expect(item(wait({ jobs: [job("a", "completed"), job("b", "failed")] }, "warning")).label).toBe("Waited · 2 jobs settled");
    // A settled wait with no agents drops the jobs still running, as OMP's displaced poll frame does.
    expect(item(wait({ jobs: [job("a", "completed"), job("b", "running")] })).label).toBe("Waited · 1 job settled");
    expect(item(wait({ jobs: [job("b", "running")] })).label).toBe("Waited · 1 job still running");
    expect(item(wait({ jobs: [job("b", "running")], agents: [{ id: "x", ageMs: 5, live: true }] })).label).toBe("Waited · waiting on 1 job");
    expect(item(wait({ waited: { from: "Scout", body: "hi" } })).label).toBe("Waited · IRC ← Scout");
    expect(item(wait({ interrupted: true })).label).toBe("Waited · interrupted by message");
  });

  test("a failed call stays visible on its own and splits the run around it", () => {
    const rows = deriveFeed(
      [user("m0"), bash("c1", "ls"), bash("c2", "npm test", "success", 1), bash("c3", "git status"), assistant("m1", "x")],
      opts(),
    );
    expect(types(rows)).toEqual(["message", "work-log", "work-log", "work-log", "message"]);
    const logs = only(rows, "work-log");
    expect(logs.every((row) => !row.grouped && row.items.length === 1)).toBe(true);
    expect(logs[1]!.items[0]).toMatchObject({ label: "npm test", status: "failure" });
    expect(new Set(logs.map((row) => row.id)).size).toBe(3);
  });

  test("a subagent spawn becomes its own card and breaks the run; its id survives progress updates", () => {
    const before = [user("m0"), read("c1", "a.ts"), task("t1", [member("a1", "running")]), read("c2", "b.ts")];
    const rows = deriveFeed(before, opts({ running: false }));
    expect(types(rows)).toEqual(["message", "work-log", "agent-spawn", "work-log"]);

    const later = [before[0]!, before[1]!, task("t1", [member("a1", "completed"), member("a2", "running")]), before[3]!];
    const spawnBefore = only(rows, "agent-spawn")[0]!;
    const spawnAfter = only(deriveFeed(later, opts({ running: false })), "agent-spawn")[0]!;
    expect(spawnAfter.id).toBe(spawnBefore.id);
    expect(spawnAfter.summary).toMatchObject({ title: "2 subagents", tone: "working", status: "1 of 2 working" });
  });

  test("prose between calls joins the turn's one toggle; the opening and final answers and errors stay out", () => {
    const transcript = [
      user("m0"),
      assistant("m1", "Plan"),
      bash("c1", "ls"),
      assistant("m2", "Now editing"),
      edit("c2", "a.ts", "@@ -1 +1 @@\n-a\n+b"),
      thought("m3:think0", "search next"),
      assistant("m3", "Searching"),
      read("c3", "b.ts"),
      assistant("m4", "Done"),
    ];
    const rows = deriveFeed(transcript, opts());
    expect(types(rows)).toEqual(["message", "message", "work-toggle", "message", "changed-files"]);
    const [toggle] = only(rows, "work-toggle");
    expect(toggle).toMatchObject({ hiddenCount: 6, summary: "Ran 3 tools · edited 1 file" });
    const open = deriveFeed(transcript, opts({ expandedGroupIds: new Set([toggle!.groupId]) }));
    expect(open.map((row) => (row.type === "message" ? row.entry.id : row.type))).toEqual([
      "m0", "m1", "work-toggle", "work-log", "m2", "work-log", "reasoning", "m3", "work-log", "m4", "changed-files",
    ]);

    const failed: TranscriptEntry = { ...(assistant("m2", "Oops") as Extract<TranscriptEntry, { kind: "assistant" }>), stopReason: "error" };
    const split = deriveFeed([user("m0"), bash("c1", "ls"), failed, bash("c2", "pwd"), assistant("m4", "Done")], opts());
    expect(types(split)).toEqual(["message", "work-log", "message", "work-log", "message"]);
  });
});

describe("live slot", () => {
  const liveIds = (rows: readonly FeedRow[]) => rows.filter((row) => row.id === LIVE_ACTIVITY_ROW_ID);

  test("the running tool, its settled tail and the following thought all occupy the one live row", () => {
    const running = deriveFeed([user("m0"), bash("c1", "cd app && npm test", "running")], opts({ running: true }));
    expect(liveIds(running)).toHaveLength(1);
    expect(running.at(-1)).toMatchObject({ type: "work-toggle", summary: "Running npm…", shimmer: true });

    const settled = deriveFeed([user("m0"), bash("c1", "cd app && npm test")], opts({ running: true }));
    expect(liveIds(settled)).toHaveLength(1);
    expect(settled.at(-1)).toMatchObject({ type: "work-toggle", summary: "Ran npm", shimmer: true });

    const thinking = deriveFeed(
      [user("m0"), bash("c1", "cd app && npm test"), thought("m1:think0", "Now the", true)],
      opts({ running: true }),
    );
    expect(liveIds(thinking)).toHaveLength(1);
    expect(thinking.at(-1)).toMatchObject({ type: "work-toggle", summary: "Thinking", icon: "thought", hiddenCount: 2 });
  });

  test("streaming prose releases the slot: the run keeps a settled id and no Thinking row is added", () => {
    const rows = deriveFeed(
      [user("m0"), bash("c1", "ls"), thought("m1:think0", "ok"), assistant("m1", "Here is", true)],
      opts({ running: true }),
    );
    expect(liveIds(rows)).toHaveLength(0);
    expect(types(rows)).toEqual(["message", "work-toggle", "message"]);
    expect(only(rows, "work-toggle")[0]!.id).toBe("work-toggle:work-group:c1");
  });

  test("a working turn with nothing shimmering shows the Thinking row", () => {
    expect(deriveFeed([user("m0")], opts({ running: true })).at(-1)).toMatchObject({
      type: "thinking",
      id: LIVE_ACTIVITY_ROW_ID,
    });
    // A partial thought is the live slot, not a reasoning row.
    const partial = deriveFeed([user("m0"), thought("m1:think0", "Let me", true)], opts({ running: true }));
    expect(types(partial)).toEqual(["message", "thinking"]);
    // The latest call failing hands the slot to Thinking below the standalone failure.
    const failed = deriveFeed([user("m0"), bash("c1", "ls"), bash("c2", "make", "error")], opts({ running: true }));
    expect(types(failed)).toEqual(["message", "work-log", "work-log", "thinking"]);
    expect(liveIds(failed)).toHaveLength(1);
  });

  test("a working spawn card is the live activity", () => {
    const rows = deriveFeed([user("m0"), task("t1", [member("a1", "running", { lastIntent: "Reading docs" })])], opts({ running: true }));
    expect(types(rows)).toEqual(["message", "agent-spawn"]);
    expect(only(rows, "agent-spawn")[0]!.summary).toMatchObject({ title: "Investigate a1", status: "Reading docs" });
  });

  test("a pending question is not thinking: OMP waits on the user, so no Thinking row sits under it", () => {
    const pending = deriveFeed([user("m0"), ask("q1", [database], "running")], opts({ running: true }));
    expect(types(pending)).toEqual(["message", "work-log"]);
    expect(only(pending, "work-log")[0]!.items[0]).toMatchObject({ label: "Asking: Which database should the demo use?", status: "running" });
    // Once answered the model works again, and the Thinking row comes back.
    const answered = deriveFeed([user("m0"), ask("q1", [{ ...database, selected: ["Postgres"] }])], opts({ running: true }));
    expect(types(answered)).toEqual(["message", "work-log", "thinking"]);
  });

  test("an unchanged run keeps its row objects while the answer streams", () => {
    const head = [user("m0"), read("c1", "a.ts"), read("c2", "b.ts")];
    const first = deriveFeed([...head, assistant("m1", "Hel", true)], opts({ running: true }));
    const second = deriveFeed([...head, assistant("m1", "Hello", true)], opts({ running: true }));
    expect(second[0]).toBe(first[0]!);
    expect(second[1]).toBe(first[1]!);
    expect(second[2]).not.toBe(first[2]!);
  });
});

describe("questions", () => {
  test("an answered question keeps its answer in a preview beside the label (T3 `a · b`)", () => {
    expect(askItem(ask("q1", [{ ...database, selected: ["Postgres"] }]))).toMatchObject({
      label: "Asked: Which database should the demo use?",
      preview: "Postgres",
      status: "success",
    });
    expect(askItem(ask("q1", [{ ...database, selected: [], customInput: "Redis, v7 cache" }])).preview).toBe("Redis, v7 cache");
  });

  test("every question's answer shows, a multi-select joining its picks and custom text", () => {
    const item = askItem(
      ask("q1", [
        { id: "deploy", question: "Where to deploy?", options: ["Render", "Fly"], selected: ["Render"] },
        { id: "checks", question: "Which checks?", options: ["lint", "test"], multi: true, selected: ["lint"], customInput: "typecheck" },
      ]),
    );
    expect(item).toMatchObject({ label: "Asked: Where to deploy? +1 more", preview: "Render · lint, typecheck" });
  });

  test("an unanswered question (chat redirect) has no preview", () => {
    expect(askItem(ask("q1", [database], "warning")).preview).toBeUndefined();
  });

  test("a cancelled question reads as cancelled, not failed; a real ask error stays a failure", () => {
    const cancelled = askItem(ask("q1", [database], "error", "Ask tool was cancelled by the user"));
    expect(cancelled).toMatchObject({ label: "Question cancelled: Which database should the demo use?", status: "cancelled" });
    expect(cancelled.preview).toBeUndefined();
    expect(askItem(ask("q1", [database], "error", "Ask input was cancelled")).status).toBe("cancelled");
    expect(askItem(ask("q1", [database], "error", "Ask tool requires interactive mode"))).toMatchObject({
      label: "Asked: Which database should the demo use?",
      status: "failure",
    });
  });
});

describe("turn end", () => {
  const ends = (rows: readonly FeedRow[], running = false) =>
    Object.fromEntries([...settledTurnEnds(rows, running)].map(([rowId, message]) => [rowId, message.id]));

  test("a turn that ends on a cancelled question closes under that question, not between it and the answer", () => {
    const transcript = [
      user("m0"),
      assistant("m1", "Asking a single question."),
      ask("q1", [database], "error", "Ask tool was cancelled by the user"),
      user("m2"),
      assistant("m3", "Synthetic local reply"),
    ];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map((row) => row.id)).toEqual(["m0", "m1", "work-log:tool:q1", "m2", "m3"]);
    expect(ends(rows)).toEqual({ "work-log:tool:q1": "m1", m3: "m3" });
  });

  test("the changed-files card and notices stay below the line; a running latest turn has none", () => {
    const notice: TranscriptEntry = { id: "n1", kind: "notice", level: "error", text: "Retry failed", partial: false };
    const transcript = [user("m0"), edit("c1", "src/a.ts", "@@ -1 +1 @@\n-a\n+b"), assistant("m1", "done"), notice];
    const rows = deriveFeed(transcript, opts());
    expect(types(rows).slice(-2)).toEqual(["changed-files", "notice"]);
    expect(ends(rows)).toEqual({ m1: "m1" });

    const running = [...transcript, user("m2"), assistant("m3", "Asking."), ask("q2", [database], "running")];
    expect(ends(deriveFeed(running, opts({ running: true })), true)).toEqual({ m1: "m1" });
  });
});

describe("thoughts, changed files and folds", () => {
  test("a settled thought is a collapsed Thought row whose expansion is keyed by its id", () => {
    const transcript = [user("m0"), thought("m1:think0", "hmm"), assistant("m1", "answer")];
    const [, reasoning] = deriveFeed(transcript, opts());
    expect(reasoning).toMatchObject({ type: "reasoning", id: "m1:think0", label: "Thought", expanded: false });
    const open = deriveFeed(transcript, opts({ expandedReasoningIds: new Set(["m1:think0"]) }));
    expect(open[1]).toMatchObject({ type: "reasoning", expanded: true });
  });

  test("a settled turn ends with its changed files; a live one does not", () => {
    const transcript = [
      user("m0"),
      edit("c1", "src/a.ts", "@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d"),
      edit("c2", "src/a.ts", "@@ -5 +5 @@\n-x\n+y"),
      write("c3", "src/b.ts", 10),
      assistant("m1", "done"),
    ];
    const rows = deriveFeed(transcript, opts());
    expect(rows.at(-1)).toMatchObject({
      type: "changed-files",
      id: "changed-files:m0",
      additions: 13,
      deletions: 2,
      files: [
        { path: "src/a.ts", additions: 3, deletions: 2 },
        { path: "src/b.ts", additions: 10, deletions: 0, diffs: [] },
      ],
    });
    expect(types(deriveFeed(transcript, opts({ running: true })))).not.toContain("changed-files");
  });

  test("turn folds hide the work between the first and final answer of a settled turn", () => {
    const transcript = [
      user("m0", "go", "2026-09-28T10:00:00.000Z"),
      assistant("m1", "Plan", false, "2026-09-28T10:00:05.000Z"),
      bash("c1", "ls"),
      read("c2", "a.ts"),
      assistant("m2", "Done", false, "2026-09-28T10:01:05.000Z"),
    ];
    const folded = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(types(folded)).toEqual(["message", "message", "turn-fold", "message"]);
    expect(only(folded, "turn-fold")[0]).toMatchObject({ label: "Worked for 1m 5s", hiddenCount: 2, expanded: false });

    const open = deriveFeed(transcript, opts({ expandedTurnIds: new Set(["m0"]) }));
    expect(types(open)).toEqual(["message", "message", "turn-fold", "work-toggle", "message"]);
  });

  test("a fold never hides a compaction divider or a command the user ran", () => {
    const compaction: TranscriptEntry = { id: "m0", kind: "compaction", summary: "s", tokensBefore: 9, partial: false };
    const command: TranscriptEntry = { id: "m5", kind: "bashExecution", command: "ls", output: "a", cancelled: false, partial: false };
    const transcript = [compaction, assistant("m1", "Plan"), bash("c1", "ls"), assistant("m2", "Done"), command];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map((row) => (row.type === "event" ? row.entry.kind : row.type))).toEqual([
      "compaction",
      "message",
      "turn-fold",
      "message",
      "bashExecution",
    ]);
    expect(only(rows, "turn-fold")[0]!.hiddenCount).toBe(1);
  });

  test("a background-job follow-up is its own turn, so the earlier turn's fold keeps its final answer", () => {
    const settled = (id: string, markdown: string, stopReason: "stop" | "toolUse"): TranscriptEntry => ({
      ...assistant(id, markdown),
      stopReason,
    } as TranscriptEntry);
    const notice: TranscriptEntry = {
      id: "m3",
      kind: "custom",
      customType: "async-result",
      text: "Background job completed",
      partial: false,
    };
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      bash("c1", "ls"),
      settled("m2", "Done", "stop"),
      notice,
      settled("m4", "The job reported back", "stop"),
    ];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map((row) => (row.type === "message" ? row.entry.id : row.type === "event" ? row.entry.id : row.type))).toEqual([
      "m0",
      "m1",
      "turn-fold",
      "m2",
      "m3",
      "m4",
    ]);
    expect(new Set(rows.map((row) => row.turnId))).toEqual(new Set(["m0", "m3"]));

    const held = deriveFeed(transcript, opts({ expandedTurnIds: new Set(), heldTurnIds: new Set(["m0"]) }));
    expect(types(held)).not.toContain("turn-fold");
    expect(types(held)).toContain("work-log");
  });

  describe("releasing a held fold", () => {
    const settled = (id: string, markdown: string, stopReason: "stop" | "toolUse"): TranscriptEntry => ({
      ...assistant(id, markdown),
      stopReason,
    } as TranscriptEntry);
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      bash("c1", "ls"),
      settled("m2", "Done", "stop"),
      user("m3"),
      settled("m4", "Reply", "stop"),
    ];
    const held = new Set(["m0"]);
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set(), heldTurnIds: held }));
    const foldedIds = new Set(deriveFeed(transcript, opts({ expandedTurnIds: new Set() })).map((row) => row.id));
    const work = rows.filter((row) => row.turnId === "m0" && !foldedIds.has(row.id)).map((row) => row.id);
    const idsOf = (turnId: string) => new Set(rows.filter((row) => row.turnId === turnId).map((row) => row.id));
    const release = (visible: ReadonlySet<string>, pinnedToEnd: boolean) =>
      releasableHeldTurns(rows, foldedIds, held, visible, pinnedToEnd);

    test("work above a reader who scrolled away stays unfolded; at the pinned end it folds", () => {
      expect(work.length).toBeGreaterThan(0);
      expect(release(idsOf("m3"), false)).toEqual([]);
      expect(release(idsOf("m3"), true)).toEqual(["m0"]);
    });

    test("work below the reader folds, since nothing in view moves", () => {
      expect(release(new Set(["m0"]), false)).toEqual(["m0"]);
    });

    test("work on screen or an unknown view keeps the hold", () => {
      expect(release(new Set([work[0]!, ...idsOf("m3")]), true)).toEqual([]);
      expect(release(new Set(), true)).toEqual([]);
    });
  });

  test("a finished thought stays visible while the answer after it streams", () => {
    const rows = deriveFeed([user("m0"), thought("t1", "plan", true), assistant("m1", "Answ", true)], opts({ running: true }));
    expect(types(rows)).toEqual(["message", "reasoning", "message"]);
  });
});

describe("injected messages", () => {
  const settled = (id: string, markdown: string, stopReason: "stop" | "toolUse"): TranscriptEntry => ({
    ...assistant(id, markdown),
    stopReason,
  } as TranscriptEntry);
  const skill = (id: string, attribution: "user" | "agent"): TranscriptEntry => ({
    id,
    kind: "skillPrompt",
    name: "review",
    text: "/skill:review the diff",
    attribution,
    partial: false,
  });
  const notice = (id: string, text: string): TranscriptEntry => ({ id, kind: "notice", level: "error", text, partial: false });
  const advisor: TranscriptEntry = {
    id: "m9",
    kind: "advisor",
    notes: [{ note: "tests are missing", severity: "blocker" }],
    blockerCount: 1,
    partial: false,
  };
  const label = (row: FeedRow) =>
    row.type === "message" || row.type === "event" || row.type === "prompt" || row.type === "notice"
      ? row.entry.id
      : row.type;

  test("a skill the user invoked starts a turn as a prompt bubble; one the agent loaded stays in the run", () => {
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      skill("m2", "agent"),
      bash("c1", "ls"),
      settled("m3", "Done", "toolUse"),
      skill("m4", "user"),
      settled("m5", "Reviewed", "stop"),
    ];
    const rows = deriveFeed(transcript, opts());
    expect(rows.map(label)).toEqual(["m0", "m1", "m2", "work-log", "m3", "m4", "m5"]);
    expect(only(rows, "prompt").map((row) => row.turnId)).toEqual(["m0", "m4"]);
    expect(rows.at(-1)!.turnId).toBe("m4");
  });

  test("prose split off after a tool call stays in its turn and is the answer a fold keeps", () => {
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      bash("c1", "ls"),
      read("c2", "a.ts"),
      settled("m1:after:c2", "Done", "stop"),
    ];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map(label)).toEqual(["m0", "m1", "turn-fold", "m1:after:c2"]);
    expect(new Set(rows.map((row) => row.turnId))).toEqual(new Set(["m0"]));
  });

  test("an advisor note after a final answer starts its own turn, and no fold hides it", () => {
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      bash("c1", "ls"),
      settled("m2", "Done", "stop"),
      advisor,
      settled("m10", "Addressed", "toolUse"),
      bash("c2", "bun test"),
      settled("m11", "Tests added", "stop"),
    ];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map(label)).toEqual(["m0", "m1", "turn-fold", "m2", "m9", "m10", "turn-fold", "m11"]);
    expect(only(rows, "event")[0]).toMatchObject({ turnId: "m9" });
  });

  test("a notice draws after its turn's rows, outside any fold, without ending or starting a run", () => {
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      notice("n1", "Credential disabled"),
      bash("c1", "ls"),
      edit("c2", "a.ts", "@@ -1 +1 @@\n-a\n+b"),
      settled("m2", "Done", "stop"),
      notice("n2", "Retry failed after 3 attempts"),
      assistant("m3", "Follow-up", false),
    ];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map(label)).toEqual(["m0", "m1", "turn-fold", "m2", "changed-files", "n1", "n2", "m3"]);
    expect(only(rows, "notice").map((row) => row.turnId)).toEqual(["m0", "m0"]);
    expect(rows.at(-1)!.turnId).toBe("m3");
  });

  test("a notice in the live turn stays below the streaming answer, which is still the live activity", () => {
    const transcript = [user("m0"), assistant("m1", "Work", true), notice("n1", "Rate limited")];
    const rows = deriveFeed(transcript, opts({ running: true }));
    expect(rows.map(label)).toEqual(["m0", "m1", "n1"]);
  });

  test("a synthetic prompt mid-run stays in its turn, visible past the fold; after a final answer it opens a turn", () => {
    const synthetic: TranscriptEntry = { id: "m2", kind: "user", text: "<goal-continuation/>", synthetic: true, partial: false };
    const later: TranscriptEntry = { ...synthetic, id: "m5" };
    const transcript = [
      user("m0"),
      settled("m1", "Plan", "toolUse"),
      synthetic,
      bash("c1", "ls"),
      settled("m3", "Done", "stop"),
      later,
      settled("m6", "Continued", "stop"),
    ];
    const rows = deriveFeed(transcript, opts({ expandedTurnIds: new Set() }));
    expect(rows.map(label)).toEqual(["m0", "m1", "m2", "turn-fold", "m3", "m5", "m6"]);
    expect(rows.map((row) => row.turnId)).toEqual(["m0", "m0", "m0", "m0", "m0", "m5", "m5"]);
  });
});

describe("compactionLabel", () => {
  const compaction = (extra: Partial<Extract<TranscriptEntry, { kind: "compaction" }>>) =>
    ({ id: "k", kind: "compaction", summary: "s", tokensBefore: 256_000, partial: false, ...extra }) as Extract<
      TranscriptEntry,
      { kind: "compaction" }
    >;

  test("names OMP's method and the before→after context in OMP's number format", () => {
    expect(compactionLabel(compaction({ method: "remote", tokensAfter: 20_400 }))).toBe("remote-compacted · 256K→20K");
    expect(compactionLabel(compaction({ method: "snapcompact", tokensBefore: 1_530_000, tokensAfter: 4_200 }))).toBe(
      "snap-compacted · 1.5M→4.2K",
    );
    expect(compactionLabel(compaction({ method: "shake" }))).toBe("shaken");
  });

  test("an unknown or missing method reads `compacted`; no amount without a recorded before", () => {
    expect(compactionLabel(compaction({ method: "toString", tokensAfter: 900 }))).toBe("compacted · 256K→900");
    expect(compactionLabel(compaction({ tokensBefore: 0, tokensAfter: 900 }))).toBe("compacted");
  });
});
