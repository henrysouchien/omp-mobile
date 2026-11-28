import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { parseIpcMessage, type IpcExtensionMessage } from "@omp-mobile/contracts";
import { BridgeHost } from "../src/host";
import { LineDecoder } from "../src/ndjson";
import type { OmpAgentSession, OmpMessage } from "../src/omp-api";

const hosts: BridgeHost[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const user = (text: string): OmpMessage => ({ role: "user", content: [{ type: "text", text }] });
const custom = (customType: string, attribution = "user", display = false): OmpMessage =>
  ({ role: "custom", customType, attribution, display, content: "[msg old] hidden" });
const old = user("From sender\n[msg old]\nwithdrawn");
const keep = user("[msg other] keep");
const notice = custom("ultrathink-notice");
const vision = custom("image-attachment-description");
const advisor = custom("advisor", "agent", true);
const hidden = custom("unrelated-hidden");

function start(steering: OmpMessage[], followUp: OmpMessage[], missing?: string, throws?: string) {
  const home = mkdtempSync("/tmp/ompm-r-");
  homes.push(home);
  // Each fixture occurrence represents a separate enqueue, as AgentSession creates a new native message per prompt.
  const queue = {
    steering: steering.map((message) => ({ ...message })),
    followUp: followUp.map((message) => ({ ...message })),
  };
  let replacements = 0;
  let clears = 0;
  const agent = {
    peekSteeringQueue: () => queue.steering,
    peekFollowUpQueue: () => queue.followUp,
    replaceQueues: (steering: OmpMessage[], followUp: OmpMessage[]) => {
      if (throws) throw new Error(throws);
      replacements++;
      queue.steering = steering;
      queue.followUp = followUp;
    },
  };
  if (missing && missing !== "agent") delete (agent as Record<string, unknown>)[missing];
  const text = (message: OmpMessage): string => typeof message.content === "string" ? message.content :
    (message.content as { type: string; text?: string }[]).filter((part) => part.type === "text").map((part) => part.text).join("");
  const visible = (messages: OmpMessage[]) => messages.filter((message) =>
    message.role === "user" || (message.role === "custom" && message.attribution === "user" && message.display !== false)).map(text);
  const session: OmpAgentSession & {
    agent?: typeof agent;
    clearQueue(): { steering: string[]; followUp: string[] };
  } = {
    sessionManager: { getSessionId: () => "sess-1", getCwd: () => home },
    messages: [],
    isStreaming: true,
    subscribe: () => () => {},
    prompt: async () => true,
    abort: async () => {},
    getQueuedMessages: () => ({ steering: visible(queue.steering), followUp: visible(queue.followUp) }),
    clearQueue: () => { clears++; return { steering: [], followUp: [] }; },
    ...(missing === "agent" ? {} : { agent }),
  };
  const host = new BridgeHost({
    session,
    registry: { get: () => undefined, list: () => [], onChange: () => () => {} },
    agentId: "main", home, ompVersion: "test", fallbackCwd: home,
    logger: { warn: () => {} }, tmux: null,
    selfCheck: { ompVersion: "test", ask: [], command: [], askRegistered: false, askOwned: false },
  });
  host.start();
  hosts.push(host);
  return { host, queue, replacements: () => replacements, clears: () => clears };
}

async function retire(host: BridgeHost, logicalSessionId = "sess-1", messageId = "old") {
  const frames: IpcExtensionMessage[] = [];
  const lines = new LineDecoder();
  const { promise: response, resolve: done, reject: fail } = Promise.withResolvers<IpcExtensionMessage>();
  const socket = await Bun.connect({
    unix: host.socketPath,
    socket: { data: (_socket, data) => {
      for (const line of lines.push(data)) {
        const parsed = parseIpcMessage(line, "extension");
        if (!parsed.ok) { fail(new Error(parsed.error)); continue; }
        frames.push(parsed.message);
        if (parsed.message.t !== "ipc.host" && parsed.message.t !== "ipc.raw.event") done(parsed.message);
      }
    } },
  });
  try {
    // A snapshot is a processing barrier: an unsupported retire cannot leave this test waiting for a reply.
    socket.write(`${JSON.stringify({ t: "ipc.subscribe" })}\n${JSON.stringify({ t: "ipc.retire", clientOperationId: "retire-1", logicalSessionId, messageId })}\n${JSON.stringify({ t: "ipc.raw.snapshot" })}\n`);
    return { reply: await response, frames };
  } finally {
    socket.end();
  }
}

const cases = [
  { name: "both lanes and contiguous companions", steering: [notice, vision, old, advisor, keep], followUp: [keep, custom("workflow-notice"), old], nextSteering: [advisor, keep], nextFollowUp: [keep], retired: 2 },
  { name: "multiple matches in one lane", steering: [old, notice, old, keep, old], followUp: [], nextSteering: [keep], nextFollowUp: [], retired: 3 },
  { name: "companions of other prompts stay", steering: [notice, keep, vision, old], followUp: [notice, keep], nextSteering: [notice, keep], nextFollowUp: [notice, keep], retired: 1 },
  { name: "unrelated hidden and agent messages stay", steering: [hidden, old, advisor], followUp: [custom("ultrathink-notice", "agent"), old], nextSteering: [hidden, advisor], nextFollowUp: [custom("ultrathink-notice", "agent")], retired: 2 },
  { name: "no match is only a delivery hint", steering: [notice, keep], followUp: [advisor], nextSteering: [notice, keep], nextFollowUp: [advisor], retired: 0 },
  { name: "empty queues", steering: [], followUp: [], nextSteering: [], nextFollowUp: [], retired: 0 },
  { name: "string and later text blocks", steering: [{ role: "user", content: "[msg old] string" }], followUp: [{ role: "user", content: [{ type: "image", data: "ignored" }, { type: "text", text: "[msg old] later" }] }], nextSteering: [], nextFollowUp: [], retired: 2 },
  { name: "visible custom user prompt", steering: [{ role: "custom", attribution: "user", display: true, content: "[msg old] custom" }], followUp: [], nextSteering: [], nextFollowUp: [], retired: 1 },
  { name: "identifier matches exactly including closing bracket", steering: [user("[msg older] keep"), keep], followUp: [], nextSteering: [user("[msg older] keep"), keep], nextFollowUp: [], retired: 0 },
];
for (const row of cases) {
  test(`retire: ${row.name}`, async () => {
    const omp = start(row.steering, row.followUp);
    const { reply, frames } = await retire(omp.host);
    expect(reply).toEqual({ t: "ipc.retire.ok", clientOperationId: "retire-1", retired: row.retired,
      remaining: row.nextSteering.length + row.nextFollowUp.length, delivered_hint: row.retired === 0 });
    expect(omp.queue).toEqual({ steering: row.nextSteering, followUp: row.nextFollowUp });
    expect(omp.clears()).toBe(0);
    if (row.retired > 0) {
      const updates = frames.filter((frame) => frame.t === "ipc.raw.event" && frame.body.kind === "queue");
      expect(updates.length).toBeGreaterThan(0);
      // Retire leaves agent-authored cards alone; the raw queue now exposes those cards too.
      expect(omp.host.summary().queued.map((item) => item.text).filter((text) => text.includes("[msg old]")))
        .toEqual([...row.nextSteering, ...row.nextFollowUp].includes(advisor) ? ["[msg old] hidden"] : []);
    }
  });
}

for (const method of ["agent", "peekSteeringQueue", "peekFollowUpQueue", "replaceQueues"]) {
  test(`retire: missing ${method} errors explicitly without clearing queues`, async () => {
    const omp = start([notice, old, keep], [old], method);
    const { reply } = await retire(omp.host);
    expect(reply).toMatchObject({ t: "ipc.result", outcome: "rejected", code: "retire-unsupported",
      detail: expect.stringContaining(method === "agent" ? "session.agent" : `session.agent.${method}`) });
    expect(omp.queue).toEqual({ steering: [notice, old, keep], followUp: [old] });
    expect(omp.replacements()).toBe(0);
    expect(omp.clears()).toBe(0);
  });
}

test("retire: stale session leaves queues alone", async () => {
  const omp = start([old], []);
  expect((await retire(omp.host, "stale")).reply).toMatchObject({ t: "ipc.result", outcome: "rejected", code: "stale-session" });
  expect(omp.queue.steering).toEqual([old]);
  expect(omp.replacements()).toBe(0);
});

test("retire: harness failure is returned explicitly", async () => {
  const omp = start([old], [], undefined, "replaceQueues failed");
  expect((await retire(omp.host)).reply).toMatchObject({ t: "ipc.result", outcome: "rejected", code: "retire-failed", detail: "replaceQueues failed" });
  expect(omp.clears()).toBe(0);
});
