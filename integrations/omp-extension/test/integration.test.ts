/**
 * Launches the installed `omp` through scripts/dev-omp.sh (private `tmux -L ompm-dev`, disposable config,
 * synthetic local provider) and drives the raw bridge over its Unix socket. Every frame is validated against the
 * contract (`parseIpcMessage(line, "extension")`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HostRegistration, parseIpcMessage, type IpcExtensionMessage, type RawEventBody, type RawMessage } from "@omp-mobile/contracts";
import { LineDecoder } from "../src/ndjson";
import { laneSupport, type SelfCheck } from "../src/omp-api";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const script = join(repoRoot, "scripts", "dev-omp.sh");
const bundle = join(import.meta.dir, "..", "dist", "omp-mobile-bridge.js");
const ompBin = process.env.OMP_BIN || Bun.which("omp");
const tmuxBin = Bun.which("tmux");
const missing = !ompBin ? "omp binary not found (set OMP_BIN)" : !tmuxBin ? "tmux not found" : undefined;
if (missing) console.warn(`[omp-extension integration] SKIPPED: ${missing}`);

class IpcClient {
  readonly frames: IpcExtensionMessage[] = [];
  readonly invalid: string[] = [];
  readonly #lines = new LineDecoder();
  #waiters: Array<() => void> = [];
  #socket: Socket<undefined> | undefined;
  /** Bytes the socket did not take yet; written on `drain` (a large frame exceeds one socket buffer). */
  #outbound: Uint8Array | null = null;

  async connect(path: string): Promise<void> {
    this.#socket = await Bun.connect({
      unix: path,
      socket: {
        data: (_socket, chunk) => {
          for (const line of this.#lines.push(chunk)) {
            const parsed = parseIpcMessage(line, "extension");
            if (parsed.ok) this.frames.push(parsed.message);
            else this.invalid.push(`${parsed.error} :: ${line}`);
          }
          for (const wake of this.#waiters.splice(0)) wake();
        },
        drain: (socket) => {
          const pending = this.#outbound;
          if (!pending) return;
          const written = socket.write(pending);
          this.#outbound = written < pending.length ? pending.subarray(Math.max(written, 0)) : null;
        },
      },
    });
  }

  send(frame: unknown): void {
    const bytes = Buffer.from(`${typeof frame === "string" ? frame : JSON.stringify(frame)}\n`);
    if (this.#outbound) {
      this.#outbound = Buffer.concat([this.#outbound, bytes]);
      return;
    }
    const written = this.#socket?.write(bytes) ?? bytes.length;
    if (written < bytes.length) this.#outbound = bytes.subarray(Math.max(written, 0));
  }

  /** Resolves with the first frame (at index ≥ `from`) matching `predicate`. */
  async waitFor<T extends IpcExtensionMessage>(
    predicate: (frame: IpcExtensionMessage) => frame is T,
    timeoutMs = 15_000,
    from = 0,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.frames.slice(from).find(predicate);
      if (found) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out; frames so far:\n${this.frames.map((f) => JSON.stringify(f).slice(0, 400)).join("\n")}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.#socket?.end();
  }
}

const tmuxHas = (name: string) =>
  Bun.spawnSync([tmuxBin ?? "tmux", "-L", "ompm-dev", "has-session", "-t", `=${name}`], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

/** Polls external state (files, tmux, another process) that offers no event to await. */
async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(100);
  }
  return check();
}

type Frame<T extends IpcExtensionMessage["t"]> = Extract<IpcExtensionMessage, { t: T }>;
type Body<K extends RawEventBody["kind"]> = Extract<RawEventBody, { kind: K }>;

const resultFor =
  (clientOperationId: string) =>
  (f: IpcExtensionMessage): f is Frame<"ipc.result"> =>
    f.t === "ipc.result" && f.clientOperationId === clientOperationId;
const isFrame =
  <T extends IpcExtensionMessage["t"]>(t: T) =>
  (f: IpcExtensionMessage): f is Frame<T> =>
    f.t === t;
const isSessionEvent =
  (type: string) =>
  (f: IpcExtensionMessage): f is Frame<"ipc.raw.event"> =>
    f.t === "ipc.raw.event" && f.body.kind === "session" && f.body.event.type === type;
const bodiesOf = <K extends RawEventBody["kind"]>(frames: IpcExtensionMessage[], kind: K): Body<K>[] =>
  frames.flatMap((f) => (f.t === "ipc.raw.event" && f.body.kind === kind ? [f.body as Body<K>] : []));
const sessionEvents = (frames: IpcExtensionMessage[], type?: string) =>
  bodiesOf(frames, "session").filter((body) => type === undefined || body.event.type === type);

