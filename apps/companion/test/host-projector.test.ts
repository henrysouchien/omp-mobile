/**
 * Tool progress and streaming: the companion's projection of raw bridge data. Throttles run on fake timers; the projector is
 * driven directly with raw event bodies (the shapes the bridge forwards, ipc-raw.ts).
 */
import { afterEach, expect, jest, test } from "bun:test";
import { join } from "node:path";
import type { IpcRawSnapshotOk, OmpObservationEvent, RawEventBody, RawMessage, TranscriptEntry } from "@omp-mobile/contracts";
import { readSessionDisplay } from "../src/projection/archive";
import { TOOL_PARTIAL_TAIL_MAX } from "../src/projection/entries";
import { HostProjector, PARTIAL_RATE_PER_SECOND, TOOL_PROGRESS_RATE_PER_SECOND } from "../src/projection/host-projector";

const WINDOW_MS = 1000 / TOOL_PROGRESS_RATE_PER_SECOND;

afterEach(() => jest.useRealTimers());

const T0 = Date.parse("2026-09-28T10:00:00.000Z");
const call: RawMessage = {
  role: "assistant",
  content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "make test" } }],
  stopReason: "toolUse",
  timestamp: T0,
};
const update = (output: string): RawEventBody => ({
  kind: "session",
  event: {
    type: "tool_execution_update",
    toolCallId: "call-1",
    toolName: "bash",
    args: { command: "make test" },
    partialResult: { content: [{ type: "text", text: output }], details: {} },
  },
});
const result: RawMessage = {
  role: "toolResult",
  toolCallId: "call-1",
  toolName: "bash",
  content: [{ type: "text", text: "all 12 passed\n\nWall time: 5.00 seconds" }],
  details: { wallTimeMs: 5000 },
  isError: false,
  timestamp: T0 + 5_000,
};
const bashEntry = (phase: "pending" | "running" | "partial", outputTail = "", outputTruncated = false): TranscriptEntry => ({
  id: "tool:call-1",
  kind: "tool",
  partial: true,
  timestamp: new Date(T0).toISOString(),
  call: { toolCallId: "call-1", toolName: "bash", view: "bash", args: { command: "make test" }, phase, command: "make test", outputTail, outputTruncated },
});
const bashView = (entry: TranscriptEntry | undefined) => (entry?.kind === "tool" && entry.call.view === "bash" ? entry.call : undefined);

function rawSnapshot(patch: Partial<IpcRawSnapshotOk> = {}): IpcRawSnapshotOk {
  return {
    t: "ipc.raw.snapshot.ok",
    seq: 0,
    logicalSessionId: "sess-1",
    runState: "running",
    start: 0,
    messages: [],
    streamMessage: null,
    tools: [],
    bus: [],
    approvals: [],
    agents: [],
    blocked_since: null,
    queued: [],
    commands: [],
    models: [],
    thinkingLevels: [],
    ...patch,
  };
}

function projector(seed: Partial<IpcRawSnapshotOk> = {}) {
  const events: OmpObservationEvent[] = [];
  const p = new HostProjector("gen-1", (body) => events.push(body));
  p.seed(rawSnapshot(seed));
  let length = seed.messages?.length ?? 0;
  const end = (message: RawMessage) => p.apply({ kind: "session", event: { type: "message_end", message }, index: length++ });
  /** Every `transcript-append` entry sent for `id`, in order. */
  const entries = (id: string) => events.flatMap((e) => (e.kind === "transcript-append" && e.entry.id === id ? [e.entry] : []));
  return { p, events, end, entries };
}

