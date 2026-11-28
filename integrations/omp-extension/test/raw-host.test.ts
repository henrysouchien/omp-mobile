/**
 * The raw data pump against a fake OMP session: coalesced AgentSession events, running-tool/bus/approval state
 * in `ipc.raw.snapshot.ok`, reconcile ticks, resets and snapshot bounds. Timers are fake; an `ipc.raw.snapshot`
 * round trip is the barrier that proves every frame emitted before it has arrived (one connection's frames are
 * written in order). Every frame is validated against the contract.
 */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { Socket } from "bun";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  HostRegistration,
  RAW_COALESCE_PER_SECOND,
  parseIpcMessage,
  type IpcExtensionMessage,
  type IpcRawSnapshotOk,
  type RawEventBody,
} from "@omp-mobile/contracts";
import { HEARTBEAT_MS, ROSTER_POLL_MS, SNAPSHOT_MESSAGES_MAX, SNAPSHOT_MESSAGES_MIN } from "../src/host";
import ompMobileBridge from "../src/index";
import { LineDecoder } from "../src/ndjson";
import type { OmpAgentSession, OmpExtensionApi, OmpExtensionContext, OmpHandler, OmpMessage, OmpSessionEvent } from "../src/omp-api";

const WINDOW_MS = 1000 / RAW_COALESCE_PER_SECOND;
const ENV = ["OMP_MOBILE_HOME", "TMUX_PANE"] as const;
const saved = new Map<string, string | undefined>();
let base: string;
let cleanup: (() => void) | undefined;

