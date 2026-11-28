import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { parseIpcMessage, type IpcCompanionMessage, type IpcExtensionMessage } from "@omp-mobile/contracts";
import { BridgeHost } from "../src/host";
import { LineDecoder } from "../src/ndjson";
import type { OmpAgentSession, OmpMessage, OmpSessionEvent } from "../src/omp-api";

const hosts: BridgeHost[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const user = (text: string): OmpMessage => ({ role: "user", content: [{ type: "text", text }] });
const custom = (customType: string, attribution = "user", display = false): OmpMessage =>
  ({ role: "custom", customType, attribution, display, content: "custom content" });
const old = user("From sender\n[msg old]\nold body");
const keep = user("[msg other] keep");
const notice = custom("ultrathink-notice");
const vision = custom("image-attachment-description");
const unrelated = custom("unrelated-hidden");
const advisor = custom("advisor", "agent", true);
const replacement = "[msg new]\nfull replacement";
type PromptOptions = Parameters<OmpAgentSession["prompt"]>[1];
interface State { steering: OmpMessage[]; followUp: OmpMessage[] }
interface Options {
  missing?: string;
  failure?: "before" | "partial";
  streaming?: boolean;
  prompt?: (text: string, options: PromptOptions, queue: State) => Promise<boolean>;
  setMode?: (mode: "all" | "one-at-a-time") => void;
  getMode?: () => "all" | "one-at-a-time";
}

function start(steering: OmpMessage[], followUp: OmpMessage[], options: Options = {}) {
  const home = mkdtempSync("/tmp/ompm-q-");
  homes.push(home);
  const queue: State = { steering, followUp };
  const calls = { replacements: 0, abort: 0, clear: 0, settings: 0, prompts: [] as { text: string; options: PromptOptions }[], modes: [] as string[] };
  let fail = options.failure;
  let mode: "all" | "one-at-a-time" = "one-at-a-time";
  const agent = {
    peekSteeringQueue: () => queue.steering,
    peekFollowUpQueue: () => queue.followUp,
    replaceQueue: (kind: "steering" | "followUp", messages: OmpMessage[]) => {
      calls.replacements++;
      queue[kind] = messages;
    },
    replaceQueues: (nextSteering: OmpMessage[], nextFollowUp: OmpMessage[]) => {
      calls.replacements++;
      if (fail) {
        if (fail === "partial") queue.steering = nextSteering;
        fail = undefined;
        throw new Error("replaceQueues failed");
      }
      queue.steering = nextSteering;
      queue.followUp = nextFollowUp;
    },
    setFollowUpMode: options.setMode ?? ((next: "all" | "one-at-a-time") => { calls.modes.push(next); mode = next; }),
    getFollowUpMode: options.getMode ?? (() => mode),
  };
  if (options.missing && options.missing !== "agent") delete (agent as Record<string, unknown>)[options.missing];
  const listeners = new Set<(event: OmpSessionEvent) => void>();
  const emit = (event: OmpSessionEvent) => { for (const listener of listeners) listener(event); };
  const visible = (items: OmpMessage[]) => items.filter((item) => item.role === "user" ||
    (item.role === "custom" && item.attribution === "user" && item.display !== false)).map((item) =>
    typeof item.content === "string" ? item.content : (item.content as { type: string; text?: string }[] ?? [])
      .filter((part) => part.type === "text").map((part) => part.text).join("\n\n"));
  const session: OmpAgentSession = {
    sessionManager: { getSessionId: () => "sess-1", getCwd: () => home },
    messages: [], isStreaming: options.streaming ?? true,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    prompt: (text, promptOptions) => {
      calls.prompts.push({ text, options: promptOptions });
      if (options.prompt) return options.prompt(text, promptOptions, queue);
      queue.followUp.push(user(text));
      return Promise.resolve(true);
    },
    abort: async () => { calls.abort++; throw new Error("abort must not be called"); },
    getQueuedMessages: () => ({ steering: visible(queue.steering), followUp: visible(queue.followUp) }),
    ...(options.missing === "agent" ? {} : { agent }),
  };
  Object.assign(session, {
    clearQueue: () => { calls.clear++; throw new Error("clearQueue must not be called"); },
    setFollowUpMode: () => { calls.settings++; throw new Error("persisted setter must not be called"); },
    settings: { set: () => { calls.settings++; throw new Error("settings must not be written"); } },
  });
  const host = new BridgeHost({
    session, registry: { get: () => undefined, list: () => [], onChange: () => () => {} },
    agentId: "main", home, ompVersion: "test", fallbackCwd: home,
    logger: { warn: () => {} }, tmux: null,
    // followUpMode must not depend on unrelated persisted-command APIs being present.
    selfCheck: { ompVersion: "test", ask: [], command: ["api.setModel"], askRegistered: false, askOwned: false },
  });
  host.start(); hosts.push(host);
  return { host, queue, calls, emit, session };
}

async function request(host: BridgeHost, message: IpcCompanionMessage): Promise<IpcExtensionMessage> {
  const lines = new LineDecoder();
  const response = Promise.withResolvers<IpcExtensionMessage>();
  const socket = await Bun.connect({
    unix: host.socketPath,
    socket: { data: (_socket, data) => {
      for (const line of lines.push(data)) {
        const parsed = parseIpcMessage(line, "extension");
        if (!parsed.ok) { response.reject(new Error(parsed.error)); continue; }
        if ("clientOperationId" in parsed.message || parsed.message.t === "ipc.raw.snapshot.ok") response.resolve(parsed.message);
      }
    } },
  });
  try {
    socket.write(`${JSON.stringify(message)}\n`);
    return await response.promise;
  } finally { socket.end(); }
}
const replaceRequest = (logicalSessionId = "sess-1", messageId = "old"): IpcCompanionMessage =>
  ({ t: "ipc.replace", clientOperationId: "replace-1", logicalSessionId, messageId, text: replacement });
const drainRequest = (logicalSessionId = "sess-1"): IpcCompanionMessage =>
  ({ t: "ipc.drain", clientOperationId: "drain-1", logicalSessionId });

const clearRequest = (ids: string[], logicalSessionId = "sess-1"): IpcCompanionMessage =>
  ({ t: "ipc.queue.clear", clientOperationId: "clear-1", logicalSessionId, ids });

async function snapshot(host: BridgeHost) {
  const reply = await request(host, { t: "ipc.raw.snapshot" });
  if (reply.t !== "ipc.raw.snapshot.ok") throw new Error(`Unexpected snapshot response: ${reply.t}`);
  return reply;
}

test("clear: agent follow-ups use stable object ids, preserve later identical input and steering, and never abort", async () => {
  const handoff = { ...user("same text"), attribution: "agent", timestamp: 1_700_000_000_000 };
  const card = { ...advisor, timestamp: 1_700_000_000_001 };
  const steer = user("same text");
  const omp = start([steer], [handoff, card]);
  const before = await snapshot(omp.host);
  expect(before.queueClearSupported).toBe(true);
  expect(omp.host.summary().queueClearSupported).toBe(true);
  expect(before.queued.map((item) => item.kind)).toEqual(["steer", "followUp", "followUp"]);
  expect(before.queued[1]!.queuedAt).toBe(new Date(handoff.timestamp).toISOString());
  expect(new Set(before.queued.map((item) => item.id)).size).toBe(3);
  expect((await snapshot(omp.host)).queued).toEqual(before.queued);
  const later = { ...handoff };
  omp.queue.followUp.unshift(later);
  const shifted = await snapshot(omp.host);
  expect(shifted.queued[2]!.id).toBe(before.queued[1]!.id);
  expect(shifted.queued[1]!.id).not.toBe(before.queued[1]!.id);
  const result = await request(omp.host, clearRequest(before.queued.map((item) => item.id)));
  expect(result).toEqual({
    t: "ipc.queue.clear.ok", clientOperationId: "clear-1",
    removed: before.queued.slice(1), remaining: [before.queued[0]!, shifted.queued[1]!], runState: "running",
  });
  expect(omp.queue.steering).toEqual([steer]);
  expect(omp.queue.followUp).toEqual([later]);
  expect(omp.calls.replacements).toBe(1);
  expect(omp.calls.abort + omp.calls.clear + omp.calls.settings).toBe(0);
  expect(omp.calls.prompts).toEqual([]);
  expect(omp.host.summary().runState).toBe("running");
});

test("clear: captured hidden companions leave with their prompt, later groups and unrelated hidden context survive", async () => {
  const imageContext = custom("image-attachment");
  const taggedAgent = custom("session-agent-notice", "agent");
  const hiddenOnly = custom("workflow-notice");
  const omp = start([vision, keep], [notice, imageContext, taggedAgent, old, unrelated, hiddenOnly]);
  const before = await snapshot(omp.host);
  expect(before.queued.map((item) => item.text)).toEqual(["[msg other] keep", "From sender\n[msg old]\nold body"]);
  const lateHidden = custom("ultrathink-notice");
  const latePrompt = { ...old };
  const insertedHidden = custom("image-attachment-description");
  omp.queue.followUp.splice(3, 0, insertedHidden);
  omp.queue.followUp.push(lateHidden, latePrompt);
  // Refresh after arrivals must not expand an already-issued ID's captured companion group.
  await snapshot(omp.host);
  expect(await request(omp.host, clearRequest(before.queued.map((item) => item.id)))).toMatchObject({
    t: "ipc.queue.clear.ok", removed: before.queued.slice(1), runState: "running",
  });
  expect(omp.queue.steering).toEqual([vision, keep]);
  expect(omp.queue.followUp).toEqual([insertedHidden, unrelated, hiddenOnly, lateHidden, latePrompt]);
  expect(omp.calls.replacements).toBe(1);
});

test("clear: captured hidden companions remain when their visible prompt is no longer pending", async () => {
  const omp = start([], [notice, old]);
  const before = await snapshot(omp.host);
  omp.queue.followUp = [notice];
  expect(await request(omp.host, clearRequest(before.queued.map((item) => item.id)))).toMatchObject({
    t: "ipc.queue.clear.ok", removed: [], remaining: [],
  });
  expect(omp.queue.followUp).toEqual([notice]);
  expect(omp.calls.replacements).toBe(0);
});

test("clear: consumed snapshot ids never retarget an unseen identical arrival", async () => {
  const first = user("same");
  const omp = start([], [first]);
  const before = await snapshot(omp.host);
  const later = user("same");
  omp.queue.followUp = [later];
  const result = await request(omp.host, clearRequest([before.queued[0]!.id, "absent"]));
  expect(result).toMatchObject({ t: "ipc.queue.clear.ok", removed: [], runState: "running" });
  expect(omp.queue.followUp).toEqual([later]);
  expect(omp.calls.replacements).toBe(0);
  const after = await snapshot(omp.host);
  expect(after.queued[0]!.id).not.toBe(before.queued[0]!.id);
  expect(await request(omp.host, clearRequest([]))).toMatchObject({ removed: [], remaining: after.queued });
  expect(omp.calls.replacements).toBe(0);
});

for (const missing of ["agent", "replaceQueue", "peekFollowUpQueue"]) {
  test(`clear: missing ${missing} refuses without mutation`, async () => {
    const omp = start([keep], [old], { missing });
    expect(omp.host.summary().queueClearSupported).toBe(false);
    expect((await snapshot(omp.host)).queueClearSupported).toBe(false);
    expect(await request(omp.host, clearRequest(["absent"]))).toMatchObject({
      t: "ipc.result", outcome: "rejected", code: "clear-unsupported",
    });
    expect(omp.queue).toEqual({ steering: [keep], followUp: [old] });
    expect(omp.calls.replacements + omp.calls.abort + omp.calls.clear).toBe(0);
  });
}

test("clear: needs only the follow-up peek and single-lane replacement APIs", async () => {
  const omp = start([keep], [old], { missing: "peekSteeringQueue" });
  const before = await snapshot(omp.host);
  expect(before.queueClearSupported).toBe(true);
  expect(await request(omp.host, clearRequest(before.queued.map((item) => item.id)))).toMatchObject({
    t: "ipc.queue.clear.ok", removed: before.queued, remaining: [],
  });
  expect(omp.queue).toEqual({ steering: [keep], followUp: [] });
});

test("clear: stale logical session rejects before mutation", async () => {
  const omp = start([], [old]);
  const before = await snapshot(omp.host);
  expect(await request(omp.host, clearRequest(before.queued.map((item) => item.id), "stale"))).toMatchObject({
    t: "ipc.result", outcome: "rejected", code: "stale-session",
  });
  expect(omp.queue.followUp).toEqual([old]);
  expect(omp.calls.replacements).toBe(0);
});

test("turnStartedAt survives activity changes and nonterminal agent_end only", async () => {
  const omp = start([], [], { streaming: false });
  expect(omp.host.summary().turnStartedAt).toBeUndefined();
  omp.emit({ type: "agent_start" });
  const startedAt = omp.host.summary().turnStartedAt;
  expect(startedAt).toEqual(expect.any(String));
  omp.emit({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { intent: "Working on task" } });
  expect(omp.host.summary().turnStartedAt).toBe(startedAt);
  omp.emit({ type: "agent_end", isTerminal: false });
  expect(omp.host.summary().activity).toBeUndefined();
  expect((await snapshot(omp.host)).turnStartedAt).toBe(startedAt);
  omp.emit({ type: "agent_start" });
  expect(omp.host.summary().turnStartedAt).toBe(startedAt);
  omp.emit({ type: "agent_end", isTerminal: true });
  expect(omp.host.summary().turnStartedAt).toBeUndefined();
});

const rich: OmpMessage = { role: "user", attribution: "sender", timestamp: 123, content: [
  { type: "text", text: "prefix", extra: "retained" }, { type: "image", data: "image-bytes" }, { type: "text", text: "[msg old] later block" },
] };
const replaceCases = [
  { name: "both lanes, order and contiguous companions", steering: [keep, notice, vision, old, advisor], followUp: [notice, old, keep],
    nextSteering: [keep, user(replacement), advisor], nextFollowUp: [user(replacement), keep], replaced: 2 },
  { name: "same queue slot without reordering", steering: [keep, old, keep, old, advisor], followUp: [],
    nextSteering: [keep, user(replacement), keep, user(replacement), advisor], nextFollowUp: [], replaced: 2 },
  { name: "retains non-text parts and metadata, replaces all old text once", steering: [rich], followUp: [],
    nextSteering: [{ ...rich, content: [{ type: "text", text: replacement, extra: "retained" }, { type: "image", data: "image-bytes" }] }], nextFollowUp: [], replaced: 1 },
  { name: "string and visible custom user prompts", steering: [{ role: "user", content: "[msg old] string", timestamp: 1 }],
    followUp: [{ role: "custom", attribution: "user", display: true, content: "[msg old] custom", customType: "input" }],
    nextSteering: [{ role: "user", content: replacement, timestamp: 1 }],
    nextFollowUp: [{ role: "custom", attribution: "user", display: true, content: replacement, customType: "input" }], replaced: 2 },
  { name: "unrelated hidden and agent entries survive", steering: [unrelated, old, advisor], followUp: [custom("workflow-notice", "agent"), old],
    nextSteering: [unrelated, user(replacement), advisor], nextFollowUp: [custom("workflow-notice", "agent"), user(replacement)], replaced: 2 },
  { name: "exact token, not a prefix or incomplete header", steering: [user("[msg older] keep"), user("[msg old"), keep], followUp: [advisor],
    nextSteering: [user("[msg older] keep"), user("[msg old"), keep], nextFollowUp: [advisor], replaced: 0 },
  { name: "empty queues only hint at delivery", steering: [], followUp: [], nextSteering: [], nextFollowUp: [], replaced: 0 },
];
for (const row of replaceCases) {
  test(`replace: ${row.name}`, async () => {
    const omp = start(row.steering, row.followUp);
    expect(await request(omp.host, replaceRequest())).toEqual({ t: "ipc.replace.ok", clientOperationId: "replace-1",
      replaced: row.replaced, remaining: row.nextSteering.length + row.nextFollowUp.length, delivered_hint: row.replaced === 0 });
    expect(omp.queue).toEqual({ steering: row.nextSteering, followUp: row.nextFollowUp });
    expect(omp.calls.prompts).toEqual([]);
    expect(omp.calls.abort + omp.calls.clear).toBe(0);
  });
}

for (const op of ["replace", "drain"] as const) {
  for (const missing of ["agent", "peekSteeringQueue", "peekFollowUpQueue", "replaceQueues"]) {
    test(`${op}: missing ${missing} leaves both queues unchanged`, async () => {
      const omp = start([notice, old, keep], [old], { missing });
      expect(await request(omp.host, op === "replace" ? replaceRequest() : drainRequest())).toMatchObject({
        t: "ipc.result", outcome: "rejected", code: `${op}-unsupported`, detail: expect.stringContaining("session.agent"),
      });
      expect(omp.queue).toEqual({ steering: [notice, old, keep], followUp: [old] });
      expect(omp.calls.replacements).toBe(0);
      expect(omp.calls.prompts).toEqual([]);
    });
  }
  for (const failure of ["before", "partial"] as const) {
    test(`${op}: ${failure} replacement failure restores queues`, async () => {
      const omp = start([notice, old, keep], [old], { failure });
      expect(await request(omp.host, op === "replace" ? replaceRequest() : drainRequest())).toMatchObject({
        t: "ipc.result", outcome: "rejected", code: `${op}-failed`, detail: "replaceQueues failed",
      });
      expect(omp.queue).toEqual({ steering: [notice, old, keep], followUp: [old] });
      expect(omp.calls.prompts).toEqual([]);
    });
  }
  test(`${op}: stale session does not mutate`, async () => {
    const omp = start([old], [keep]);
    expect(await request(omp.host, op === "replace" ? replaceRequest("stale") : drainRequest("stale")))
      .toMatchObject({ outcome: "rejected", code: "stale-session" });
    expect(omp.queue).toEqual({ steering: [old], followUp: [keep] });
    expect(omp.calls.replacements).toBe(0);
  });
}

const image = { role: "user", content: [{ type: "text", text: "image caption" }, { type: "image", data: "keep" }] };
const drainCases = [
  { name: "steering then followUp with exact text-block joining", steering: [notice, old, keep], followUp: [vision, { role: "user", content: [
    { type: "text", text: "block one" }, { type: "text", text: "block two\r\n" },
  ] }], text: "From sender\n[msg old]\nold body\n\n[msg other] keep\n\nblock one\n\nblock two\r\n", nextSteering: [], nextFollowUp: [] },
  { name: "only recognized contiguous companions are removed", steering: [notice, unrelated, old, advisor], followUp: [custom("workflow-notice", "agent"), keep],
    text: "From sender\n[msg old]\nold body\n\n[msg other] keep", nextSteering: [notice, unrelated, advisor], nextFollowUp: [custom("workflow-notice", "agent")] },
  { name: "non-text and image-bearing prompts and their notices stay queued", steering: [vision, image, notice, old], followUp: [{ role: "user", content: [{ type: "image", data: "only" }] }],
    text: "From sender\n[msg old]\nold body", nextSteering: [vision, image], nextFollowUp: [{ role: "user", content: [{ type: "image", data: "only" }] }] },
  { name: "visible custom user input is drained, custom agent entries are not", steering: [{ role: "custom", attribution: "user", display: true, content: "custom\r\ntext" }, advisor], followUp: [],
    text: "custom\r\ntext", nextSteering: [advisor], nextFollowUp: [] },
];
for (const row of drainCases) {
  test(`drain: ${row.name}`, async () => {
    const omp = start(row.steering, row.followUp);
    expect(await request(omp.host, drainRequest())).toEqual({ t: "ipc.result", clientOperationId: "drain-1", outcome: "admitted" });
    expect(omp.calls.prompts).toEqual([{ text: row.text, options: { streamingBehavior: "followUp", expandPromptTemplates: false } }]);
    expect(omp.queue).toEqual({ steering: row.nextSteering, followUp: [...row.nextFollowUp, user(row.text)] });
    expect(omp.calls.abort + omp.calls.clear).toBe(0);
  });
}

for (const row of [
  { name: "empty", steering: [], followUp: [], code: "drain-empty" },
  { name: "non-text only", steering: [vision, image], followUp: [advisor], code: "drain-empty" },
  { name: "too large after joining", steering: [user("a".repeat(50_000))], followUp: [user("b".repeat(50_000))], code: "drain-too-large" },
  { name: "UTF-16 size, not code points", steering: [user("😀".repeat(50_001))], followUp: [], code: "drain-too-large" },
]) {
  test(`drain: ${row.name} rejects before mutation`, async () => {
    const omp = start(row.steering, row.followUp);
    expect(await request(omp.host, drainRequest())).toMatchObject({ outcome: "rejected", code: row.code });
    expect(omp.queue.steering).toBe(row.steering);
    expect(omp.queue.followUp).toBe(row.followUp);
    expect(omp.calls.replacements).toBe(0);
    expect(omp.calls.prompts).toEqual([]);
  });
}

test("drain: exactly 100000 UTF-16 units is admitted", async () => {
  const text = "a".repeat(100_000);
  const omp = start([user(text)], []);
  expect(await request(omp.host, drainRequest())).toMatchObject({ outcome: "admitted" });
  expect(omp.calls.prompts).toEqual([{ text, options: { streamingBehavior: "followUp", expandPromptTemplates: false } }]);
});

for (const failure of ["reject", "throw", "decline"] as const) {
  test(`drain: ${failure} before enqueue restores original indices and newer input`, async () => {
    const invoked = Promise.withResolvers<void>();
    const admission = Promise.withResolvers<boolean>();
    const omp = start([advisor, notice, old, unrelated], [vision, keep], { prompt: () => {
      invoked.resolve();
      if (failure === "throw") throw new Error("synchronous failure");
      return admission.promise;
    } });
    const response = request(omp.host, drainRequest());
    await invoked.promise;
    const newer = user("new while pending");
    // A synchronous throw has already restored before this microtask; async failures restore into these newer queues.
    omp.queue.steering.push(newer);
    omp.queue.followUp.push(newer);
    if (failure === "reject") admission.reject(new Error("prompt refused"));
    else admission.resolve(false);
    expect(await response).toMatchObject({ outcome: "rejected", code: failure === "decline" ? "not-admitted" : "prompt-failed", detail: expect.any(String) });
    expect(omp.queue).toEqual({ steering: [advisor, notice, old, unrelated, newer], followUp: [vision, keep, newer] });
    expect(omp.calls.prompts).toHaveLength(1);
    expect(omp.calls.abort + omp.calls.clear).toBe(0);
  });
}

test("drain: rejection after enqueue does not duplicate the removed prompts", async () => {
  const omp = start([old], [keep], { prompt: async (text, _options, queue) => {
    queue.followUp.push(user(text));
    throw new Error("failed after enqueue");
  } });
  expect(await request(omp.host, drainRequest())).toMatchObject({ outcome: "rejected", code: "prompt-failed" });
  expect(omp.queue).toEqual({ steering: [], followUp: [user("From sender\n[msg old]\nold body\n\n[msg other] keep")] });
});

test("drain: pending admission uses the ordinary unknown receipt, without a success detail", async () => {
  const pending = Promise.withResolvers<boolean>();
  const omp = start([old], [], { prompt: () => pending.promise });
  expect(await request(omp.host, drainRequest())).toEqual({ t: "ipc.result", clientOperationId: "drain-1", outcome: "unknown", code: "sent" });
  pending.resolve(true);
});

test("drain: an idle run start is an admission receipt and later failure does not requeue consumed work", async () => {
  let emit: (event: OmpSessionEvent) => void;
  const omp = start([old], [], { streaming: false, prompt: async () => {
    emit({ type: "agent_start" });
    throw new Error("run failed after starting");
  } });
  emit = omp.emit;
  expect(await request(omp.host, drainRequest())).toEqual({ t: "ipc.result", clientOperationId: "drain-1", outcome: "admitted" });
  expect(omp.queue).toEqual({ steering: [], followUp: [] });
});

test("drain: later identical user input is not mistaken for this prompt's enqueue receipt", async () => {
  const invoked = Promise.withResolvers<void>();
  const admission = Promise.withResolvers<boolean>();
  const omp = start([old], [], { prompt: () => { invoked.resolve(); return admission.promise; } });
  const response = request(omp.host, drainRequest());
  await invoked.promise;
  const newer = user("From sender\n[msg old]\nold body");
  omp.queue.followUp.push(newer);
  admission.reject(new Error("failed before enqueue"));
  expect(await response).toMatchObject({ outcome: "rejected", code: "prompt-failed" });
  expect(omp.queue.steering).toEqual([old]);
  expect(omp.queue.followUp).toEqual([newer]);
  expect(omp.queue.followUp[0]).toBe(newer);
});

for (const mode of ["all", "one-at-a-time"] as const) {
  test(`followUpMode: ${mode} changes only the in-memory agent`, async () => {
    const omp = start([], []);
    expect(await request(omp.host, { t: "ipc.command", clientOperationId: "mode-1", logicalSessionId: "sess-1", command: { op: "followUpMode", mode } }))
      .toEqual({ t: "ipc.result", clientOperationId: "mode-1", outcome: "admitted" });
    expect(omp.calls.modes).toEqual([mode]);
    expect(omp.calls.settings).toBe(0);
  });
}
for (const missing of ["agent", "setFollowUpMode"]) {
  test(`followUpMode: missing ${missing} is explicitly unsupported`, async () => {
    const omp = start([], [], { missing });
    expect(await request(omp.host, { t: "ipc.command", clientOperationId: "mode-1", logicalSessionId: "sess-1", command: { op: "followUpMode", mode: "all" } }))
      .toMatchObject({ outcome: "rejected", code: "command-unsupported", detail: expect.stringContaining("session.agent.setFollowUpMode") });
    expect(omp.calls.settings).toBe(0);
  });
}
for (const row of [
  { name: "setter throws", setMode: () => { throw new Error("setter failed"); } },
  { name: "readback mismatches", getMode: () => "one-at-a-time" as const },
  { name: "readback throws", getMode: () => { throw new Error("getter failed"); } },
]) {
  test(`followUpMode: ${row.name} is not success`, async () => {
    const omp = start([], [], row);
    expect(await request(omp.host, { t: "ipc.command", clientOperationId: "mode-1", logicalSessionId: "sess-1", command: { op: "followUpMode", mode: "all" } }))
      .toMatchObject({ outcome: "rejected", code: "command-failed", detail: expect.any(String) });
    expect(omp.calls.settings).toBe(0);
  });
}

test("followUpMode: readback is optional, setter is required", async () => {
  const omp = start([], [], { missing: "getFollowUpMode" });
  expect(await request(omp.host, { t: "ipc.command", clientOperationId: "mode-1", logicalSessionId: "sess-1", command: { op: "followUpMode", mode: "all" } }))
    .toMatchObject({ outcome: "admitted" });
  expect(omp.calls.modes).toEqual(["all"]);
});