/** The message a raw `message_*` event carries (a loose OMP object: validated here). */
function messageOf(body: Body<"session">): RawMessage {
  const message = body.event.message;
  if (typeof message !== "object" || message === null || !("role" in message) || typeof message.role !== "string") {
    throw new Error(`no message in ${JSON.stringify(body)}`);
  }
  return { ...message, role: message.role };
}

/** Plain text of an OMP message: string content, or its text blocks joined. */
function textOf(message: RawMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (typeof block === "object" && block !== null && "text" in block && typeof block.text === "string" ? block.text : "")).join("");
}

/** `[index, role, text]` of each `message_end` among `frames`. */
const messageEnds = (frames: IpcExtensionMessage[]) =>
  sessionEvents(frames, "message_end").map((body) => [body.index, messageOf(body).role, textOf(messageOf(body))]);

/**
 * Every `message_end` sits at its absolute position in a later snapshot. OMP stamps assistant messages with more
 * fields after `message_end` (`contextSnapshot`, `errorId`), so the snapshot copy may carry extra fields.
 */
function expectEndsInSnapshot(frames: IpcExtensionMessage[], snapshot: Frame<"ipc.raw.snapshot.ok">): void {
  for (const body of sessionEvents(frames, "message_end")) {
    expect(body.index).toBeGreaterThanOrEqual(snapshot.start);
    expect(snapshot.messages[body.index! - snapshot.start]).toMatchObject(messageOf(body));
  }
}