test("a running tool's output streams throttled with its newest tail, then the result settles the entry", () => {
  jest.useFakeTimers();
  const { p, end, entries } = projector();
  end(call);
  expect(entries("tool:call-1")).toEqual([bashEntry("pending")]);

  // `tool_execution_start` flips the card to running before any output.
  p.apply({ kind: "session", event: { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "make test" } } });
  expect(entries("tool:call-1").at(-1)).toEqual(bashEntry("running"));

  // A burst (OMP sends the accumulated output each time): the first goes out when the window allows, the rest
  // coalesce into one trailing send carrying the latest output when the window ends.
  jest.advanceTimersByTime(WINDOW_MS);
  let output = "";
  for (let i = 1; i <= 40; i++) {
    output += `line ${i}\n`;
    p.apply(update(output));
  }
  expect(entries("tool:call-1").slice(2)).toEqual([bashEntry("partial", "line 1")]);
  jest.advanceTimersByTime(WINDOW_MS);
  expect(entries("tool:call-1").slice(3)).toEqual([bashEntry("partial", output.trimEnd())]);
  // A phone that (re)subscribes now sees the output so far, not just the call.
  expect(p.snapshot().transcript.find((entry) => entry.id === "tool:call-1")).toEqual(bashEntry("partial", output.trimEnd()));

  // Output beyond the cap: only the newest TOOL_PARTIAL_TAIL_MAX characters travel.
  const long = `${"x".repeat(10_000)}${"y".repeat(TOOL_PARTIAL_TAIL_MAX)}`;
  p.apply(update(long));
  jest.advanceTimersByTime(WINDOW_MS);
  expect(entries("tool:call-1").at(-1)).toEqual(bashEntry("partial", "y".repeat(TOOL_PARTIAL_TAIL_MAX), true));

  // An update still inside its window when the tool ends never lands after the result.
  p.apply(update(`${long}\nlast line`));
  p.apply({ kind: "session", event: { type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result, isError: false } });
  end(result);
  jest.advanceTimersByTime(WINDOW_MS * 4);
  const final = entries("tool:call-1").at(-1);
  expect([final?.partial, final?.timestamp]).toEqual([false, new Date(T0 + 5_000).toISOString()]);
  expect(bashView(final)).toEqual({
    toolCallId: "call-1",
    toolName: "bash",
    view: "bash",
    args: { command: "make test" },
    phase: "success",
    isError: false,
    command: "make test",
    wallTimeMs: 5000,
    outputTail: "all 12 passed",
    outputTruncated: false,
  });
});

test("steady output is sent at most TOOL_PROGRESS_RATE_PER_SECOND times a second", () => {
  jest.useFakeTimers();
  const { p, end, entries } = projector();
  end(call);
  // Updates every 5 ms across the half-open second [0, 1000): sends land at 0, 250, 500 and 750.
  let output = "";
  for (let elapsed = 0; elapsed < 1000; elapsed += 5) {
    if (elapsed > 0) jest.advanceTimersByTime(5);
    output += ".";
    p.apply(update(output));
  }
  const sent = entries("tool:call-1").filter((entry) => bashView(entry)?.phase === "partial");
  expect(sent).toHaveLength(TOOL_PROGRESS_RATE_PER_SECOND);
  expect(sent.every((entry) => entry.partial)).toBe(true);
});

test("streaming assistant text is throttled per entry, reads the newest stream message, and settles on message_end", () => {
  jest.useFakeTimers();
  const { p, entries } = projector({ messages: [{ role: "user", content: "hi" }] });
  const streaming = (text: string): RawEventBody => ({
    kind: "session",
    event: { type: "message_update", message: { role: "assistant", content: [{ type: "text", text }] } },
    index: 1,
  });
  for (let i = 1; i <= 30; i++) p.apply(streaming("word ".repeat(i).trim()));
  expect(entries("m1").map((e) => e.kind === "assistant" && e.markdown)).toEqual(["word"]);
  jest.advanceTimersByTime(1000 / PARTIAL_RATE_PER_SECOND);
  expect(entries("m1").map((e) => e.kind === "assistant" && [e.markdown.split(" ").length, e.partial])).toEqual([
    [1, true],
    [30, true],
  ]);
  // A snapshot taken mid-stream includes the streaming message as partial entries.
  expect(p.snapshot().transcript.map((e) => [e.id, e.partial])).toEqual([
    ["m0", false],
    ["m1", true],
  ]);
  p.apply({ kind: "session", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } }, index: 1 });
  jest.advanceTimersByTime(1000);
  expect(entries("m1").at(-1)).toMatchObject({ kind: "assistant", markdown: "done", partial: false });
  expect(p.snapshot().transcript.map((e) => e.id)).toEqual(["m0", "m1"]);
});

