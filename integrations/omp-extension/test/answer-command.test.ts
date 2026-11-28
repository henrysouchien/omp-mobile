/**
 * The phone's write routes beyond prompt/abort, against a fake OMP session, extension API and `ask` override:
 * `ipc.answer` (settling an owned ask), `ipc.command` (typed session commands through OMP's extension API), the host
 * commands behind the `/` guard, and the manifest entries that advertise them. Every frame is validated against the
 * contract.
 */
import { afterEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { parseIpcMessage, type IpcExtensionMessage, type IpcRawSnapshotOk, type OmpHostSummary } from "@omp-mobile/contracts";
import type { AskOverride } from "../src/ask-tool";
import { ANSWER_RECEIPT_WINDOW_MS, BridgeHost } from "../src/host";
import { LineDecoder } from "../src/ndjson";
import {
  probeCommandSurfaces,
  type OmpAgentRef,
  type OmpAgentSession,
  type OmpCommandContext,
  type OmpExtensionApi,
  type OmpModel,
  type OmpSessionEvent,
  type SelfCheck,
} from "../src/omp-api";

const dirs: string[] = [];
const hosts: BridgeHost[] = [];
afterEach(() => {
  jest.useRealTimers();
  for (const host of hosts.splice(0)) host.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `silent`: the override settles but OMP never reports the call's end. */
type Settle = "settled" | "silent" | "not-pending" | "invalid";

interface FakeOmp {
  host: BridgeHost;
  api: OmpExtensionApi;
  session: OmpAgentSession;
  emit(event: OmpSessionEvent): void;
  /** Re-runs `session_start`'s self-check with the override owning `ask` (or not) on this session. */
  own(owned: boolean): void;
  /** Every OMP API call the bridge made, as `[method, ...args]`. */
  calls: unknown[][];
  /** What the fake ask override answers per tool call id (default `not-pending`). */
  settle: Map<string, Settle>;
  withdrawn: () => number;
  /**
   * Live knobs the fake session reads. `compact`: how OMP's interactive compact ends — `committed` (emits
   * `session_compact`, then `onComplete`), `nothing` (`onError` with OMP's no-op reason) or `silent` (neither);
   * it resolves every time, as executeCompaction does.
   */
  state: { model: OmpModel; levels: string[] | undefined; sessionId: string; hasKey: boolean; compact: "committed" | "nothing" | "silent" };
}

const anthropic: OmpModel = { id: "claude-opus", provider: "anthropic", api: "anthropic-messages", name: "Claude Opus" };
const gpt: OmpModel = { id: "gpt-5", provider: "openai", api: "openai-responses", name: "GPT-5", identity: { class: "openai" } };

/**
 * `withApi: false` leaves the extension API out; `withAsk: false` the override; `selfCheck` overrides the clean
 * self-check of OMP 19.2.1 (no surface missing, `ask` not owned until {@link FakeOmp.own}). A settled answer ends
 * the call the way OMP does: `tool_execution_end` right after the override resolved (unless `silent`).
 */
function start(options: { withApi?: boolean; withAsk?: boolean; api?: Partial<OmpExtensionApi>; selfCheck?: Partial<SelfCheck> } = {}): FakeOmp {
  const home = mkdtempSync("/tmp/ompm-a-");
  dirs.push(home);
  const calls: unknown[][] = [];
  const settle = new Map<string, Settle>();
  const state: FakeOmp["state"] = {
    model: anthropic,
    levels: ["minimal", "low", "medium", "high", "max"],
    sessionId: "sess-1",
    hasKey: true,
    compact: "committed",
  };
  const listeners = new Set<(event: OmpSessionEvent) => void>();
  const emit = (event: OmpSessionEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  const commandContext = (): OmpCommandContext => ({
    newSession: async () => ({ cancelled: false }),
    switchSession: async () => ({ cancelled: false }),
    compact: async (instructionsOrOptions) => {
      calls.push(["compact", instructionsOrOptions]);
      const options = typeof instructionsOrOptions === "object" ? instructionsOrOptions : undefined;
      if (state.compact === "committed") {
        host.onCompacted();
        options?.onComplete?.({ summary: "summary" });
      } else if (state.compact === "nothing") {
        options?.onError?.(new Error("Nothing to compact (session too small)"));
      }
    },
    models: {
      list: () => [anthropic, gpt, { ...gpt }],
      resolve: (spec) => [anthropic, gpt].find((model) => `${model.provider}/${model.id}` === spec || model.id === spec),
    },
  });
  const session: OmpAgentSession = {
    sessionManager: { getSessionId: () => state.sessionId, getCwd: () => home },
    messages: [],
    isStreaming: false,
    get model() {
      return state.model;
    },
    extensionRunner: { createCommandContext: commandContext },
    getAvailableThinkingLevels: () => state.levels ?? [],
    slashCommands: [
      { name: "fix", description: "Fix from a file" },
      { name: "review", description: "shadowed by the custom command" },
    ],
    mcpPromptCommands: [{ command: { name: "docs" } }],
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    prompt: async (text) => {
      calls.push(["prompt", text]);
      return !text.startsWith("/");
    },
    abort: async () => {},
  };
  const api: OmpExtensionApi = {
    pi: {},
    on: () => {},
    getCommands: () => [
      { name: "hello", description: "Say hello", source: "extension" },
      { name: "review", description: "Review the diff", source: "prompt" },
      { name: "docs", source: "prompt" },
      { name: "skill:lint", description: "A skill", source: "skill" },
    ],
    setSessionName: async (name) => {
      calls.push(["setSessionName", name]);
    },
    setThinkingLevel: (level) => {
      calls.push(["setThinkingLevel", level]);
    },
    setServiceTier: (family, tier) => {
      calls.push(["setServiceTier", family, tier]);
    },
    setModel: async (model) => {
      calls.push(["setModel", `${model.provider}/${model.id}`]);
      return state.hasKey;
    },
    ...options.api,
  };
  let withdrawn = 0;
  const ask: AskOverride = {
    definition: {},
    activate: () => true,
    answer: (toolCallId, answer) => {
      calls.push(["answer", toolCallId, answer]);
      const outcome = settle.get(toolCallId) ?? "not-pending";
      if (outcome === "settled") queueMicrotask(() => emit({ type: "tool_execution_end", toolCallId, toolName: "ask", isError: false }));
      return outcome === "silent" ? "settled" : outcome;
    },
    cancel: (toolCallId) => {
      calls.push(["cancel", toolCallId]);
      const outcome = settle.get(toolCallId);
      if (outcome !== "settled" && outcome !== "silent") return "not-pending";
      if (outcome === "settled") queueMicrotask(() => emit({ type: "tool_execution_end", toolCallId, toolName: "ask", isError: true }));
      return "settled";
    },
    withdrawAll: () => {
      withdrawn += 1;
    },
    pending: () => [],
  };
  const refs: OmpAgentRef[] = [{ id: "main", kind: "main", status: "idle", session }];
  const selfCheck: SelfCheck = {
    ompVersion: "19.2.1",
    ask: [],
    command: [],
    askRegistered: options.withAsk !== false,
    askOwned: false,
    ...options.selfCheck,
  };
  const host = new BridgeHost({
    session,
    registry: { get: (id) => refs.find((ref) => ref.id === id), list: () => refs, onChange: () => () => {} },
    agentId: "main",
    home,
    ompVersion: selfCheck.ompVersion,
    fallbackCwd: home,
    logger: { warn: () => {} },
    tmux: null,
    ...(options.withApi === false ? {} : { api }),
    ...(options.withAsk === false ? {} : { ask }),
    selfCheck,
  });
  host.start();
  hosts.push(host);
  const own = (owned: boolean) => host.setSelfCheck({ ...selfCheck, askOwned: owned });
  return { host, api, session, emit, own, calls, settle, withdrawn: () => withdrawn, state };
}

async function connect(host: BridgeHost) {
  const frames: IpcExtensionMessage[] = [];
  const invalid: string[] = [];
  const lines = new LineDecoder();
  // Several requests may wait at once (an answer's receipt behind a snapshot round trip).
  const waiters = new Set<() => void>();
  const socket = await Bun.connect({
    unix: host.socketPath,
    socket: {
      data: (_socket, chunk) => {
        for (const line of lines.push(chunk)) {
          const parsed = parseIpcMessage(line, "extension");
          if (parsed.ok) frames.push(parsed.message);
          else invalid.push(parsed.error);
        }
        for (const wake of [...waiters]) wake();
      },
    },
  });
  const send = (message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
  const waitFor = async (match: (frame: IpcExtensionMessage) => boolean, from = 0): Promise<IpcExtensionMessage> => {
    for (;;) {
      const found = frames.slice(from).find(match);
      if (found) return found;
      await new Promise<void>((resolve) => {
        const wake = () => {
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
      });
    }
  };
  /** Round trip that returns a snapshot once every earlier frame has arrived (and every earlier frame was handled). */
  const sync = async (): Promise<IpcRawSnapshotOk> => {
    const from = frames.length;
    send({ t: "ipc.raw.snapshot" });
    const reply = await waitFor((frame) => frame.t === "ipc.raw.snapshot.ok", from);
    if (reply.t !== "ipc.raw.snapshot.ok") throw new Error("unreachable");
    return reply;
  };
  const result = async (clientOperationId: string) => {
    const reply = await waitFor((frame) => frame.t === "ipc.result" && frame.clientOperationId === clientOperationId);
    if (reply.t !== "ipc.result") throw new Error("unreachable");
    return { outcome: reply.outcome, code: reply.code, detail: reply.detail };
  };
  const answer = (clientOperationId: string, interactionId: string, answer: unknown, logicalSessionId = "sess-1") => {
    send({ t: "ipc.answer", clientOperationId, logicalSessionId, interactionId, answer });
    return result(clientOperationId);
  };
  const command = (clientOperationId: string, command: unknown, logicalSessionId = "sess-1") => {
    send({ t: "ipc.command", clientOperationId, logicalSessionId, command });
    return result(clientOperationId);
  };
  const prompt = (clientOperationId: string, text: string) => {
    send({ t: "ipc.prompt", clientOperationId, logicalSessionId: "sess-1", text });
    return result(clientOperationId);
  };
  send({ t: "ipc.subscribe" });
  await sync();
  return { frames, invalid, send, sync, answer, command, prompt, end: () => socket.end() };
}

const operations = (host: OmpHostSummary) => Object.fromEntries(host.capabilities.operations.map((op) => [op.id, [op.support, op.reason]]));
const pick = { kind: "select", answers: [{ questionId: "q1", selected: ["SQLite"] }] };

test("omp.answer-ui is supported only while the bridge owns ask; omp.command needs the extension API", async () => {
  const omp = start();
  const client = await connect(omp.host);
  expect(operations(omp.host.summary())["omp.answer-ui"]).toEqual(["unsupported", expect.stringContaining("does not own ask")]);
  expect(omp.host.summary().capabilities.interactionRecovery).toBe("none");
  expect(operations(omp.host.summary())["omp.command"]?.[0]).toBe("supported");
  // Not owned: an answer never reaches the override.
  expect(await client.answer("not-owned", "ask:call-1", pick)).toMatchObject({ outcome: "rejected", code: "capability-unsupported" });

  // Owning ask flips the capability for subscribers, and back.
  const lastSummary = async () => {
    await client.sync();
    return client.frames.flatMap((frame) => (frame.t === "ipc.host" ? [frame.host] : [])).at(-1)!;
  };
  omp.own(true);
  let summary = await lastSummary();
  expect(operations(summary)["omp.answer-ui"]?.[0]).toBe("supported");
  expect(summary.capabilities.interactionRecovery).toBe("unverified");
  omp.own(false);
  summary = await lastSummary();
  expect(operations(summary)["omp.answer-ui"]?.[0]).toBe("unsupported");

  const bare = start({ withApi: false, withAsk: false });
  bare.own(true);
  expect(operations(bare.host.summary())["omp.answer-ui"]).toEqual(["unsupported", expect.stringContaining("could not take over")]);
  expect(operations(bare.host.summary())["omp.command"]?.[0]).toBe("unsupported");
  expect(omp.calls.filter(([method]) => method === "answer")).toEqual([]);
  expect(client.invalid).toEqual([]);
  client.end();
});

test.each(["19.0.0", "19.0.0-rc.1", "19.2.1", "unknown"])(
  "compatible OMP %s accepts phone answers and commands regardless of its version",
  async (ompVersion) => {
    const omp = start({ selfCheck: { ompVersion } });
    omp.own(true);
    const client = await connect(omp.host);
    omp.settle.set("call-1", "settled");
    expect(await client.answer("answer", "ask:call-1", pick)).toMatchObject({ outcome: "admitted" });
    expect(await client.command("rename", { op: "rename", name: "phone" })).toMatchObject({ outcome: "admitted" });
    expect(client.invalid).toEqual([]);
    client.end();
  },
);

test("a surface the self-check finds missing turns only its lane off, naming it; the patch version does not", async () => {
  const omp = start({ selfCheck: { ompVersion: "19.2.2", ask: ["api.pi.AskTool"], command: ["ctx.compact(options)", "api.setModel"] } });
  omp.own(true);
  const client = await connect(omp.host);
  const answerReason = "OMP 19.2.2: api.pi.AskTool missing; update the bridge";
  const commandReason = "OMP 19.2.2: ctx.compact(options), api.setModel missing; update the bridge";
  const ops = operations(omp.host.summary());
  expect(ops["omp.answer-ui"]).toEqual(["unsupported", answerReason]);
  expect(ops["omp.command"]).toEqual(["unsupported", commandReason]);
  expect(omp.host.summary().capabilities.interactionRecovery).toBe("none");
  omp.settle.set("call-1", "settled");
  expect(await client.answer("answer", "ask:call-1", pick)).toEqual({ outcome: "rejected", code: "capability-unsupported", detail: answerReason });
  expect(await client.command("rename", { op: "rename", name: "x" })).toEqual({ outcome: "rejected", code: "capability-unsupported", detail: commandReason });
  expect(omp.calls).toEqual([]);
  client.end();

  // The same unprobed patch with every surface present runs both lanes.
  const clean = start({ selfCheck: { ompVersion: "19.2.2" } });
  clean.own(true);
  const cleanOps = operations(clean.host.summary());
  expect(cleanOps["omp.answer-ui"]?.[0]).toBe("supported");
  expect(cleanOps["omp.command"]?.[0]).toBe("supported");
});

test("the command self-check names each missing surface; a complete OMP has none", () => {
  const omp = start();
  expect(probeCommandSurfaces(omp.api, omp.session)).toEqual([]);
  for (const name of ["getCommands", "setSessionName", "setThinkingLevel", "setServiceTier", "setModel"] as const) {
    expect(probeCommandSurfaces({ ...omp.api, [name]: undefined }, omp.session)).toEqual([`api.${name}`]);
  }
  const context = omp.session.extensionRunner!.createCommandContext();
  const withContext = (patch: Record<string, unknown>): OmpAgentSession => ({
    ...omp.session,
    extensionRunner: { createCommandContext: () => ({ ...context, ...patch }) as OmpCommandContext },
  });
  expect(probeCommandSurfaces(omp.api, withContext({ models: { ...context.models, list: undefined } }))).toEqual(["ctx.models.list"]);
  expect(probeCommandSurfaces(omp.api, withContext({ models: { ...context.models, resolve: undefined } }))).toEqual(["ctx.models.resolve"]);
  expect(probeCommandSurfaces(omp.api, withContext({ models: undefined }))).toEqual(["ctx.models.list", "ctx.models.resolve"]);
  expect(probeCommandSurfaces(omp.api, withContext({ compact: undefined }))).toEqual(["ctx.compact(options)"]);
  // A compact that takes no argument cannot carry the `{ onComplete, onError }` receipt.
  expect(probeCommandSurfaces(omp.api, withContext({ compact: async () => {} }))).toEqual(["ctx.compact(options)"]);
  expect(probeCommandSurfaces(omp.api, { ...omp.session, extensionRunner: undefined })).toEqual(["session.extensionRunner.createCommandContext"]);
  const throwing: OmpAgentSession = {
    ...omp.session,
    extensionRunner: {
      createCommandContext: () => {
        throw new Error("runtime not initialized");
      },
    },
  };
  expect(probeCommandSurfaces(omp.api, throwing)).toEqual(["session.extensionRunner.createCommandContext"]);
});

test("ipc.answer: fenced to the session, refuses settled and malformed answers, admitted once the call ends", async () => {
  const omp = start();
  omp.own(true);
  const client = await connect(omp.host);
  omp.settle.set("call-1", "settled");
  omp.settle.set("call-bad", "invalid");
  omp.settle.set("call-2", "settled");

  expect(await client.answer("stale", "ask:call-1", pick, "other-session")).toMatchObject({ outcome: "rejected", code: "stale-session" });
  // Tool approvals have no phone route.
  expect(await client.answer("approval", "call-1", pick)).toMatchObject({ outcome: "rejected", code: "answer-invalid" });
  expect(omp.calls).toEqual([]);

  // Answered in the terminal first (or never pending): the loser of the race.
  expect(await client.answer("late", "ask:call-0", pick)).toMatchObject({ outcome: "rejected", code: "interaction-not-pending" });
  expect(await client.answer("bad", "ask:call-bad", { kind: "select", answers: [{ questionId: "q1", selected: ["Nope"] }] })).toMatchObject({
    outcome: "rejected",
    code: "answer-invalid",
  });

  const mark = client.frames.length;
  expect(await client.answer("ok", "ask:call-1", pick)).toEqual({ outcome: "admitted", code: undefined, detail: undefined });
  // The call's end reaches the companion before the receipt, so the pending question is gone when the phone hears back.
  const after = client.frames.slice(mark);
  const endAt = after.findIndex((frame) => frame.t === "ipc.raw.event" && frame.body.kind === "session" && frame.body.event.type === "tool_execution_end");
  const resultAt = after.findIndex((frame) => frame.t === "ipc.result" && frame.clientOperationId === "ok");
  expect(endAt).toBeGreaterThanOrEqual(0);
  expect(endAt).toBeLessThan(resultAt);

  // Cancel is OMP's user cancel.
  expect(await client.answer("cancel", "ask:call-2", { kind: "cancel" })).toMatchObject({ outcome: "admitted" });
  expect(omp.calls).toEqual([
    ["answer", "call-0", pick],
    ["answer", "call-bad", { kind: "select", answers: [{ questionId: "q1", selected: ["Nope"] }] }],
    ["answer", "call-1", pick],
    ["cancel", "call-2"],
  ]);
  expect(client.invalid).toEqual([]);
  client.end();
});

test("ipc.answer that settles without the call ending in the window is unknown/no-receipt", async () => {
  const omp = start();
  omp.own(true);
  const client = await connect(omp.host);
  omp.settle.set("call-slow", "silent");
  jest.useFakeTimers();
  const pending = client.answer("slow", "ask:call-slow", pick);
  // Handled once the snapshot behind it is answered: the receipt timer is running.
  await client.sync();
  jest.advanceTimersByTime(ANSWER_RECEIPT_WINDOW_MS);
  expect(await pending).toMatchObject({ outcome: "unknown", code: "no-receipt" });
  expect(omp.calls).toEqual([["answer", "call-slow", pick]]);
  client.end();
});

test("ipc.command maps typed commands to OMP's extension API with OMP's refusals as details", async () => {
  const omp = start();
  const client = await connect(omp.host);

  expect(await client.command("stale", { op: "rename", name: "x" }, "other-session")).toMatchObject({ outcome: "rejected", code: "stale-session" });
  expect(await client.command("rename", { op: "rename", name: "Probe Title" })).toMatchObject({ outcome: "admitted" });

  // Thinking levels are checked against what the current model accepts; `off` always is.
  expect(await client.command("think", { op: "thinking", level: "high" })).toMatchObject({ outcome: "admitted" });
  expect(await client.command("think-off", { op: "thinking", level: "off" })).toMatchObject({ outcome: "admitted" });
  expect(await client.command("think-x", { op: "thinking", level: "xhigh" })).toMatchObject({
    outcome: "rejected",
    code: "command-failed",
    detail: expect.stringContaining("xhigh"),
  });

  // Service tiers target the current model's family, as /fast and /slow do.
  expect(await client.command("fast", { op: "serviceTier", tier: "fast" })).toMatchObject({ outcome: "admitted" });
  expect(await client.command("default", { op: "serviceTier", tier: "default" })).toMatchObject({ outcome: "admitted" });
  expect(await client.command("slow-claude", { op: "serviceTier", tier: "slow" })).toMatchObject({ outcome: "rejected", code: "command-unsupported" });
  omp.state.model = gpt;
  expect(await client.command("slow-gpt", { op: "serviceTier", tier: "slow" })).toMatchObject({ outcome: "admitted" });
  omp.state.model = { id: "local", provider: "ompm-synthetic", api: "ompm-synthetic-api" };
  expect(await client.command("no-tier", { op: "serviceTier", tier: "fast" })).toMatchObject({ outcome: "rejected", code: "command-failed" });
  omp.state.model = anthropic;

  expect(await client.command("compact", { op: "compact", instructions: "keep the tests" })).toMatchObject({ outcome: "admitted" });

  expect(await client.command("model", { op: "model", model: "openai/gpt-5" })).toMatchObject({ outcome: "admitted" });
  expect(await client.command("model-unknown", { op: "model", model: "nope" })).toMatchObject({
    outcome: "rejected",
    code: "command-failed",
    detail: "unknown model: nope",
  });
  // setModel resolves false when OMP has no API key for it.
  omp.state.hasKey = false;
  expect(await client.command("model-nokey", { op: "model", model: "gpt-5" })).toMatchObject({
    outcome: "rejected",
    code: "command-failed",
    detail: "no API key for openai/gpt-5",
  });

  expect(omp.calls).toEqual([
    ["setSessionName", "Probe Title"],
    ["setThinkingLevel", "high"],
    ["setThinkingLevel", "off"],
    ["setServiceTier", "anthropic", "priority"],
    ["setServiceTier", "anthropic", undefined],
    ["setServiceTier", "openai", "flex"],
    ["compact", "keep the tests"],
    ["setModel", "openai/gpt-5"],
    ["setModel", "openai/gpt-5"],
  ]);
  expect(client.invalid).toEqual([]);
  client.end();
});

test("ipc.command: a throwing OMP is command-failed with its message; a missing API is command-unsupported", async () => {
  const omp = start({
    api: {
      setSessionName: async () => {
        throw new Error("session file is read-only");
      },
      setThinkingLevel: undefined,
      setModel: undefined,
    },
  });
  const client = await connect(omp.host);
  expect(await client.command("rename", { op: "rename", name: "x" })).toEqual({
    outcome: "rejected",
    code: "command-failed",
    detail: "session file is read-only",
  });
  expect(await client.command("think", { op: "thinking", level: "low" })).toMatchObject({ outcome: "rejected", code: "command-unsupported" });
  expect(await client.command("model", { op: "model", model: "gpt-5" })).toMatchObject({ outcome: "rejected", code: "command-unsupported" });
  expect(client.invalid).toEqual([]);
  client.end();
});

// OMP's interactive compact shows its failure in the TUI and resolves, so resolving is no receipt.
test("ipc.command compact is admitted only on OMP's proof, command-failed with OMP's reason, else unknown", async () => {
  const omp = start();
  const client = await connect(omp.host);
  const callbacks = { onComplete: expect.any(Function), onError: expect.any(Function) };

  // onComplete (after session_compact) → admitted.
  expect(await client.command("compact", { op: "compact" })).toEqual({ outcome: "admitted", code: undefined, detail: undefined });
  // onError carries OMP's reason, e.g. an empty session.
  omp.state.compact = "nothing";
  expect(await client.command("compact-empty", { op: "compact" })).toEqual({
    outcome: "rejected",
    code: "command-failed",
    detail: "Nothing to compact (session too small)",
  });
  // Instructions go as the string (an options object would drop them): no onError, so a failure is unknown.
  expect(await client.command("compact-focused-empty", { op: "compact", instructions: "keep the tests" })).toEqual({
    outcome: "unknown",
    code: "no-receipt",
    detail: undefined,
  });
  // Resolved with neither callback nor session_compact → unknown, never admitted.
  omp.state.compact = "silent";
  expect(await client.command("compact-silent", { op: "compact" })).toEqual({ outcome: "unknown", code: "no-receipt", detail: undefined });
  // A focused compact's proof is session_compact during the call.
  omp.state.compact = "committed";
  expect(await client.command("compact-focused", { op: "compact", instructions: "keep the tests" })).toMatchObject({ outcome: "admitted" });

  expect(omp.calls).toEqual([
    ["compact", callbacks],
    ["compact", callbacks],
    ["compact", "keep the tests"],
    ["compact", callbacks],
    ["compact", "keep the tests"],
  ]);
  expect(client.invalid).toEqual([]);
  client.end();
});

test("host commands, models and thinking levels ride the snapshot and a commands body when they change", async () => {
  const omp = start();
  const client = await connect(omp.host);
  const snapshot = await client.sync();
  // session.prompt's order, first name wins; skill commands are not run by session.prompt.
  expect(snapshot.commands).toEqual([
    { name: "hello", description: "Say hello", source: "extension" },
    { name: "review", description: "Review the diff", source: "custom" },
    { name: "docs", source: "mcp" },
    { name: "fix", description: "Fix from a file", source: "file" },
  ]);
  expect(snapshot.models).toEqual([
    { id: "anthropic/claude-opus", label: "Claude Opus", provider: "anthropic" },
    { id: "openai/gpt-5", label: "GPT-5", provider: "openai" },
  ]);
  // `off` plus the model's efforts; OMP's `max` has no contract level.
  expect(snapshot.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high"]);
  expect(omp.host.summary().thinkingLevels).toEqual(snapshot.thinkingLevels);

  const mark = client.frames.length;
  omp.state.levels = ["low", "high", "xhigh"];
  omp.emit({ type: "model_changed", model: gpt });
  await client.sync();
  const bodies = client.frames.slice(mark).flatMap((frame) => (frame.t === "ipc.raw.event" && frame.body.kind === "commands" ? [frame.body] : []));
  expect(bodies).toEqual([{ kind: "commands", commands: snapshot.commands, models: snapshot.models, thinkingLevels: ["off", "low", "high", "xhigh"] }]);
  // Unchanged lists send nothing.
  omp.emit({ type: "agent_end" });
  await client.sync();
  expect(client.frames.slice(mark).filter((frame) => frame.t === "ipc.raw.event" && frame.body.kind === "commands")).toHaveLength(1);
  expect(client.invalid).toEqual([]);
  client.end();
});

test("ipc.prompt admits host commands of every source and refuses builtins and skills", async () => {
  const omp = start();
  const client = await connect(omp.host);
  expect(await client.prompt("builtin", "/new")).toMatchObject({ outcome: "rejected", code: "slash-command-unsupported" });
  expect(await client.prompt("builtin-model", "/model gpt-5")).toMatchObject({ outcome: "rejected", code: "slash-command-unsupported" });
  expect(await client.prompt("skill", "/skill:lint")).toMatchObject({ outcome: "rejected", code: "slash-command-unsupported" });
  expect(omp.calls).toEqual([]);

  for (const text of ["/hello", "/review the diff", "/docs", "/fix it"]) {
    expect(await client.prompt(text, text)).toMatchObject({ outcome: "admitted" });
  }
  expect(omp.calls).toEqual([
    ["prompt", "/hello"],
    ["prompt", "/review the diff"],
    ["prompt", "/docs"],
    ["prompt", "/fix it"],
  ]);
  expect(client.invalid).toEqual([]);
  client.end();
});

test("a logical session switch and stop withdraw the phone's pending asks", () => {
  const omp = start();
  omp.own(true);
  // Same logical session (a rewrite): the asks stay.
  omp.host.onSessionChanged();
  expect(omp.withdrawn()).toBe(0);
  omp.state.sessionId = "sess-2";
  omp.host.onSessionChanged();
  expect(omp.withdrawn()).toBe(1);
  omp.host.stop();
  expect(omp.withdrawn()).toBe(2);
});