/** Starts `scripts/dev-omp.sh <name>` with its runtime under `base` and registrations under `home`. */
async function launch(name: string, base: string, home: string, options: { startDelayMs?: number; tools?: string; script?: string } = {}): Promise<HostRegistration> {
  const proc = Bun.spawn([script, name], {
    env: {
      ...process.env,
      OMP_MOBILE_HOME: home,
      OMP_MOBILE_DEV_ROOT: base,
      OMP_BIN: ompBin ?? "",
      OMPM_SYNTHETIC_START_DELAY_MS: String(options.startDelayMs ?? 0),
      OMPM_TOOLS: options.tools ?? "",
      OMPM_SYNTHETIC_SCRIPT: options.script ?? "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`dev-omp.sh failed (${code}): ${stderr}${stdout}`);
  const path = /registration:\s+(\S+)/.exec(stdout)?.[1];
  if (!path) throw new Error(`no registration path in:\n${stdout}`);
  return HostRegistration.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** The bridge's latest activation self-check, from its log (`self-check <json>`, index.ts). */
function selfCheckOf(home: string, pid: number): SelfCheck {
  const marker = "omp-mobile-bridge: self-check ";
  const line = readFileSync(join(home, "hosts", `bridge-${pid}.log`), "utf8")
    .split("\n")
    .filter((entry) => entry.includes(marker))
    .at(-1);
  if (!line) throw new Error(`no self-check in the bridge log of ${pid}`);
  return JSON.parse(line.slice(line.indexOf(marker) + marker.length)) as SelfCheck;
}

/** `omp.answer-ui` / `omp.command` as a manifest reports them: `true` when supported, else the reason. */
function laneVerdicts(host: Frame<"ipc.hello.ok">["host"]) {
  const verdicts = Object.fromEntries(host.capabilities.operations.map((op) => [op.id, op.support === "supported" || op.reason]));
  return { answer: verdicts["omp.answer-ui"], command: verdicts["omp.command"] };
}

describe.skipIf(Boolean(missing))("bridge inside a real OMP TUI", () => {
  // Short base path: the socket path must fit macOS sun_path (103 bytes).
  const base = mkdtempSync("/tmp/ompm-it-");
  const home = join(base, "home");
  const name = `it-${process.pid}`;
  let registration: HostRegistration;
  const client = new IpcClient();
  /** Logical session of the host's first session; later tests switch away and back. */
  let sessionId = "";

  const request = async <T extends IpcExtensionMessage["t"]>(frame: unknown, reply: T): Promise<Frame<T>> => {
    const mark = client.frames.length;
    client.send(frame);
    return client.waitFor(isFrame(reply), 5_000, mark);
  };
  const snapshot = () => request({ t: "ipc.raw.snapshot" }, "ipc.raw.snapshot.ok");

  beforeAll(async () => {
    registration = await launch(name, base, home);
    await client.connect(registration.socketPath);
  }, 45_000);

  afterAll(() => {
    client.close();
    if (tmuxHas(name)) Bun.spawnSync([script, "--stop", name], { stdout: "ignore", stderr: "ignore" });
    rmSync(base, { recursive: true, force: true });
  });

  test("registration, hello, raw snapshot and a prompt's raw event stream", async () => {
    expect(registration.socketPath.startsWith(join(home, "hosts"))).toBe(true);
    expect(registration.hostGeneration).toMatch(new RegExp(`^${registration.pid}-[0-9a-f]{8}$`));
    expect(existsSync(registration.socketPath)).toBe(true);

    // Protocol errors
    client.send("not json");
    client.send({ t: "ipc.hello", protocol: 2 });
    await client.waitFor((f): f is Frame<"ipc.error"> => f.t === "ipc.error" && f.code === "protocol-mismatch");
    expect(client.frames.filter((f) => f.t === "ipc.error").map((f) => f.t === "ipc.error" && f.code)).toEqual([
      "invalid-message",
      "protocol-mismatch",
    ]);

    // hello: a raw-protocol bridge, versioned by the bundle OMP actually loaded (dev-omp.sh just built it)
    const hello = await request({ t: "ipc.hello", protocol: 1 }, "ipc.hello.ok");
    expect(hello.rawProtocol).toBe(1);
    const bundleHash = createHash("sha256").update(readFileSync(bundle)).digest("hex").slice(0, 8);
    expect(hello.bridgeVersion).toBe(`0.1.0+${bundleHash}`);
    expect(hello.host.hostGeneration).toBe(registration.hostGeneration);
    expect(hello.host.pid).toBe(registration.pid);
    expect(hello.host.ompVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(hello.host.model).toBe("ompm-synthetic/local");
    expect(hello.host.runState).toBe("idle");
    expect(hello.host.queued).toEqual([]);
    expect(hello.host.sessionFile).toMatch(new RegExp(`^${base}/${name}/runtime/sessions/.+\\.jsonl$`));
    // The interposition lanes follow the activation self-check, not the version string: this goes red when the
    // installed OMP really dropped a surface they use, never for a patch release alone.
    const check = selfCheckOf(home, registration.pid);
    expect([check.ask, check.command]).toEqual([[], []]);
    // dev-omp.sh runs `--no-tools`: no native ask for the bridge's override to own.
    expect(check.askOwned).toBe(false);
    const lanes = laneSupport(check);
    expect(laneVerdicts(hello.host)).toEqual(lanes);
    const ops = Object.fromEntries(hello.host.capabilities.operations.map((op) => [op.id, op.support]));
    expect(ops).toEqual({
      "omp.observe.conversation": "supported",
      "omp.observe.agents": "supported",
      "omp.prompt": "supported",
      "omp.prompt.steer": "supported",
      "omp.prompt.followUp": "supported",
      "omp.abort": "supported",
      "omp.session.new": "supported",
      "omp.session.switch": "supported",
      "omp.answer-ui": lanes.answer === true ? "supported" : "unsupported",
      "omp.command": lanes.command === true ? "supported" : "unsupported",
    });

    // tmux mapping: dev-omp.sh runs OMP inside `tmux -L ompm-dev`
    const [socketPath, tmuxSessionId, paneId] = Bun.spawnSync([
      tmuxBin ?? "tmux",
      "-L",
      "ompm-dev",
      "display-message",
      "-p",
      "-t",
      `=${name}:`,
      "#{socket_path}\t#{session_id}\t#{pane_id}",
    ])
      .stdout.toString()
      .trim()
      .split("\t");
    expect(hello.host.tmux).toEqual({ socketPath: socketPath!, sessionId: tmuxSessionId!, paneId: paneId! });

    // raw snapshot before anything happened
    const first = await snapshot();
    expect(first).toMatchObject({ start: 0, messages: [], streamMessage: null, tools: [], bus: [], approvals: [], queued: [], runState: "idle" });
    expect(first.agents.map((a) => [a.agentId, a.role])).toEqual([["Main", "root"]]);
    sessionId = first.logicalSessionId;
    expect(sessionId).toBe(hello.host.logicalSessionId);

    // subscribe, then a stale-session prompt is fenced
    client.send({ t: "ipc.subscribe" });
    client.send({ t: "ipc.prompt", clientOperationId: "stale", logicalSessionId: "other-session", text: "hello" });
    const stale = await client.waitFor(resultFor("stale"));
    expect([stale.outcome, stale.code]).toEqual(["rejected", "stale-session"]);

    const mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "op-1", logicalSessionId: sessionId, text: "hello" });
    const result = await client.waitFor(resultFor("op-1"));
    expect(result.outcome).toBe("admitted");
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);
    const frames = client.frames.slice(mark);

    // One contiguous sequence.
    const seqs = client.frames.flatMap((f) => (f.t === "ipc.raw.event" ? [f.seq] : []));
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));

    // OMP's own event order, the messages at their absolute positions.
    const types = sessionEvents(frames).map((body) => body.event.type);
    expect(types.filter((type) => type !== "message_update")).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_end",
      "message_start",
      "message_end",
      "agent_end",
    ]);
    expect(messageEnds(frames)).toEqual([
      [0, "user", "hello"],
      [1, "assistant", "Synthetic local reply to: hello"],
    ]);
    const updates = sessionEvents(frames, "message_update");
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every((body) => body.index === 1 && !("assistantMessageEvent" in body.event))).toBe(true);
    expect(sessionEvents(frames, "agent_end").every((body) => !("messages" in body.event))).toBe(true);
    // A plain prompt never touches the queue.
    expect(bodiesOf(client.frames, "queue")).toEqual([]);

    await client.waitFor((f): f is Frame<"ipc.host"> => f.t === "ipc.host" && f.host.runState === "idle", 5_000, mark);
    // Status fields (context, cost, activity) re-send the summary within a run; the run state itself flips once each way.
    const hostFrames = frames.concat(client.frames.slice(mark + frames.length)).flatMap((f) => (f.t === "ipc.host" ? [f.host] : []));
    expect(hostFrames.map((host) => host.runState).filter((state, i, all) => state !== all[i - 1])).toEqual(["running", "idle"]);
    expect(hostFrames[0]?.activity?.verb).toBe("Working…");
    expect(hostFrames.at(-1)).not.toHaveProperty("activity");

    // The settled snapshot holds both messages and reports the last event it covers.
    const after = await snapshot();
    expect([after.start, after.messages.map((m) => [m.role, textOf(m)])]).toEqual([
      0,
      [
        ["user", "hello"],
        ["assistant", "Synthetic local reply to: hello"],
      ],
    ]);
    expectEndsInSnapshot(frames, after);
    expect(after.seq).toBe(Math.max(...client.frames.flatMap((f) => (f.t === "ipc.raw.event" ? [f.seq] : []))));

    // A TUI builtin sent as text is refused before OMP sees it: no run, same session, same messages.
    const slashMark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "slash-new", logicalSessionId: sessionId, text: "/new" });
    const slash = await client.waitFor(resultFor("slash-new"), 5_000, slashMark);
    expect([slash.outcome, slash.code]).toEqual(["rejected", "slash-command-unsupported"]);
    const afterSlash = await snapshot();
    expect(afterSlash.logicalSessionId).toBe(sessionId);
    expect(afterSlash.messages).toEqual(after.messages);
    expect(sessionEvents(client.frames.slice(slashMark))).toEqual([]);

    // The bridge logs its start next to the registration.
    expect(readFileSync(join(home, "hosts", `bridge-${registration.pid}.log`), "utf8")).toContain(
      `started ${registration.hostGeneration} on ${registration.socketPath}`,
    );

    // abort is fenced to the logical session like prompt, and is admitted once OMP is idle
    client.send({ t: "ipc.abort", clientOperationId: "stop-stale", logicalSessionId: "other-session" });
    const staleAbort = await client.waitFor(resultFor("stop-stale"));
    expect([staleAbort.outcome, staleAbort.code]).toEqual(["rejected", "stale-session"]);
    client.send({ t: "ipc.abort", clientOperationId: "stop-1", logicalSessionId: sessionId });
    const abort = await client.waitFor(resultFor("stop-1"));
    expect([abort.outcome, abort.code]).toEqual(["admitted", undefined]);
    expect(client.invalid).toEqual([]);
  }, 60_000);

  test("prompts sent while a run streams queue as steer (auto) and follow-up, then run in order", async () => {
    const mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "run-a", logicalSessionId: sessionId, text: "alpha" });
    await client.waitFor(isSessionEvent("agent_start"), 5_000, mark);
    client.send({ t: "ipc.prompt", clientOperationId: "run-b", logicalSessionId: sessionId, text: "bravo", mode: "auto" });
    const steered = await client.waitFor(resultFor("run-b"), 5_000, mark);
    client.send({ t: "ipc.prompt", clientOperationId: "run-c", logicalSessionId: sessionId, text: "charlie", mode: "followUp" });
    const followed = await client.waitFor(resultFor("run-c"), 5_000, mark);
    expect([steered.outcome, followed.outcome]).toEqual(["admitted", "admitted"]);
    expect((await client.waitFor(resultFor("run-a"), 5_000, mark)).outcome).toBe("admitted");
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);

    const frames = client.frames.slice(mark);
    // Each receipt follows the queue body that published the queued prompt.
    const firstQueueWith = (text: string) =>
      frames.findIndex((f) => f.t === "ipc.raw.event" && f.body.kind === "queue" && f.body.queued.some((q) => q.text === text));
    expect(firstQueueWith("bravo")).toBeGreaterThanOrEqual(0);
    expect(firstQueueWith("bravo")).toBeLessThan(frames.indexOf(steered));
    expect(firstQueueWith("charlie")).toBeLessThan(frames.indexOf(followed));

    // The queue fills while alpha streams, the steer runs once alpha's turn ends, the follow-up after that.
    const queues = bodiesOf(frames, "queue").map((b) => b.queued.map((q) => `${q.kind}:${q.text}`));
    expect(queues).toEqual([["steer:bravo"], ["steer:bravo", "followUp:charlie"], ["followUp:charlie"], []]);
    const [queuedBoth] = bodiesOf(frames, "queue").filter((b) => b.queued.length === 2);
    expect(queuedBoth?.queued.map((q) => q.id)).toEqual([expect.stringMatching(/^q-[0-9a-f]{32}$/), expect.stringMatching(/^q-[0-9a-f]{32}$/)]);
    expect(sessionEvents(frames).filter((b) => b.event.type === "agent_start" || b.event.type === "agent_end").map((b) => b.event.type)).toEqual([
      "agent_start",
      "agent_end",
    ]);
    expect(messageEnds(frames)).toEqual([
      [2, "user", "alpha"],
      [3, "assistant", "Synthetic local reply to: alpha"],
      [4, "user", "bravo"],
      [5, "assistant", "Synthetic local reply to: bravo"],
      [6, "user", "charlie"],
      [7, "assistant", "Synthetic local reply to: charlie"],
    ]);

    const after = await snapshot();
    expect(after.queued).toEqual([]);
    expect(after.messages).toHaveLength(8);
    expectEndsInSnapshot(frames, after);
    expect(client.invalid).toEqual([]);
  }, 60_000);

  test("session new resets, busy/cwd/missing refusals, and switching back restores the messages", async () => {
    const before = await snapshot();
    const firstFile = (await request({ t: "ipc.hello", protocol: 1 }, "ipc.hello.ok")).host.sessionFile;
    expect(firstFile).not.toBeNull();

    // new session: logical id changes, clients are told to resnapshot, the new session is empty
    let mark = client.frames.length;
    client.send({ t: "ipc.session.new", clientOperationId: "new-1" });
    const created = await client.waitFor(resultFor("new-1"), 10_000, mark);
    expect(created.outcome).toBe("admitted");
    const [switched] = bodiesOf(client.frames.slice(mark), "reset");
    expect(switched).toMatchObject({ reason: "session-switched", previousLogicalSessionId: sessionId });
    const secondId = switched!.logicalSessionId;
    expect(secondId).not.toBe(sessionId);
    const fresh = await snapshot();
    expect([fresh.logicalSessionId, fresh.messages, fresh.start]).toEqual([secondId, [], 0]);
    const secondHost = (await request({ t: "ipc.hello", protocol: 1 }, "ipc.hello.ok")).host;
    expect(secondHost.logicalSessionId).toBe(secondId);
    expect(secondHost.sessionFile).not.toBeNull();
    expect(secondHost.sessionFile).not.toBe(firstFile);

    // switching while a run streams is refused and does not abort the user's turn
    mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "delta", logicalSessionId: secondId, text: "delta" });
    await client.waitFor(isSessionEvent("agent_start"), 5_000, mark);
    client.send({ t: "ipc.session.switch", clientOperationId: "busy-switch", sessionFile: firstFile });
    const busy = await client.waitFor(resultFor("busy-switch"), 5_000, mark);
    expect([busy.outcome, busy.code]).toEqual(["rejected", "host-busy"]);
    client.send({ t: "ipc.session.new", clientOperationId: "busy-new" });
    const busyNew = await client.waitFor(resultFor("busy-new"), 5_000, mark);
    expect([busyNew.outcome, busyNew.code]).toEqual(["rejected", "host-busy"]);
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);
    expect(messageEnds(client.frames.slice(mark))).toEqual([
      [0, "user", "delta"],
      [1, "assistant", "Synthetic local reply to: delta"],
    ]);

    // a session recorded under another cwd is refused; the host stays where it is
    const sessionsDir = dirname(firstFile!);
    const slot = JSON.stringify({ type: "title", v: 1, title: "elsewhere", updatedAt: new Date().toISOString(), pad: "" });
    const sessionJsonl = (header: Record<string, unknown>) =>
      `${slot.padEnd(255, " ")}\n${JSON.stringify({ type: "session", version: 3, id: "01a0e000-0000-7000-8000-000000000000", timestamp: new Date().toISOString(), ...header })}\n`;
    const switchResult = async (clientOperationId: string, sessionFile: string) => {
      const result = await request({ t: "ipc.session.switch", clientOperationId, sessionFile }, "ipc.result");
      return [result.clientOperationId, result.outcome, result.code];
    };
    const otherCwd = join(sessionsDir, "other-cwd.jsonl");
    writeFileSync(otherCwd, sessionJsonl({ cwd: "/var/empty/not-this-project" }));
    expect(await switchResult("cwd", otherCwd)).toEqual(["cwd", "rejected", "cwd-mismatch"]);
    // fail closed: a header without a cwd is refused
    const noCwd = join(sessionsDir, "no-cwd.jsonl");
    writeFileSync(noCwd, sessionJsonl({}));
    expect(await switchResult("no-cwd", noCwd)).toEqual(["no-cwd", "rejected", "cwd-mismatch"]);
    // a file outside this cwd's sessions directory is refused even when its header claims this cwd
    const outside = join(base, "outside.jsonl");
    writeFileSync(outside, sessionJsonl({ cwd: secondHost.cwd }));
    expect(await switchResult("outside", outside)).toEqual(["outside", "rejected", "cwd-mismatch"]);
    expect(await switchResult("gone", join(sessionsDir, "missing.jsonl"))).toEqual(["gone", "rejected", "not-found"]);
    expect((await request({ t: "ipc.hello", protocol: 1 }, "ipc.hello.ok")).host.logicalSessionId).toBe(secondId);

    // switch back: same process, previous logical session and messages restored
    mark = client.frames.length;
    client.send({ t: "ipc.session.switch", clientOperationId: "back", sessionFile: firstFile });
    const back = await client.waitFor(resultFor("back"), 10_000, mark);
    expect(back.outcome).toBe("admitted");
    const resets = bodiesOf(client.frames.slice(mark), "reset");
    expect(resets.filter((r) => r.reason === "session-switched").map((r) => [r.previousLogicalSessionId, r.logicalSessionId])).toEqual([[secondId, sessionId]]);
    const restored = await snapshot();
    expect(restored.logicalSessionId).toBe(sessionId);
    const summary = (messages: RawMessage[]) => messages.map((m) => [m.role, textOf(m)]);
    expect(summary(restored.messages)).toEqual(summary(before.messages));
    const host = (await request({ t: "ipc.hello", protocol: 1 }, "ipc.hello.ok")).host;
    expect([host.logicalSessionId, host.sessionFile, host.pid]).toEqual([sessionId, firstFile, registration.pid]);

    // prompts fenced to the restored session land there, at the next positions
    mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "echo", logicalSessionId: sessionId, text: "echo" });
    expect((await client.waitFor(resultFor("echo"), 5_000, mark)).outcome).toBe("admitted");
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);
    expect(messageEnds(client.frames.slice(mark))).toEqual([
      [8, "user", "echo"],
      [9, "assistant", "Synthetic local reply to: echo"],
    ]);
    expectEndsInSnapshot(client.frames.slice(mark), await snapshot());
    expect(client.invalid).toEqual([]);
  }, 90_000);

  test("a long multi-byte prompt crosses socket reads intact", async () => {
    // ~20k UTF-16 units of CJK, emoji (surrogate pairs) and combining marks: far beyond one socket read. Not a
    // repeated unit: the synthetic reply echoes the prompt and OMP's loop detector retries repetitive output.
    let text = "";
    for (let i = 0; text.length < 20_000; i++) {
      text += String.fromCodePoint(0x4e00 + ((i * 7919) % 20_902));
      if (i % 7 === 3) text += String.fromCodePoint(0x1f300 + ((i * 31) % 0x250));
      if (i % 11 === 5) text += "e\u0301";
    }
    const mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "wide", logicalSessionId: sessionId, text });
    expect((await client.waitFor(resultFor("wide"), 5_000, mark)).outcome).toBe("admitted");
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);
    const user = messageEnds(client.frames.slice(mark)).find(([, role]) => role === "user");
    expect(user?.[2]).toBe(text);
    expect(client.invalid).toEqual([]);
  }, 60_000);

  test("/exit in the TUI removes the socket and registration", async () => {
    // /exit → session_shutdown → socket and registration removed, process gone
    const registrationPath = join(home, "hosts", `${registration.hostGeneration}.json`);
    Bun.spawnSync([tmuxBin ?? "tmux", "-L", "ompm-dev", "send-keys", "-t", `=${name}:`, "/exit", "Enter"]);
    const gone = await until(() => !existsSync(registrationPath) && !existsSync(registration.socketPath), 10_000);
    expect(gone).toBe(true);
    expect(await until(() => !tmuxHas(name), 10_000)).toBe(true);
  }, 30_000);
});