test("a background task's subagent bus frames keep streaming after the call parks, until the job completes", () => {
  jest.useFakeTimers();
  const { p, end, entries } = projector();
  const taskCall: RawMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "task-1", name: "task", arguments: { context: "c", tasks: [{ agent: "sonic", name: "Scout", task: "Read it" }] } }],
    stopReason: "toolUse",
    timestamp: T0,
  };
  const agent = (status: string, extra: Record<string, unknown> = {}) => ({
    index: 0,
    id: "Scout",
    agent: "sonic",
    agentSource: "bundled",
    status,
    task: "Read it",
    recentTools: [],
    recentOutput: [],
    toolCount: 0,
    requests: 0,
    tokens: 0,
    cost: 0,
    durationMs: 0,
    ...extra,
  });
  end(taskCall);
  p.apply({ kind: "session", event: { type: "tool_execution_start", toolCallId: "task-1", toolName: "task" } });
  p.apply({ kind: "session", event: { type: "tool_execution_end", toolCallId: "task-1", toolName: "task", isError: false } });
  end({
    role: "toolResult",
    toolCallId: "task-1",
    toolName: "task",
    content: [{ type: "text", text: "Spawned agent `Scout`" }],
    details: { projectAgentsDir: null, results: [], totalDurationMs: 0, progress: [agent("pending")], async: { state: "running", jobId: "Scout", type: "task" } },
    isError: false,
    timestamp: T0 + 10,
  });
  jest.advanceTimersByTime(WINDOW_MS);
  p.apply({ kind: "bus", channel: "task:subagent:progress", data: { parentToolCallId: "task-1", progress: agent("running", { currentTool: "read", toolCount: 1 }) } });
  jest.advanceTimersByTime(WINDOW_MS);
  p.apply({ kind: "bus", channel: "task:subagent:lifecycle", data: { parentToolCallId: "task-1", id: "Scout", index: 0, agent: "sonic", status: "completed" } });
  jest.advanceTimersByTime(WINDOW_MS);

  const views = entries("tool:task-1").map((entry) => (entry.kind === "tool" && entry.call.view === "task" ? entry : undefined));
  expect(views.map((e) => [e?.call.phase, e?.partial, e?.call.view === "task" && e.call.progress[0]?.status])).toEqual([
    ["pending", true, undefined],
    ["running", true, undefined],
    ["running", true, "pending"],
    ["partial", true, "running"],
    ["success", false, "completed"],
  ]);
  const last = views.at(-1)!;
  expect(last.call.view === "task" && last.call.async).toEqual({ state: "completed", jobId: "Scout", type: "task" });
  // The snapshot shows the settled job, not the parked tool result.
  expect(p.snapshot().transcript.find((entry) => entry.id === "tool:task-1")).toEqual(last);
});

test("seeding from a raw snapshot overlays running tools and bus rows, maps approvals, and emits nothing", () => {
  const { p, events } = projector({
    start: 5,
    messages: [call],
    tools: [{ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "make test" }, partialResult: { content: [{ type: "text", text: "half" }] } }],
    approvals: [{ toolCallId: "call-2", toolName: "write", reason: "outside cwd" }],
  });
  expect(events).toEqual([]);
  const snapshot = p.snapshot();
  expect(snapshot.transcript).toEqual([{ ...bashEntry("partial", "half"), id: "tool:call-1" }]);
  // Messages before `start` are unknown: counted as truncated so the phone knows history was left out.
  expect(snapshot.truncatedBefore).toBe(5);
  expect(snapshot.pendingUi).toEqual([
    { id: "call-2", kind: "tool-approval", title: "Approve write?", toolName: "write", reason: "outside cwd", answerable: false, backendExpiresAt: null },
  ]);
  // Absolute positions: the next message lands at index 6.
  p.apply({ kind: "session", event: { type: "message_end", message: { role: "user", content: "next" } }, index: 6 });
  expect(events).toMatchObject([{ kind: "transcript-append", entry: { id: "m6", kind: "user", text: "next" } }]);
});