beforeEach(() => {
  for (const key of ENV) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  // Short base path: the socket path must fit macOS sun_path (103 bytes).
  base = mkdtempSync("/tmp/ompm-r-");
  process.env.OMP_MOBILE_HOME = join(base, "h");
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
  cleanup?.();
  cleanup = undefined;
  for (const key of ENV) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

type Body<K extends RawEventBody["kind"]> = Extract<RawEventBody, { kind: K }>;

async function start(initial: OmpMessage[] = []) {
  const messages = [...initial];
  let listener: (event: OmpSessionEvent) => void = () => {};
  let sessionId = "sess-1";
  const state: { streamMessage: OmpMessage | null } = { streamMessage: null };
  const control = { streaming: false };
  const sessionManager = { getSessionId: () => sessionId, getCwd: () => base };
  const session: OmpAgentSession = {
    sessionManager,
    messages,
    state,
    get isStreaming() {
      return control.streaming;
    },
    subscribe: (fn) => {
      listener = fn;
      return () => {};
    },
    prompt: async () => true,
    abort: async () => {},
  };
  const main = { id: "main", kind: "main" as const, status: "idle" as const, session };
  const registry = { get: (id: string) => (id === "main" ? main : undefined), list: () => [main], onChange: () => () => {} };
  const handlers = new Map<string, OmpHandler[]>();
  const bus = new Map<string, (data: unknown) => void>();
  const api: OmpExtensionApi = {
    pi: { AgentRegistry: { global: () => registry }, VERSION: "19.2.1" },
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    events: {
      on: (channel, handler) => {
        bus.set(channel, handler);
        return () => {};
      },
    },
  };
  ompMobileBridge(api);
  const ctx: OmpExtensionContext = { hasUI: true, cwd: base, sessionManager, agent: { kind: "main", id: "main" } };
  const fire = (event: string, payload: unknown = { type: event }) => handlers.get(event)?.forEach((handler) => handler(payload, ctx));
  fire("session_start");

  const hosts = join(process.env.OMP_MOBILE_HOME!, "hosts");
  const file = readdirSync(hosts).find((name) => name.endsWith(".json"))!;
  const registration = HostRegistration.parse(JSON.parse(readFileSync(join(hosts, file), "utf8")));
  const frames: IpcExtensionMessage[] = [];
  const invalid: string[] = [];
  const lines = new LineDecoder();
  let wake = () => {};
  const socket: Socket<undefined> = await Bun.connect({
    unix: registration.socketPath,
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
  cleanup = () => {
    socket.end();
    fire("session_shutdown");
  };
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

  const events = () => frames.flatMap((frame) => (frame.t === "ipc.raw.event" ? [frame] : []));
  const bodies = <K extends RawEventBody["kind"]>(kind: K): Body<K>[] =>
    events().flatMap((frame) => (frame.body.kind === kind ? [frame.body as Body<K>] : []));
  return {
    messages,
    state,
    control,
    setSessionId: (id: string) => {
      sessionId = id;
    },
    emit: (event: OmpSessionEvent) => listener(event),
    fire,
    bus: (channel: string, data: unknown) => bus.get(channel)?.(data),
    frames,
    invalid,
    events,
    bodies,
    send,
    sync,
  };
}

const T0 = Date.parse("2026-09-28T10:00:00.000Z");
const partial = (text: string): OmpMessage => ({ role: "assistant", content: [{ type: "text", text }], timestamp: T0 });
const messageUpdate = (text: string): OmpSessionEvent => ({
  type: "message_update",
  message: partial(text),
  assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text.slice(-1), partial: partial(text) },
});
const toolUpdate = (toolCallId: string, output: string): OmpSessionEvent => ({
  type: "tool_execution_update",
  toolCallId,
  toolName: "bash",
  args: { command: "make test" },
  partialResult: { content: [{ type: "text", text: output }], details: {} },
});

test("message_update bursts go out at most RAW_COALESCE_PER_SECOND a second, latest wins, flushed before message_end", async () => {
  const bridge = await start([{ role: "user", content: "hi", timestamp: T0 }]);
  bridge.emit({ type: "agent_start" });
  bridge.emit({ type: "message_start", message: partial("") });
  // An update every 5 ms for one second, each carrying the whole text so far.
  let text = "";
  for (let elapsed = 0; elapsed < 1000; elapsed += 5) {
    if (elapsed > 0) jest.advanceTimersByTime(5);
    text += "x";
    bridge.emit(messageUpdate(text));
  }
  const final: OmpMessage = { ...partial(text), stopReason: "stop" };
  bridge.messages.push(final);
  bridge.emit({ type: "message_end", message: final });
  bridge.emit({ type: "agent_end", messages: [final] });
  await bridge.sync();

  const session = bridge.bodies("session");
  expect(session.map((b) => b.event.type).filter((type) => type !== "message_update")).toEqual([
    "agent_start",
    "message_start",
    "message_end",
    "agent_end",
  ]);
  const updates = session.filter((b) => b.event.type === "message_update");
  // RAW_COALESCE_PER_SECOND sent on their windows during the second, plus the newest one flushed by message_end.
  expect(updates).toHaveLength(RAW_COALESCE_PER_SECOND + 1);
  const endAt = session.findIndex((b) => b.event.type === "message_end");
  expect(session[endAt - 1]).toEqual({ kind: "session", index: 1, event: { type: "message_update", message: partial(text) } });
  // Every update targets the position the message lands at, and none carries the raw delta.
  expect(updates.every((b) => b.index === 1 && !("assistantMessageEvent" in b.event))).toBe(true);
  expect(session[endAt]).toEqual({ kind: "session", index: 1, event: { type: "message_end", message: final } });
  // agent_end goes without its messages.
  expect(session.at(-1)).toEqual({ kind: "session", event: { type: "agent_end" } });
  const seqs = bridge.events().map((frame) => frame.seq);
  expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));
  expect(bridge.invalid).toEqual([]);
});

test("running tools: updates coalesce per tool call, and snapshots carry each call's latest event until it ends", async () => {
  const bridge = await start();
  bridge.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "make test" } });
  bridge.emit({ type: "tool_execution_start", toolCallId: "call-2", toolName: "bash", args: { command: "make test" } });
  bridge.emit(toolUpdate("call-1", "a"));
  bridge.emit(toolUpdate("call-2", "b"));
  bridge.emit(toolUpdate("call-1", "a a"));
  bridge.emit(toolUpdate("call-1", "a a a"));
  let snapshot = await bridge.sync();
  expect(snapshot.tools).toEqual([toolUpdate("call-1", "a a a"), toolUpdate("call-2", "b")]);
  // The snapshot flushed the waiting update first, so its seq covers it.
  const updates = bridge.bodies("session").filter((b) => b.event.type === "tool_execution_update");
  expect(updates.map((b) => b.event)).toEqual([toolUpdate("call-1", "a"), toolUpdate("call-2", "b"), toolUpdate("call-1", "a a a")]);
  expect(snapshot.seq).toBe(bridge.events().at(-1)!.seq);

  // An update still inside its window when the tool ends goes out before the end.
  jest.advanceTimersByTime(WINDOW_MS);
  bridge.emit(toolUpdate("call-1", "one"));
  bridge.emit(toolUpdate("call-1", "one two"));
  bridge.emit({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", isError: false });
  snapshot = await bridge.sync();
  expect(bridge.bodies("session").slice(-3).map((b) => b.event)).toEqual([
    toolUpdate("call-1", "one"),
    toolUpdate("call-1", "one two"),
    { type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", isError: false },
  ]);
  expect(snapshot.tools).toEqual([toolUpdate("call-2", "b")]);

  // A tool result message settles its call too.
  const result: OmpMessage = { role: "toolResult", toolCallId: "call-2", toolName: "bash", content: [{ type: "text", text: "ok" }], timestamp: T0 };
  bridge.messages.push(result);
  bridge.emit({ type: "message_end", message: result });
  snapshot = await bridge.sync();
  expect(snapshot.tools).toEqual([]);
  expect(snapshot.messages).toEqual([result]);
  expect(bridge.bodies("session").at(-1)).toEqual({ kind: "session", index: 0, event: { type: "message_end", message: result } });
  expect(bridge.invalid).toEqual([]);
});

test("bus frames and approval hooks are forwarded raw and kept for snapshots; resets clear them", async () => {
  const bridge = await start();
  const progress = (status: string) => ({ parentToolCallId: "task-1", progress: { id: "Scout", index: 0, status, recentOutput: ["x".repeat(10)] } });
  const lifecycle = (status: string) => ({ parentToolCallId: "task-1", id: "Scout", index: 0, agent: "sonic", status });
  bridge.bus("task:subagent:lifecycle", lifecycle("started"));
  bridge.bus("task:subagent:progress", progress("running"));
  bridge.bus("task:subagent:progress", progress("completed"));
  bridge.bus("task:subagent:progress", { parentToolCallId: "task-1", progress: { id: "Other", index: 1, status: "running" } });
  const requested = { type: "tool_approval_requested", toolCallId: "call-9", toolName: "bash", reason: "writes outside cwd" };
  bridge.fire("tool_approval_requested", requested);
  bridge.fire("tool_approval_requested", { type: "tool_approval_requested", toolCallId: "call-10", toolName: "edit" });
  bridge.fire("tool_approval_resolved", { type: "tool_approval_resolved", toolCallId: "call-10", approved: true });

  let snapshot = await bridge.sync();
  expect(bridge.bodies("bus").map((b) => [b.channel, b.data])).toEqual([
    ["task:subagent:lifecycle", lifecycle("started")],
    ["task:subagent:progress", progress("running")],
    ["task:subagent:progress", progress("completed")],
    ["task:subagent:progress", { parentToolCallId: "task-1", progress: { id: "Other", index: 1, status: "running" } }],
  ]);
  expect(bridge.bodies("hook").map((b) => b.name)).toEqual(["tool_approval_requested", "tool_approval_requested", "tool_approval_resolved"]);
  // Latest frame per (parent call, child, channel), least recently updated first.
  expect(snapshot.bus).toEqual([
    { channel: "task:subagent:lifecycle", data: lifecycle("started") },
    { channel: "task:subagent:progress", data: progress("completed") },
    { channel: "task:subagent:progress", data: { parentToolCallId: "task-1", progress: { id: "Other", index: 1, status: "running" } } },
  ]);
  expect(snapshot.approvals).toEqual([requested]);

  // Compaction invalidates positions and per-tool state; approvals stay with the logical session.
  bridge.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash" });
  bridge.fire("session_compact");
  snapshot = await bridge.sync();
  expect(bridge.bodies("reset").at(-1)).toEqual({ kind: "reset", reason: "compacted", logicalSessionId: "sess-1" });
  expect([snapshot.bus, snapshot.tools, snapshot.approvals]).toEqual([[], [], [requested]]);

  // A logical session change drops approvals too.
  bridge.setSessionId("sess-2");
  bridge.fire("session_switch");
  snapshot = await bridge.sync();
  expect(bridge.bodies("reset").at(-1)).toEqual({ kind: "reset", reason: "session-switched", logicalSessionId: "sess-2", previousLogicalSessionId: "sess-1" });
  expect([snapshot.logicalSessionId, snapshot.approvals]).toEqual(["sess-2", []]);
  expect(bridge.invalid).toEqual([]);
});

test("the reconcile tick sends messages appended without message_end, and a shrinking history resets", async () => {
  const bridge = await start([{ role: "user", content: "one", timestamp: T0 }]);
  const shell: OmpMessage = { role: "bashExecution", command: "ls", output: "README.md", exitCode: 0, timestamp: T0 };
  const note: OmpMessage = { role: "custom", customType: "note", content: "n", display: true, timestamp: T0 };
  const reply: OmpMessage = { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: T0 };
  bridge.messages.push(shell, note);
  bridge.messages.push(reply);
  bridge.emit({ type: "message_end", message: reply });
  // Not while a run streams: positions are still moving.
  bridge.control.streaming = true;
  jest.advanceTimersByTime(ROSTER_POLL_MS);
  await bridge.sync();
  expect(bridge.bodies("messages")).toEqual([]);
  bridge.control.streaming = false;
  jest.advanceTimersByTime(ROSTER_POLL_MS);
  await bridge.sync();
  // Only the positions nobody reported: the reply had its message_end.
  expect(bridge.bodies("messages")).toEqual([{ kind: "messages", start: 1, messages: [shell, note] }]);
  jest.advanceTimersByTime(ROSTER_POLL_MS);
  await bridge.sync();
  expect(bridge.bodies("messages")).toHaveLength(1);

  bridge.messages.splice(1);
  jest.advanceTimersByTime(ROSTER_POLL_MS);
  const snapshot = await bridge.sync();
  expect(bridge.bodies("reset")).toEqual([{ kind: "reset", reason: "transcript-rewritten", logicalSessionId: "sess-1" }]);
  expect(snapshot.messages).toHaveLength(1);
  expect(bridge.invalid).toEqual([]);
});

test("the bridge advertises heartbeatMs and re-sends ipc.host every beat only while the run is live", async () => {
  const bridge = await start([{ role: "user", content: "hi", timestamp: T0 }]);
  bridge.send({ t: "ipc.hello", protocol: 1 });
  await bridge.sync();
  expect(bridge.frames.find((frame) => frame.t === "ipc.hello.ok")).toMatchObject({ heartbeatMs: HEARTBEAT_MS });
  const hostFrames = () => bridge.frames.filter((frame) => frame.t === "ipc.host");

  // Idle: an unchanged summary is never re-sent.
  let mark = hostFrames().length;
  jest.advanceTimersByTime(HEARTBEAT_MS * 3);
  await bridge.sync();
  expect(hostFrames()).toHaveLength(mark);

  bridge.control.streaming = true;
  bridge.emit({ type: "agent_start" });
  await bridge.sync();
  mark = hostFrames().length;
  const running = hostFrames().at(-1)!;
  expect(running).toMatchObject({ host: { runState: "running" } });
  jest.advanceTimersByTime(HEARTBEAT_MS * 3);
  await bridge.sync();
  // One beat per interval, each the same summary.
  expect(hostFrames().slice(mark)).toEqual([running, running, running]);

  bridge.control.streaming = false;
  bridge.emit({ type: "agent_end", messages: [] });
  await bridge.sync();
  mark = hostFrames().length;
  expect(hostFrames().at(-1)).toMatchObject({ host: { runState: "idle" } });
  jest.advanceTimersByTime(HEARTBEAT_MS * 3);
  await bridge.sync();
  expect(hostFrames()).toHaveLength(mark);
  expect(bridge.invalid).toEqual([]);
});

test("snapshots carry the newest messages at absolute positions, fewer when the frame would exceed 8 MB", async () => {
  const small = Array.from({ length: SNAPSHOT_MESSAGES_MAX + 50 }, (_, i): OmpMessage => ({ role: "user", content: `m${i}`, timestamp: T0 }));
  let bridge = await start(small);
  const streaming = partial("so far");
  bridge.state.streamMessage = streaming;
  let snapshot = await bridge.sync();
  expect([snapshot.start, snapshot.messages.length]).toEqual([50, SNAPSHOT_MESSAGES_MAX]);
  expect(snapshot.messages[0]).toEqual(small[50]!);
  expect(snapshot.streamMessage).toEqual(streaming);
  // Once the streamed message is in the list it is not repeated.
  bridge.messages.push(streaming);
  expect((await bridge.sync()).streamMessage).toBeNull();
  cleanup?.();

  // 450 messages of ~60 KB: 400 → 200 → 100 (≈6 MB) fits.
  const big = Array.from({ length: 450 }, (_, i): OmpMessage => ({ role: "user", content: `${i}:${"y".repeat(60_000)}`, timestamp: T0 }));
  bridge = await start(big);
  snapshot = await bridge.sync();
  expect([snapshot.start, snapshot.messages.length]).toEqual([350, 100]);
  expect(snapshot.messages[0]?.content).toStartWith("350:");
  cleanup?.();

  // Never below the minimum, even when that stays over the bound (20 × ~480 KB).
  const huge = Array.from({ length: 30 }, (_, i): OmpMessage => ({ role: "user", content: [{ type: "text", text: `${i}${"z".repeat(60_000)}` }, ...Array.from({ length: 7 }, () => ({ type: "text", text: "w".repeat(60_000) }))], timestamp: T0 }));
  bridge = await start(huge);
  snapshot = await bridge.sync();
  expect([snapshot.start, snapshot.messages.length]).toEqual([30 - SNAPSHOT_MESSAGES_MIN, SNAPSHOT_MESSAGES_MIN]);
  expect(bridge.invalid).toEqual([]);
});
