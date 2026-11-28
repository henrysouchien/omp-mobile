/**
 * Host status the bridge adds on top of the raw pump: newer AgentSession events forwarded raw, the cached
 * summary fields (thinking level, context, cost, git, activity) and the roster's hub fields, against a fake
 * OMP session and registry. Every frame is validated against the contract.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OmpHostSummary, parseIpcMessage, type IpcExtensionMessage, type IpcRawSnapshotOk } from "@omp-mobile/contracts";
import { BridgeHost, parseGitStatus } from "../src/host";
import { LineDecoder } from "../src/ndjson";
import type { OmpAgentRef, OmpAgentSession, OmpContextUsage, OmpSessionEvent } from "../src/omp-api";

const dirs: string[] = [];
const hosts: BridgeHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  // Short base path: the socket path must fit macOS sun_path (103 bytes).
  const dir = mkdtempSync("/tmp/ompm-s-");
  dirs.push(dir);
  return dir;
}

function fakeSession(cwd: string, extra: Partial<OmpAgentSession> = {}) {
  let listener: (event: OmpSessionEvent) => void = () => {};
  const session: OmpAgentSession = {
    sessionManager: { getSessionId: () => "sess-1", getCwd: () => cwd },
    messages: [],
    isStreaming: false,
    subscribe: (fn) => {
      listener = fn;
      return () => {};
    },
    prompt: async () => true,
    abort: async () => {},
  };
  // Descriptors, not a spread: the status getters must stay live (and may throw).
  Object.defineProperties(session, Object.getOwnPropertyDescriptors(extra));
  return { session, emit: (event: OmpSessionEvent) => listener(event) };
}

type RegistryListener = (event: { type: string; ref: OmpAgentRef }) => void;

function startHost(session: OmpAgentSession, refs: OmpAgentRef[] = [], onChange: RegistryListener[] = []): BridgeHost {
  const home = tempDir();
  const all: OmpAgentRef[] = [{ id: "main", kind: "main", status: "idle", session }, ...refs];
  const host = new BridgeHost({
    session,
    registry: {
      get: (id) => all.find((ref) => ref.id === id),
      list: () => all,
      onChange: (fn) => {
        onChange.push(fn);
        return () => {};
      },
    },
    agentId: "main",
    home,
    ompVersion: "19.2.1",
    fallbackCwd: home,
    logger: { warn: () => {} },
    tmux: null,
    selfCheck: { ompVersion: "19.2.1", ask: [], command: [], askRegistered: false, askOwned: false },
  });
  host.start();
  hosts.push(host);
  return host;
}

async function connect(host: BridgeHost) {
  const frames: IpcExtensionMessage[] = [];
  const invalid: string[] = [];
  const lines = new LineDecoder();
  let wake = () => {};
  const socket = await Bun.connect({
    unix: host.socketPath,
    socket: {
      data: (_socket, chunk) => {
        for (const line of lines.push(chunk)) {
          const parsed = parseIpcMessage(line, "extension");
          if (parsed.ok) frames.push(parsed.message);
          else invalid.push(parsed.error);
        }
        wake();
      },
    },
  });
  const send = (message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
  /** Round trip that returns a snapshot once every earlier frame has arrived. */
  const sync = async (): Promise<IpcRawSnapshotOk> => {
    const from = frames.length;
    send({ t: "ipc.raw.snapshot" });
    for (;;) {
      const reply = frames.slice(from).find((frame) => frame.t === "ipc.raw.snapshot.ok");
      if (reply?.t === "ipc.raw.snapshot.ok") return reply;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  send({ t: "ipc.subscribe" });
  await sync();
  return { frames, invalid, sync };
}

/** Polls `read` until it returns a defined value (or fails after `timeoutMs`). */
async function eventually<T>(read: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

test("notice, todo_reminder, irc_message and retry fallbacks are forwarded as raw session bodies", async () => {
  const { session, emit } = fakeSession(tempDir());
  const client = await connect(startHost(session));
  const forwarded: OmpSessionEvent[] = [
    { type: "notice", level: "warning", message: "Rate limited", source: "anthropic" },
    { type: "todo_reminder", todos: [{ content: "write tests", status: "pending" }], attempt: 1, maxAttempts: 3 },
    { type: "irc_message", message: { role: "custom", customType: "irc", content: "ping", display: true, timestamp: 1 } },
    { type: "retry_fallback_applied", from: "anthropic/opus", to: "openai/gpt", role: "default", reason: "overloaded" },
    { type: "retry_fallback_succeeded", model: "openai/gpt", role: "default" },
  ];
  for (const event of forwarded) emit(event);
  // Not on the allowlist: host-state only.
  emit({ type: "thinking_level_changed", thinkingLevel: "high" });
  await client.sync();
  const bodies = client.frames.flatMap((frame) => (frame.t === "ipc.raw.event" && frame.body.kind === "session" ? [frame.body] : []));
  expect(bodies).toEqual(forwarded.map((event) => ({ kind: "session", event })));
  expect(client.invalid).toEqual([]);
});

test("summary carries thinking level, clamped context and cost from the session, re-read on status events", async () => {
  const cwd = tempDir();
  const status = {
    configured: "auto" as string | undefined,
    level: "medium" as string | undefined,
    usage: { tokens: 250_000, contextWindow: 200_000, percent: 125 } as OmpContextUsage,
    cost: 1.25 as number,
  };
  const { session, emit } = fakeSession(cwd, {
    configuredThinkingLevel: () => status.configured,
    get thinkingLevel() {
      return status.level;
    },
    getContextUsage: () => status.usage,
    getSessionStats: () => ({ cost: status.cost }),
  });
  const host = startHost(session);
  const client = await connect(host);
  let summary = OmpHostSummary.parse(host.summary());
  // `auto` wins over the level it resolved to; an overflowing context reads as 100%.
  expect([summary.thinkingLevel, summary.context, summary.costUsd]).toEqual(["auto", { tokens: 250_000, window: 200_000, percent: 100 }, 1.25]);

  status.configured = "max";
  status.level = "max";
  status.usage = { tokens: 24_690, contextWindow: 200_000, percent: 12.345 };
  status.cost = 0;
  emit({ type: "thinking_level_changed", thinkingLevel: "max" });
  summary = OmpHostSummary.parse(host.summary());
  expect([summary.thinkingLevel, summary.context, summary.costUsd]).toEqual(["max", { tokens: 24_690, window: 200_000, percent: 12.3 }, 0]);
  await client.sync();
  const pushed = client.frames.flatMap((frame) => (frame.t === "ipc.host" ? [frame.host] : []));
  expect(pushed.at(-1)?.thinkingLevel).toBe("max");

  // Values outside the contract are dropped: `inherit`, an unknown window, a missing percent, a negative cost.
  status.configured = "inherit";
  status.level = "inherit";
  status.usage = { tokens: 100, contextWindow: 0, percent: null };
  status.cost = -1;
  emit({ type: "message_end", message: { role: "assistant", content: [], timestamp: 1 } });
  summary = OmpHostSummary.parse(host.summary());
  expect(summary.thinkingLevel).toBeUndefined();
  expect(summary.context).toEqual({ tokens: 100 });
  expect(summary.costUsd).toBeUndefined();

  // Unusable token counts drop the whole context.
  status.usage = { tokens: null, contextWindow: 200_000, percent: null };
  emit({ type: "model_changed" });
  expect(host.summary().context).toBeUndefined();
  expect(client.invalid).toEqual([]);
});

test("summary omits status fields when the session lacks the methods or they throw", () => {
  const { session } = fakeSession(tempDir());
  const bare = startHost(session).summary();
  for (const key of ["thinkingLevel", "context", "costUsd", "activity"]) expect(bare).not.toHaveProperty(key);

  const failing = fakeSession(tempDir(), {
    configuredThinkingLevel: () => {
      throw new Error("boom");
    },
    get thinkingLevel(): string {
      throw new Error("boom");
    },
    getContextUsage: () => {
      throw new Error("boom");
    },
    getSessionStats: () => {
      throw new Error("boom");
    },
  });
  const summary = startHost(failing.session).summary();
  for (const key of ["thinkingLevel", "context", "costUsd"]) expect(summary).not.toHaveProperty(key);
  OmpHostSummary.parse(summary);
});

test("activity follows the working loader: agent_start, tool intent, retry, compaction, agent_end", async () => {
  const { session, emit } = fakeSession(tempDir());
  const host = startHost(session);
  const client = await connect(host);
  emit({ type: "agent_start" });
  const started = host.summary().activity;
  expect(started?.verb).toBe("Working…");
  expect(Number.isNaN(Date.parse(started?.startedAt ?? ""))).toBe(false);
  const startedAt = started?.startedAt;

  emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {}, intent: "  Reading host.ts... " });
  expect(host.summary().activity).toEqual({ verb: "Reading host.ts", startedAt });
  // A tool without an intent keeps the last one.
  emit({ type: "tool_execution_start", toolCallId: "c2", toolName: "yield", args: {} });
  expect(host.summary().activity).toEqual({ verb: "Reading host.ts", startedAt });
  emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
  expect(host.summary().activity).toEqual({ verb: "Compacting…", startedAt });
  emit({ type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false });
  expect(host.summary().activity).toEqual({ verb: "Reading host.ts", startedAt });
  emit({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 1000, errorMessage: "overloaded" });
  expect(host.summary().activity).toEqual({ verb: "Retrying (2/3)", startedAt });
  emit({ type: "agent_end" });
  expect(host.summary()).not.toHaveProperty("activity");

  // Without a tool intent, finishing compaction restores the generic working text.
  emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
  expect(host.summary().activity).toEqual({ verb: "Compacting…" });
  emit({ type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false });
  expect(host.summary().activity).toEqual({ verb: "Working…" });
  emit({ type: "agent_end" });
  expect(host.summary()).not.toHaveProperty("activity");

  await client.sync();
  const verbs = client.frames.flatMap((frame) => (frame.t === "ipc.host" ? [frame.host.activity?.verb ?? null] : []));
  // The first summary is the one `ipc.subscribe` pushed (attached), before the run.
  expect(verbs).toEqual([null, "Working…", "Reading host.ts", "Compacting…", "Reading host.ts", "Retrying (2/3)", null, "Compacting…", "Working…", null]);
  expect(client.invalid).toEqual([]);
});