test("run state, roster, queue and approvals become typed events; a reset invalidates the mirror", () => {
  const { p, events } = projector({ runState: "idle" });
  p.apply({ kind: "session", event: { type: "agent_start" } });
  p.apply({ kind: "session", event: { type: "agent_start" } });
  p.apply({ kind: "queue", queued: [{ id: "q1", kind: "steer", text: "also this" }] });
  p.apply({ kind: "hook", name: "tool_approval_requested", event: { toolCallId: "c9", toolName: "bash" } });
  p.apply({ kind: "hook", name: "tool_approval_resolved", event: { toolCallId: "c9", approved: true } });
  p.apply({ kind: "session", event: { type: "agent_end" } });
  expect(events.map((e) => (e.kind === "run-state" ? `run:${e.runState}` : e.kind === "pending-ui" ? `ui:${e.entries.length}` : e.kind))).toEqual([
    "run:running",
    "queue-changed",
    "ui:1",
    "ui:0",
    "run:idle",
  ]);
  expect(p.apply({ kind: "reset", reason: "compacted", logicalSessionId: "sess-1" })).toBe(true);
  expect(p.ready).toBe(false);
  expect(events.at(-1)).toEqual({ ns: "omp.observation", kind: "incomplete", hostGeneration: "gen-1", reason: "compacted" });
  p.seed(rawSnapshot({ logicalSessionId: "sess-1" }));
  p.apply({ kind: "reset", reason: "session-switched", logicalSessionId: "sess-2", previousLogicalSessionId: "sess-1" });
  expect(events.at(-1)).toEqual({
    ns: "omp.observation",
    kind: "session-switched",
    logicalSessionId: "sess-2",
    previousLogicalSessionId: "sess-1",
    hostGeneration: "gen-1",
  });
});

test("the roster keeps the root, running agents and this session's children, not the previous session's", () => {
  const agent = (agentId: string, parentAgentId: string | null, runState: "running" | "idle", role: "root" | "child" = "child") => ({
    ns: "omp.agent" as const,
    agentId,
    parentAgentId,
    logicalSessionId: "unknown",
    role,
    runState,
  });
  const agents = [
    agent("Main", null, "idle", "root"),
    agent("OldScout", "Main", "idle"),
    agent("NewScout", "Main", "idle"),
    agent("NewScout.Helper", "NewScout", "idle"),
    agent("Busy", "Main", "running"),
  ];
  const events: OmpObservationEvent[] = [];
  const p = new HostProjector("gen-1", (body) => events.push(body), () => new Set(["NewScout"]));
  p.seed(rawSnapshot({ agents }));
  const kept = ["Main", "NewScout", "NewScout.Helper", "Busy"];
  expect(p.snapshot().agents.map((a) => a.agentId)).toEqual(kept);
  p.apply({ kind: "roster", agents });
  const roster = events.at(-1);
  expect(roster?.kind === "agent-roster" ? roster.agents.map((a) => a.agentId) : roster).toEqual(kept);
});

test("persisted child ownership survives missing sources and same-session reseeds, but not session switches", () => {
  const child = (agentId: string, runState: "running" | "idle" = "idle") => ({
    ns: "omp.agent" as const,
    agentId,
    parentAgentId: "Main",
    logicalSessionId: "unknown",
    role: "child" as const,
    runState,
    status: "parked" as const,
  });
  const parked = child("ReadmeScout");
  const agents = [parked, child("Unpersisted", "running")];
  const stems = new Set(["ReadmeScout"]);
  const events: OmpObservationEvent[] = [];
  const p = new HostProjector("gen-1", (body) => events.push(body), () => stems);
  const roster = () => p.snapshot().agents.map((agent) => agent.agentId);
  p.seed(rawSnapshot({ agents }));
  expect(roster()).toEqual(["ReadmeScout", "Unpersisted"]);

  // Source availability can change without revoking the session's authority over its parked child.
  stems.clear();
  const idleAgents = [parked, child("Unpersisted")];
  p.apply({ kind: "roster", agents: idleAgents });
  const event = events.at(-1);
  expect(event?.kind === "agent-roster" ? event.agents.map((agent) => agent.agentId) : event).toEqual(["ReadmeScout"]);
  expect(stems.has("ReadmeScout")).toBe(false);
  expect(roster()).toEqual(["ReadmeScout"]);
  p.seed(rawSnapshot({ agents: idleAgents }));
  expect(roster()).toEqual(["ReadmeScout"]);
  p.invalidate("gap");
  p.seed(rawSnapshot({ agents: idleAgents }));
  expect(roster()).toEqual(["ReadmeScout"]);

  // A direct seed can switch sessions without an invalidate first.
  p.seed(rawSnapshot({ logicalSessionId: "sess-2", agents: idleAgents }));
  expect(roster()).toEqual([]);
  stems.add("ReadmeScout");
  expect(roster()).toEqual(["ReadmeScout"]);
  stems.clear();
  expect(roster()).toEqual(["ReadmeScout"]);

  // Invalidate sets the new id before seed, so it must revoke the old ownership itself.
  p.invalidate("session-switched", "sess-3");
  p.seed(rawSnapshot({ logicalSessionId: "sess-3", agents: idleAgents }));
  expect(roster()).toEqual([]);
  stems.add("ReadmeScout");
  expect(roster()).toEqual(["ReadmeScout"]);
});