describe.skipIf(Boolean(missing))("bridge with a provider slow to start its run", () => {
  const START_DELAY_MS = 2_000;
  const base = mkdtempSync("/tmp/ompm-it-");
  const home = join(base, "home");
  const name = `it-slow-${process.pid}`;
  const client = new IpcClient();
  let sessionId = "";

  beforeAll(async () => {
    const registration = await launch(name, base, home, { startDelayMs: START_DELAY_MS });
    await client.connect(registration.socketPath);
    client.send({ t: "ipc.raw.snapshot" });
    sessionId = (await client.waitFor(isFrame("ipc.raw.snapshot.ok"), 5_000)).logicalSessionId;
    client.send({ t: "ipc.subscribe" });
  }, 45_000);

  afterAll(() => {
    client.close();
    if (tmuxHas(name)) Bun.spawnSync([script, "--stop", name], { stdout: "ignore", stderr: "ignore" });
    rmSync(base, { recursive: true, force: true });
  });

  test("an idle prompt is reported sent while its delayed run is pending, before agent_start and streaming", async () => {
    const mark = client.frames.length;
    const sentAt = Date.now();
    client.send({ t: "ipc.prompt", clientOperationId: "slow", logicalSessionId: sessionId, text: "patience" });
    const result = await client.waitFor(resultFor("slow"), 5_000, mark);
    expect([result.outcome, result.code]).toEqual(["unknown", "sent"]);

    const running = await client.waitFor(isSessionEvent("agent_start"), 10_000, mark);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(START_DELAY_MS);
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);

    const frames = client.frames.slice(mark);
    const firstEnd = frames.findIndex(isSessionEvent("message_end"));
    const firstUpdate = frames.findIndex(isSessionEvent("message_update"));
    // The fixture holds before_agent_start for START_DELAY_MS. Wire order proves the receipt did not wait for
    // that run, without making the test process's scheduling latency part of the prompt contract.
    expect(frames.indexOf(result)).toBeLessThan(frames.indexOf(running));
    expect(frames.indexOf(running)).toBeLessThan(firstEnd);
    expect(firstEnd).toBeLessThan(firstUpdate);
    // One reply per operation: the run starting later does not answer again.
    expect(frames.filter(resultFor("slow"))).toHaveLength(1);
    expect(messageEnds(frames)).toEqual([
      [0, "user", "patience"],
      [1, "assistant", "Synthetic local reply to: patience"],
    ]);
    expect(client.invalid).toEqual([]);
  }, 60_000);
});

