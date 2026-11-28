/**
 * Blocked-turn observation against a fake OMP session: `blocked_since` on the host summary and raw snapshot, and which
 * tool calls count as barriers. Timers and the clock are fake.
 */
import { afterEach, beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { parseIpcMessage, type IpcExtensionMessage, type IpcRawSnapshotOk } from "@omp-mobile/contracts";
import { blockedKind } from "../src/blocked-turn";
import { BridgeHost, ROSTER_POLL_MS } from "../src/host";
import { LineDecoder } from "../src/ndjson";
import type { OmpAgentSession, OmpMessage, OmpSessionEvent } from "../src/omp-api";

const dirs: string[] = [];
const hosts: BridgeHost[] = [];
const T0 = Date.parse("2026-10-31T10:00:00.000Z");
const MINUTE = 60_000;

beforeEach(() => {
  jest.useFakeTimers();
  setSystemTime(new Date(T0));
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  jest.useRealTimers();
  setSystemTime();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const prompt = (text: string): OmpMessage => ({ role: "user", content: text, timestamp: T0 });

interface Setup {
  host: BridgeHost;
  followUp: OmpMessage[];
  emit(event: OmpSessionEvent): void;
  /** One 1 s tick at `minutes` after the test clock's start. */
  tickAt(minutes: number): void;
}

function setup(): Setup {
  const dir = mkdtempSync("/tmp/ompm-b-");
  dirs.push(dir);
  const followUp: OmpMessage[] = [];
  let now = T0;
  let listener: (event: OmpSessionEvent) => void = () => {};
  const session: OmpAgentSession = {
    sessionManager: { getSessionId: () => "sess-1", getCwd: () => dir },
    messages: [],
    isStreaming: false,
    agent: { peekSteeringQueue: () => [], peekFollowUpQueue: () => followUp },
    subscribe: (fn) => {
      listener = fn;
      return () => {};
    },
    prompt: async () => true,
    abort: async () => {},
    getQueuedMessages: () => ({ steering: [], followUp: followUp.map((item) => String(item.content)) }),
  };
  const host = new BridgeHost({
    session,
    registry: { get: () => undefined, list: () => [{ id: "main", kind: "main", status: "idle", session }], onChange: () => () => {} },
    agentId: "main",
    home: dir,
    ompVersion: "19.2.1",
    fallbackCwd: dir,
    logger: { warn: () => {} },
    tmux: null,
    selfCheck: { ompVersion: "19.2.1", ask: [], command: [], askRegistered: false, askOwned: false },
    now: () => now,
  });
  host.start();
  hosts.push(host);
  return {
    host,
    followUp,
    emit: (event: OmpSessionEvent) => listener(event),
    tickAt: (minutes: number) => {
      now = T0 + minutes * MINUTE;
      jest.advanceTimersByTime(ROSTER_POLL_MS);
    },
  };
}

const start = (s: Setup, toolCallId: string, toolName: string, args: unknown = {}) =>
  s.emit({ type: "tool_execution_start", toolCallId, toolName, args });
const end = (s: Setup, toolCallId: string, toolName: string) => s.emit({ type: "tool_execution_end", toolCallId, toolName, isError: false });
const startRun = (s: Setup) => s.emit({ type: "agent_start" });

test("a sole wait call while running exposes blocked_since with its start time, beside the queue", () => {
  const s = setup();
  expect(s.host.summary().blocked_since).toBeNull();
  startRun(s);
  expect(s.host.summary().blocked_since).toBeNull();
  s.followUp.push(prompt("later"));
  s.tickAt(0.05);
  start(s, "call-w", "wait", { ids: ["job-1"] });
  const summary = s.host.summary();
  expect(summary.runState).toBe("running");
  expect(summary.blocked_since).toEqual({ toolCallId: "call-w", tool: "wait", kind: "wait", startedAt: new Date(T0 + 3000).toISOString() });
  expect(summary.queued).toEqual([expect.objectContaining({ kind: "followUp", text: "later" })]);
  end(s, "call-w", "wait");
  expect(s.host.summary().blocked_since).toBeNull();
  start(s, "call-w2", "wait");
  expect(s.host.summary().blocked_since).toMatchObject({ toolCallId: "call-w2" });
  s.emit({ type: "agent_end" });
  expect(s.host.summary()).toMatchObject({ runState: "idle", blocked_since: null });
});

test("edit calls and concurrent tools are not a blocked turn", () => {
  const s = setup();
  startRun(s);
  start(s, "call-e", "edit", { path: "a.ts" });
  expect(s.host.summary().blocked_since).toBeNull();
  end(s, "call-e", "edit");
  start(s, "call-w", "wait");
  start(s, "call-e2", "edit", { path: "b.ts" });
  expect(s.host.summary().blocked_since).toBeNull();
  end(s, "call-e2", "edit");
  expect(s.host.summary().blocked_since).toMatchObject({ toolCallId: "call-w", kind: "wait" });
});

test("an ended background task that keeps reporting is not a blocked barrier", () => {
  const s = setup();
  startRun(s);
  start(s, "call-t", "task", { tasks: [] });
  expect(s.host.summary().blocked_since).toMatchObject({ toolCallId: "call-t", kind: "task" });
  end(s, "call-t", "task");
  s.emit({ type: "tool_execution_update", toolCallId: "call-t", toolName: "task", args: {}, partialResult: {} });
  expect(s.host.summary().blocked_since).toBeNull();
  start(s, "call-r", "read", {});
  expect(s.host.summary().blocked_since).toBeNull();
});

test("tool identity classifies barriers; shell commands and activity text do not", () => {
  expect(blockedKind("wait", {})).toBe("wait");
  expect(blockedKind("hub", { op: "wait" })).toBe("wait");
  expect(blockedKind("hub", { op: "list" })).toBeNull();
  expect(blockedKind("task", { tasks: [] })).toBe("task");
  expect(blockedKind("bash", { command: "sleep 600" })).toBeNull();
  expect(blockedKind("read", { path: "wait" })).toBeNull();

  const s = setup();
  startRun(s);
  s.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "make test" }, intent: "Waiting for the tests" });
  expect(s.host.summary().blocked_since).toBeNull();
});

test("the raw snapshot carries blocked_since", async () => {
  const s = setup();
  startRun(s);
  start(s, "call-w", "wait");
  const frames: IpcExtensionMessage[] = [];
  const lines = new LineDecoder();
  let wake = () => {};
  const socket = await Bun.connect({
    unix: s.host.socketPath,
    socket: {
      data: (_socket, chunk) => {
        for (const line of lines.push(chunk)) {
          const parsed = parseIpcMessage(line, "extension");
          if (parsed.ok) frames.push(parsed.message);
        }
        wake();
      },
    },
  });
  try {
    socket.write(`${JSON.stringify({ t: "ipc.raw.snapshot" })}\n`);
    let snapshot: IpcRawSnapshotOk | undefined;
    while (!snapshot) {
      const reply = frames.find((frame) => frame.t === "ipc.raw.snapshot.ok");
      if (reply?.t === "ipc.raw.snapshot.ok") snapshot = reply;
      else {
        const next = Promise.withResolvers<void>();
        wake = next.resolve;
        await next.promise;
      }
    }
    expect(snapshot.blocked_since).toEqual({ toolCallId: "call-w", tool: "wait", kind: "wait", startedAt: new Date(T0).toISOString() });
  } finally {
    socket.end();
  }
});