test("the roster keeps this session's advisors as OMP registers them, not a previous session's", () => {
  const advisor = (agentId: string, parentAgentId: string) => ({
    ns: "omp.agent" as const,
    agentId,
    parentAgentId,
    logicalSessionId: "unknown",
    role: "child" as const,
    label: "advisor",
    runState: "idle" as const,
    kind: "advisor" as const,
    status: "parked" as const,
  });
  const agents = [
    { ns: "omp.agent" as const, agentId: "Main", parentAgentId: null, logicalSessionId: "sess-1", role: "root" as const, runState: "idle" as const, kind: "main" as const },
    advisor("Main/advisor", "Main"),
    advisor("Main/advisor:security", "Main"),
    advisor("Main/advisor:perf", "Main"),
  ];
  const roster = (stems: string[]) => {
    const p = new HostProjector("gen-1", () => {}, () => new Set(stems));
    p.seed(rawSnapshot({ agents }));
    return p.snapshot().agents.map((a) => a.agentId);
  };
  // `__advisor.jsonl` is the default advisor, `__advisor.<slug>.jsonl` a named one.
  expect(roster(["__advisor", "__advisor.security"])).toEqual(["Main", "Main/advisor", "Main/advisor:security"]);
  // After `/new` the registry still lists the old session's advisor until the new session writes one.
  expect(roster([])).toEqual(["Main"]);
  // A subagent named like the advisor's id suffix is not its transcript.
  expect(roster(["advisor"])).toEqual(["Main"]);
});