test("a host attached mid-run starts with a Working… activity without a start time", () => {
  const { session } = fakeSession(tempDir(), { isStreaming: true });
  expect(startHost(session).summary().activity).toEqual({ verb: "Working…" });
});

test("roster rows carry kind, status and the hub fields of a running subagent's latest progress and lifecycle", async () => {
  const { session } = fakeSession(tempDir());
  const scout = { id: "Scout", displayName: "sonic", kind: "sub", parentId: "main", status: "running", session: null };
  const advisor = { id: "Advisor", displayName: "advisor", kind: "advisor", parentId: "main", status: "parked", session: null, activity: "Reviewing\nthe plan" };
  const host = startHost(session, [scout, advisor]);
  const client = await connect(host);
  const progress = (fields: Record<string, unknown>) =>
    host.onBusFrame("task:subagent:progress", { parentToolCallId: "task-1", progress: { id: "Scout", index: 0, agent: "sonic", ...fields } });
  progress({ status: "running", task: "Find the bug\nin host.ts", currentTool: "bash", lastIntent: "Running tests", durationMs: 1000 });
  progress({ status: "running", task: "Find the bug\nin host.ts", currentTool: "read", currentToolArgs: "x".repeat(300), lastIntent: "Reading", durationMs: 4200 });
  let agents = (await client.sync()).agents;
  expect(agents.map(({ agentId, kind, status }) => ({ agentId, kind, status }))).toEqual([
    { agentId: "main", kind: "main", status: "idle" },
    { agentId: "Scout", kind: "sub", status: "running" },
    { agentId: "Advisor", kind: "advisor", status: "parked" },
  ]);
  // The task reads on one line, as OMP's agent hub draws it.
  expect(agents[1]).toMatchObject({ runState: "running", currentTool: "read", currentToolArgs: "x".repeat(240), elapsedMs: 4200, task: "Find the bug in host.ts" });
  expect(agents[2]).not.toHaveProperty("currentTool");
  // Without progress, the registry's activity stands in.
  expect(agents[2]).toMatchObject({ task: "Reviewing the plan" });

  // Without tool args the intent stands in; a description wins over the task.
  progress({ status: "running", task: "Find the bug", description: "Bug hunt", currentTool: "grep", lastIntent: "Searching", durationMs: 5000 });
  agents = (await client.sync()).agents;
  expect(agents[1]).toMatchObject({ currentTool: "grep", currentToolArgs: "Searching", elapsedMs: 5000, task: "Bug hunt" });

  // The lifecycle frame's description wins over both, and outlives later progress frames.
  host.onBusFrame("task:subagent:lifecycle", { parentToolCallId: "task-1", id: "Scout", index: 0, agent: "sonic", description: "Fix the\nroster", status: "started" });
  progress({ status: "running", task: "Find the bug", description: "Bug hunt", durationMs: 5500 });
  agents = (await client.sync()).agents;
  expect(agents[1]).toMatchObject({ task: "Fix the roster" });

  // Once the subagent stops, only the task stays.
  progress({ status: "completed", task: "Find the bug", description: "Bug hunt", durationMs: 6000 });
  scout.status = "idle";
  agents = (await client.sync()).agents;
  expect(agents[1]).toMatchObject({ kind: "sub", status: "idle", runState: "idle", task: "Fix the roster" });
  for (const key of ["currentTool", "currentToolArgs", "elapsedMs"]) expect(agents[1]).not.toHaveProperty(key);

  // A reset drops the progress records with the bus frames.
  host.onCompacted();
  agents = (await client.sync()).agents;
  expect(agents[1]).not.toHaveProperty("task");
  expect(client.invalid).toEqual([]);
});

