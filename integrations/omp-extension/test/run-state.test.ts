/**
 * Run tracking against a fake OMP session that replays what OMP 19.2.1 was observed to send:
 * the run-state listener brackets a run, `agent_pause` leaves it open, and
 * `/clear` and `/new` close it with no `agent_end`. Sessions without the listener are covered by the other host tests.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { BridgeHost } from "../src/host";
import type { OmpAgentSession, OmpSessionEvent } from "../src/omp-api";

const dirs: string[] = [];
const hosts: BridgeHost[] = [];
const T0 = Date.parse("2026-11-26T10:00:00.000Z");
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { runActive?: boolean } = {}) {
  const dir = mkdtempSync("/tmp/ompm-r-");
  dirs.push(dir);
  const clock = { now: T0 };
  let onEvent: (event: OmpSessionEvent) => void = () => {};
  let onRun: (state: "running" | "idle") => void = () => {};
  const session: OmpAgentSession = {
    sessionManager: { getSessionId: () => "sess-1", getCwd: () => dir },
    messages: [],
    isStreaming: false,
    isRunActive: options.runActive ?? false,
    subscribe: (fn) => {
      onEvent = fn;
      return () => {};
    },
    subscribeRunState: (fn) => {
      onRun = fn;
      return () => {};
    },
    prompt: async () => true,
    abort: async () => {},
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
    now: () => clock.now,
  });
  host.start();
  hosts.push(host);
  return { host, clock, emit: (event: OmpSessionEvent) => onEvent(event), run: (state: "running" | "idle") => onRun(state) };
}

test("/clear on a run paused on background work closes it, though OMP sends no agent_end", () => {
  const s = setup();
  s.run("running");
  // OMP reports the run before the loop's agent_start: the first running summary already shows the loader.
  expect(s.host.summary()).toMatchObject({ runState: "running", activity: { verb: "Working…" } });
  s.emit({ type: "agent_start" });
  s.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: {}, intent: "Starting the build" });
  s.emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false });
  s.emit({ type: "agent_pause", yielded: true, awaiting: true });
  expect(s.host.summary()).toMatchObject({
    runState: "running",
    turnStartedAt: new Date(T0).toISOString(),
    activity: { verb: "Starting the build" },
  });

  s.run("idle");
  const summary = s.host.summary();
  expect(summary.runState).toBe("idle");
  expect(summary.activity).toBeUndefined();
  expect(summary.turnStartedAt).toBeUndefined();
});

test("/new mid-run closes it, and the next run does not inherit its tool call or start time", () => {
  const s = setup();
  s.run("running");
  s.emit({ type: "agent_start" });
  s.emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "wait", args: {} });
  expect(s.host.summary().blocked_since).toMatchObject({ toolCallId: "c1" });

  s.run("idle");
  expect(s.host.summary()).toMatchObject({ runState: "idle", blocked_since: null });

  s.clock.now = T0 + 60_000;
  s.run("running");
  s.emit({ type: "agent_start" });
  expect(s.host.summary()).toMatchObject({
    runState: "running",
    blocked_since: null,
    turnStartedAt: new Date(T0 + 60_000).toISOString(),
  });
});

test("a pause and its continuation are one run: it stays running and keeps its start time", () => {
  const s = setup();
  s.run("running");
  s.emit({ type: "agent_start" });
  s.emit({ type: "agent_pause", yielded: true, awaiting: false });
  expect(s.host.summary().runState).toBe("running");

  s.clock.now = T0 + 60_000;
  s.emit({ type: "agent_start" });
  expect(s.host.summary()).toMatchObject({ runState: "running", turnStartedAt: new Date(T0).toISOString() });

  s.run("idle");
  s.emit({ type: "agent_end" });
  const summary = s.host.summary();
  expect(summary.runState).toBe("idle");
  expect(summary.turnStartedAt).toBeUndefined();
});

test("a host bound to a run paused on background work reports it running", () => {
  const summary = setup({ runActive: true }).host.summary();
  expect(summary.runState).toBe("running");
  expect(summary.activity).toEqual({ verb: "Working…" });
});