describe.skipIf(Boolean(missing))("bridge with real tools and the rich synthetic script", () => {
  const base = mkdtempSync("/tmp/ompm-it-");
  const home = join(base, "home");
  const name = `it-rich-${process.pid}`;
  const client = new IpcClient();
  let sessionId = "";

  const snapshot = async () => {
    const mark = client.frames.length;
    client.send({ t: "ipc.raw.snapshot" });
    return client.waitFor(isFrame("ipc.raw.snapshot.ok"), 5_000, mark);
  };

  beforeAll(async () => {
    // `ask` too: with OMP's native ask the override is owned, so the self-check also reaches `ctx.invokeTool`.
    const registration = await launch(name, base, home, { tools: "bash,read,write,edit,grep,glob,task,ask", script: "rich" });
    await client.connect(registration.socketPath);
    sessionId = (await snapshot()).logicalSessionId;
    client.send({ t: "ipc.subscribe" });
  }, 45_000);

  afterAll(() => {
    client.close();
    if (tmuxHas(name)) Bun.spawnSync([script, "--stop", name], { stdout: "ignore", stderr: "ignore" });
    rmSync(base, { recursive: true, force: true });
  });

  test("with OMP's native ask every surface is present and the manifest follows the self-check", async () => {
    const mark = client.frames.length;
    client.send({ t: "ipc.hello", protocol: 1 });
    const hello = await client.waitFor(isFrame("ipc.hello.ok"), 5_000, mark);
    const check = selfCheckOf(home, hello.host.pid);
    expect([check.ask, check.command]).toEqual([[], []]);
    expect([check.askRegistered, check.askOwned]).toEqual([true, true]);
    expect(laneVerdicts(hello.host)).toEqual(laneSupport(check));
  }, 15_000);

  test("a demo run streams raw tool executions and subagent bus frames; /compact resets", async () => {
    const mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "demo", logicalSessionId: sessionId, text: "run the demo" });
    expect((await client.waitFor(resultFor("demo"), 5_000, mark)).outcome).toBe("admitted");
    // The subagent runs in the background; its result arrives as a follow-up turn that ends the demo.
    const followUp = await client.waitFor(
      (f): f is Frame<"ipc.raw.event"> =>
        isSessionEvent("message_end")(f) && f.body.kind === "session" && textOf(messageOf(f.body)).includes("subagent reported back"),
      90_000,
      mark,
    );
    await client.waitFor(isSessionEvent("agent_end"), 20_000, client.frames.indexOf(followUp));
    const frames = client.frames.slice(mark);

    // Every real tool call starts and ends, by tool call id; bash and task report progress in between.
    const starts = sessionEvents(frames, "tool_execution_start").map((b) => [b.event.toolCallId, b.event.toolName]);
    const ends = sessionEvents(frames, "tool_execution_end").map((b) => [b.event.toolCallId, b.event.toolName]);
    expect(new Set(starts.map(([, tool]) => tool))).toEqual(new Set(["bash", "read", "edit", "grep", "task"]));
    expect(new Set(ends.map(([id]) => id))).toEqual(new Set(starts.map(([id]) => id)));
    const updated = new Set(sessionEvents(frames, "tool_execution_update").map((b) => b.event.toolName));
    expect(updated).toContain("bash");
    expect(updated).toContain("task");

    // The subagent's progress and lifecycle come through the bus, keyed to the task call.
    const [taskCallId] = starts.find(([, tool]) => tool === "task") ?? [];
    const bus = bodiesOf(frames, "bus");
    expect(new Set(bus.map((b) => b.channel))).toEqual(new Set(["task:subagent:progress", "task:subagent:lifecycle"]));
    const lifecycle = bus.filter((b) => b.channel === "task:subagent:lifecycle").map((b) => b.data);
    expect(lifecycle).toEqual([
      expect.objectContaining({ parentToolCallId: taskCallId, id: "ReadmeScout", status: "started" }),
      expect.objectContaining({ parentToolCallId: taskCallId, id: "ReadmeScout", status: "completed" }),
    ]);

    // Positions: every message_end is its snapshot message; roles cover thinking/tool results/the async notice.
    const after = await snapshot();
    expectEndsInSnapshot(frames, after);
    expect(new Set(after.messages.map((m) => m.role))).toEqual(new Set(["user", "assistant", "toolResult", "custom"]));
    expect(after.bus.map((b) => b.channel).sort()).toEqual(["task:subagent:lifecycle", "task:subagent:progress"]);
    expect(after.runState).toBe("idle");

    // /compact in the TUI rewrites positions: a `compacted` reset, and a smaller snapshot afterwards.
    const compactMark = client.frames.length;
    Bun.spawnSync([tmuxBin ?? "tmux", "-L", "ompm-dev", "send-keys", "-t", `=${name}:`, "/compact", "Enter"]);
    const reset = await client.waitFor(
      (f): f is Frame<"ipc.raw.event"> => f.t === "ipc.raw.event" && f.body.kind === "reset" && f.body.reason === "compacted",
      30_000,
      compactMark,
    );
    expect(reset.body).toEqual({ kind: "reset", reason: "compacted", logicalSessionId: sessionId });
    const compacted = await snapshot();
    expect(compacted.seq).toBeGreaterThanOrEqual(reset.seq);
    expect([compacted.bus, compacted.tools]).toEqual([[], []]);
    expect(compacted.messages.length).toBeLessThan(after.messages.length);
    expect(client.invalid).toEqual([]);
  }, 150_000);

  test("a phone answer settles a real ask call with the chosen option", async () => {
    const mark = client.frames.length;
    client.send({ t: "ipc.prompt", clientOperationId: "ask", logicalSessionId: sessionId, text: "ask single" });
    const started = await client.waitFor(
      (f): f is Frame<"ipc.raw.event"> =>
        isSessionEvent("tool_execution_start")(f) && f.body.kind === "session" && f.body.event.toolName === "ask",
      20_000,
      mark,
    );
    const [toolCallId] = sessionEvents([started]).map((body) => String(body.event.toolCallId));

    // A client learns of an ask from `tool_execution_start`, which OMP emits before the override's execute registers
    // the call: an answer sent in between is `interaction-not-pending` and is sent again.
    let result: Frame<"ipc.result"> | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const at = client.frames.length;
      client.send({
        t: "ipc.answer",
        clientOperationId: `answer-${attempt}`,
        logicalSessionId: sessionId,
        interactionId: `ask:${toolCallId}`,
        answer: { kind: "select", answers: [{ questionId: "db", selected: ["Postgres"] }] },
      });
      result = await client.waitFor(resultFor(`answer-${attempt}`), 10_000, at);
      if (result.code !== "interaction-not-pending") break;
      // Real time: the pending call lives in another process (OMP) and nothing announces its registration.
      await Bun.sleep(100);
    }
    expect([result?.outcome, result?.code]).toEqual(["admitted", undefined]);

    // The model gets the phone's choice, not the form's preselected SQLite.
    await client.waitFor(isSessionEvent("agent_end"), 20_000, mark);
    const toolResults = messageEnds(client.frames.slice(mark)).filter(([, role]) => role === "toolResult");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]![2]).toContain('"db": "Postgres"');
    expect(client.invalid).toEqual([]);
  }, 60_000);
});