test("OMP session-event lines become live entries anchored where they happened, kept in snapshots until a reseed", () => {
  const user: RawMessage = { role: "user", content: "go", timestamp: T0 };
  const { p, events, end } = projector({ messages: [user] });
  const session = (event: Record<string, unknown> & { type: string }) => p.apply({ kind: "session", event });
  // agent-session-events.ts shapes.
  session({ type: "notice", level: "error", message: "Credential disabled", source: "auth" });
  session({ type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" });
  session({ type: "auto_retry_end", success: true, attempt: 1 });
  session({ type: "retry_fallback_applied", from: "a/x", to: "b/y", role: "default", reason: "rate\n limited" });
  session({ type: "todo_reminder", todos: [{ content: "Ship", status: "in_progress" }], attempt: 1, maxAttempts: 3 });
  session({ type: "auto_compaction_end", action: "context-full", result: undefined, aborted: false, willRetry: false });
  // A relay observation is only an event; an incoming IRC message also lands as a message, so the event is skipped.
  const relay = { role: "custom", customType: "irc:relay", content: "[IRC `A` → `B`]\n\nhi", display: true, details: { from: "A", to: "B", body: "hi" }, timestamp: T0 };
  session({ type: "irc_message", message: relay });
  session({ type: "irc_message", message: { ...relay, customType: "irc:incoming", details: { id: "1", from: "A", message: "hi" } } });
  end({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: T0 });

  const live = events.flatMap((e) => (e.kind === "transcript-append" && e.entry.id.startsWith("live:") ? [e.entry] : []));
  expect(live.map(({ timestamp: _t, ...entry }) => entry)).toEqual([
    { id: "live:1", kind: "notice", level: "error", text: "Credential disabled", source: "auth", partial: false },
    { id: "live:2", kind: "notice", level: "error", text: "Retry failed after 3 attempts: 529 overloaded", partial: false },
    { id: "live:3", kind: "notice", level: "warning", text: "Fallback: a/x -> b/y\nrate limited", partial: false },
    { id: "live:4", kind: "todoReminder", todos: [{ content: "Ship", status: "in_progress" }], attempt: 1, maxAttempts: 3, partial: false },
    { id: "live:5", kind: "notice", level: "warning", text: "Auto context-full maintenance failed; continuing without maintenance", partial: false },
    { id: "live:6", kind: "irc", direction: "relay", from: "A", to: "B", body: "hi", partial: false },
  ]);
  // The snapshot places them between the prompt and the answer, where they arrived.
  expect(p.snapshot().transcript.map((e) => e.id)).toEqual(["m0", "live:1", "live:2", "live:3", "live:4", "live:5", "live:6", "m1"]);
  p.seed(rawSnapshot({ messages: [user] }));
  expect(p.snapshot().transcript.map((e) => e.id)).toEqual(["m0"]);
});

test("a running ask is a select pending UI carrying every question until its call ends", () => {
  const ask: RawMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "ask-1", name: "ask", arguments: {} }],
    stopReason: "toolUse",
    timestamp: T0,
  };
  const args = {
    questions: [
      {
        id: "db",
        question: "Which database?",
        header: "Storage",
        options: [{ label: "Postgres", description: "default", preview: "CREATE TABLE …" }, { label: "SQLite" }],
        recommended: 1,
      },
      // Out-of-range `recommended` names no option: dropped rather than pointing past the list.
      { id: "features", question: "Which extras?", options: [{ label: "auth" }, { label: "billing" }], multi: true, recommended: 5 },
    ],
  };
  const { p, events } = projector({ messages: [ask] });
  p.apply({ kind: "session", event: { type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask", args } });
  const pending = () => events.flatMap((e) => (e.kind === "pending-ui" ? [e.entries] : [])).at(-1);
  expect(pending()).toEqual([
    {
      id: "ask:ask-1",
      kind: "select",
      title: "Which database?",
      detail: "2 questions",
      questions: [
        {
          id: "db",
          question: "Which database?",
          header: "Storage",
          options: [{ label: "Postgres", description: "default", preview: "CREATE TABLE …" }, { label: "SQLite" }],
          recommended: 1,
          allowCustom: true,
        },
        { id: "features", question: "Which extras?", options: [{ label: "auth" }, { label: "billing" }], multi: true, allowCustom: true },
      ],
      // No manifest getter: the host is not known to take answers, so the phone must not offer one.
      answerable: false,
      backendExpiresAt: null,
    },
  ]);
  expect(p.snapshot().pendingUi.map((e) => e.id)).toEqual(["ask:ask-1"]);
  p.apply({ kind: "session", event: { type: "tool_execution_end", toolCallId: "ask-1", toolName: "ask", isError: false } });
  expect(pending()).toEqual([]);

  // A snapshot taken while the dialog is open carries it too; the single-question shape gets a positional id.
  const seeded = projector({ messages: [ask], tools: [{ type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask", args: { question: "Proceed?", options: ["Yes", "No"] } }] });
  expect(seeded.p.snapshot().pendingUi).toEqual([
    {
      id: "ask:ask-1",
      kind: "select",
      title: "Proceed?",
      questions: [{ id: "q1", question: "Proceed?", options: ["Yes", "No"], allowCustom: true }],
      answerable: false,
      backendExpiresAt: null,
    },
  ]);
  expect(seeded.events).toEqual([]);
});

test("asks are answerable only while the host advertises omp.answer-ui; a flip re-emits the list, approvals never are", () => {
  let canAnswer = true;
  const events: OmpObservationEvent[] = [];
  const p = new HostProjector("gen-1", (body) => events.push(body), undefined, () => canAnswer);
  p.seed(rawSnapshot({ approvals: [{ toolCallId: "call-2", toolName: "bash" }] }));
  p.apply({ kind: "session", event: { type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask", args: { questions: [{ id: "go", question: "Go?", options: [{ label: "Yes" }] }] } } });
  /** `[id, answerable]` of every entry, per `pending-ui` event sent. */
  const lists = () => events.flatMap((e) => (e.kind === "pending-ui" ? [e.entries.map((entry) => [entry.id, entry.answerable])] : []));
  expect(lists().at(-1)).toEqual([
    ["call-2", false],
    ["ask:ask-1", true],
  ]);
  expect(p.snapshot().pendingUi.find((e) => e.id === "ask:ask-1")?.answerable).toBe(true);

  // The bridge stopped advertising it (an ipc.host after a reload): the open ask goes read-only at once.
  canAnswer = false;
  p.refreshAnswerable();
  expect(lists().at(-1)).toEqual([
    ["call-2", false],
    ["ask:ask-1", false],
  ]);
  // Unchanged support re-emits nothing.
  const sent = lists().length;
  p.refreshAnswerable();
  expect(lists()).toHaveLength(sent);
  canAnswer = true;
  p.refreshAnswerable();
  expect(lists().at(-1)).toEqual([
    ["call-2", false],
    ["ask:ask-1", true],
  ]);
});

test("host commands come from the raw snapshot and are replaced whole by a commands body", () => {
  const deploy = { name: "deploy", description: "Ship it", source: "extension" as const };
  const { p, events } = projector({ commands: [deploy], models: [{ id: "anthropic/opus", label: "Opus" }], thinkingLevels: ["low", "high"] });
  expect(p.hostCommands).toEqual({ commands: [deploy], models: [{ id: "anthropic/opus", label: "Opus" }], thinkingLevels: ["low", "high"] });
  expect(p.apply({ kind: "commands", commands: [{ name: "review", source: "file" }], models: [], thinkingLevels: [] })).toBe(false);
  expect(p.hostCommands).toEqual({ commands: [{ name: "review", source: "file" }], models: [], thinkingLevels: [] });
  // Not a conversation event: the host summary carries them.
  expect(events).toEqual([]);
});

test("a resumed session shows the retried error turns OMP's display transcript draws but session.messages lacks", () => {
  const prompt: RawMessage = { role: "user", content: "hi", timestamp: T0 };
  const answer: RawMessage = { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: T0 + 2 };
  const failed = (timestamp: number, extra: Record<string, unknown> = {}): RawMessage => ({
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "provider unavailable",
    timestamp,
    ...extra,
  });
  // Stamped in the prompt's millisecond: not the prompt.
  const recovered = failed(T0, { retryRecovery: { status: "recovered", note: "retried after 1 attempt" } });
  // The context rebuild drops an interrupted turn too, so it cannot count toward a position.
  const interrupted: RawMessage = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Interrupted by user", timestamp: T0 + 3 };
  const final = failed(T0 + 4);
  const again: RawMessage = { role: "user", content: "again", timestamp: T0 + 5 };
  const branch = [prompt, recovered, answer, interrupted, final, again].map((message) => ({ message, displayOnly: message === recovered || message === final }));
  const p = new HostProjector("gen-1", () => undefined);
  p.seed(rawSnapshot({ messages: [prompt, answer, again] }), [], branch);
  const transcript = p.snapshot().transcript.map(({ timestamp: _t, ...entry }) => entry);
  expect(transcript).toEqual([
    { id: "m0", kind: "user", text: "hi", partial: false },
    { id: "r0:m0:retry", kind: "notice", level: "info", text: "retried after 1 attempt", partial: false },
    { id: "m1", kind: "assistant", markdown: "hello", stopReason: "stop", partial: false },
    { id: "r1:m0", kind: "assistant", markdown: "", stopReason: "error", errorText: "provider unavailable", partial: false },
    { id: "m2", kind: "user", text: "again", partial: false },
  ]);
  // This run never rebuilt its context: the final error is still in session.messages, not drawn twice.
  p.seed(rawSnapshot({ messages: [prompt, answer, final] }), [], branch.slice(0, 5));
  expect(p.snapshot().transcript.map((e) => e.id)).toEqual(["m0", "r0:m0:retry", "m1", "m2"]);
  // A window past message 0 that starts after them: their place is unknown, so they are not guessed in.
  p.seed(rawSnapshot({ start: 2, messages: [again] }), [], branch);
  expect(p.snapshot().transcript.map((e) => e.id)).toEqual(["m2"]);
});

test("a resumed OMP session file draws its seeded error and recovered-retry note where the TUI does", async () => {
  const file = join(import.meta.dir, "fixtures", "mapping-replay-session.jsonl");
  const { branch } = await readSessionDisplay(file);
  // OMP 18.4's session.messages after the resume: the context rebuild drops every error and aborted turn.
  const messages = branch
    .map(({ message }) => message as RawMessage)
    .filter((message) => !(message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")));
  const p = new HostProjector("gen-1", () => undefined);
  p.seed(rawSnapshot({ runState: "idle", messages }), [], branch);
  const transcript = p.snapshot().transcript;
  const at = transcript.findIndex((e) => e.kind === "custom" && e.customType === "lint-hook");
  expect(transcript.slice(at, at + 4).map((e) => [e.kind, e.kind === "tool" ? e.call.toolName : e.kind === "notice" ? e.text : e.kind === "assistant" ? e.errorText : e.id])).toEqual([
    ["custom", "m6"],
    ["assistant", "Mapping fixture: provider unavailable"],
    ["notice", "Recovered after one retry"],
    ["tool", "ast_grep"],
  ]);
  // The interrupted and silently aborted turns draw nothing, as in the TUI.
  expect(transcript.filter((e) => e.id.startsWith("r"))).toHaveLength(2);
});

test("a live retry that recovered leaves OMP's dim note above the answer that replaced the failed attempt", () => {
  const prompt: RawMessage = { role: "user", content: "hi", timestamp: T0 };
  const { p, entries } = projector({ messages: [prompt] });
  // The failed attempt lands, OMP drops it from its context and the retry's answer takes its position.
  p.apply({ kind: "session", event: { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "529" } }, index: 1 });
  p.apply({ kind: "session", event: { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "529" } });
  p.apply({ kind: "session", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" } }, index: 1 });
  p.apply({
    kind: "session",
    event: {
      type: "auto_retry_end",
      success: true,
      attempt: 1,
      retryErrors: [{ entryId: "e1", note: "error; retried", retryRecovery: { status: "recovered", note: "error;\n retried" } }],
    },
  });
  expect(entries("live:1").map(({ timestamp: _t, ...entry }) => entry)).toEqual([{ id: "live:1", kind: "notice", level: "info", text: "error; retried", partial: false }]);
  expect(p.snapshot().transcript.map((e) => e.id)).toEqual(["m0", "live:1", "m1"]);
});

test("an OMP 19.0 HTML-form ask becomes a select pending UI carrying parsed form fields", () => {
  const html = `<form><fieldset><legend>Target</legend><label><input type="radio" name="env" value="staging" checked> Staging</label><label><input type="radio" name="env" value="prod"> Prod</label></fieldset><label>Notes <textarea name="notes"></textarea></label></form>`;
  const ask: RawMessage = {
    role: "assistant",
    content: [{ type: "toolCall", id: "ask-html-1", name: "ask", arguments: { html } }],
    stopReason: "toolUse",
    timestamp: T0,
  };
  const { p, events } = projector({ messages: [ask] });
  p.apply({ kind: "session", event: { type: "tool_execution_start", toolCallId: "ask-html-1", toolName: "ask", args: { html } } });
  const pending = events.flatMap((e) => (e.kind === "pending-ui" ? [e.entries] : [])).at(-1);
  expect(pending).toEqual([
    {
      id: "ask:ask-html-1",
      kind: "select",
      title: "Target",
      detail: "2 questions",
      questions: [
        { id: "env", question: "Target", options: ["Staging", "Prod"], recommended: 0, allowCustom: true },
        { id: "notes", question: "Notes", options: [], allowCustom: true },
      ],
      answerable: false,
      backendExpiresAt: null,
    },
  ]);
});