test("agentsRunning counts running subagents as OMP's agents badge does, beside the main run state", async () => {
  const { session } = fakeSession(tempDir());
  const child = { id: "SuiteTrials", displayName: "task", kind: "sub", parentId: "main", status: "running", session: null };
  // Neither a running advisor nor a parked subagent is on OMP's badge.
  const advisor = { id: "Advisor", displayName: "advisor", kind: "advisor", parentId: "main", status: "running", session: null };
  const parked = { id: "Earlier", displayName: "sonic", kind: "sub", parentId: "main", status: "parked", session: null };
  const changed: RegistryListener[] = [];
  const host = startHost(session, [child, advisor, parked], changed);
  const client = await connect(host);
  // The main agent is idle while its background child runs: the run state stays the main agent's.
  expect(host.summary()).toMatchObject({ runState: "idle", agentsRunning: 1 });

  child.status = "idle";
  for (const fn of changed) fn({ type: "status", ref: child });
  expect(host.summary()).toMatchObject({ runState: "idle", agentsRunning: 0 });
  parked.status = "running";
  for (const fn of changed) fn({ type: "status", ref: parked });
  await client.sync();
  // Each start or stop re-sends the summary without waiting for the periodic refresh.
  const counts = client.frames.flatMap((frame) => (frame.t === "ipc.host" ? [frame.host.agentsRunning] : []));
  expect(counts).toEqual([1, 0, 1]);
  expect(client.invalid).toEqual([]);
});

test("git branch and dirtiness come from an async git status; a non-repository cwd has none", async () => {
  const repo = tempDir();
  expect(Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]).exitCode).toBe(0);
  writeFileSync(join(repo, "untracked.txt"), "x");
  const inRepo = startHost(fakeSession(repo).session);
  expect(await eventually(() => inRepo.summary().git)).toEqual({ branch: "main", dirty: true });

  const plain = startHost(fakeSession(tempDir()).session);
  // Absence has no signal to await: give the failing `git status` (which exits at once) real time to land.
  await Bun.sleep(500);
  expect(plain.summary()).not.toHaveProperty("git");
});

test("git status headers: upstream and ahead counts, unborn branches, detached HEAD", () => {
  expect(parseGitStatus("## main...origin/main [ahead 1]\n")).toEqual({ branch: "main", dirty: false });
  expect(parseGitStatus("## feat/x\n M src/host.ts\n?? new.ts\n")).toEqual({ branch: "feat/x", dirty: true });
  expect(parseGitStatus("## No commits yet on main\n")).toEqual({ branch: "main", dirty: false });
  expect(parseGitStatus("## HEAD (no branch)\n M a\n")).toBeUndefined();
  expect(parseGitStatus("")).toBeUndefined();
});
