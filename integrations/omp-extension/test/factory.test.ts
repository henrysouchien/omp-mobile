/**
 * The extension factory against a fake OMP api: which agents register, observation failure containment,
 * hook registration, the raw-protocol hello and the `ipc.prompt` slash guard.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Socket } from "bun";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostRegistration, parseIpcMessage, type IpcExtensionMessage } from "@omp-mobile/contracts";
import ompMobileBridge from "../src/index";
import { createBridgeLog } from "../src/log";
import { LineDecoder } from "../src/ndjson";
import type { OmpAgentRef, OmpAgentSession, OmpExtensionApi, OmpExtensionContext, OmpHandler } from "../src/omp-api";

const ENV = ["OMP_MOBILE_HOME", "TMUX_PANE"] as const;
const saved = new Map<string, string | undefined>();
let base: string;
let home: string;
let shutdown: (() => void) | undefined;

beforeEach(() => {
  for (const key of ENV) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  // Short base path: the socket path must fit macOS sun_path (103 bytes).
  base = mkdtempSync("/tmp/ompm-f-");
  home = join(base, "h");
  process.env.OMP_MOBILE_HOME = home;
});
afterEach(() => {
  shutdown?.();
  shutdown = undefined;
  for (const key of ENV) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

interface FakeOmp {
  session: OmpAgentSession;
  prompts: string[];
  ctx(kind: string): OmpExtensionContext;
  fire(event: string, ctx: OmpExtensionContext): unknown;
}

/**
 * Loads the bridge into a fake OMP 19.2.1 whose only host command is the extension command `/hello`. Every
 * command-lane surface is present (`api` patches them); the ask lane lacks the `@oh-my-pi/pi-tui` exports this
 * workspace does not serve, `registerTool` and `AskTool`.
 */
function loadBridge(pi: Partial<OmpExtensionApi["pi"]> = {}, apiPatch: Partial<OmpExtensionApi> = {}): FakeOmp {
  const prompts: string[] = [];
  const sessionManager = { getSessionId: () => "sess-1", getCwd: () => base };
  const session: OmpAgentSession = {
    sessionManager,
    messages: [],
    isStreaming: false,
    extensionRunner: {
      createCommandContext: () => ({
        newSession: async () => ({ cancelled: false }),
        switchSession: async () => ({ cancelled: false }),
        compact: async (_options?: unknown) => {},
        models: { list: () => [], resolve: () => undefined },
      }),
    },
    subscribe: () => () => {},
    // OMP resolves `false` for a prompt it handled locally (an extension command), `true` once the model ran.
    prompt: async (text: string) => {
      prompts.push(text);
      return !text.startsWith("/");
    },
    abort: async () => {},
  };
  const refs: Record<string, OmpAgentRef> = {
    main: { id: "main", kind: "main", status: "idle", session },
    "sub-1": { id: "sub-1", kind: "sub", parentId: "main", status: "running", session },
  };
  const registry = { get: (id: string) => refs[id], list: () => Object.values(refs), onChange: () => () => {} };
  const handlers = new Map<string, OmpHandler[]>();
  const api: OmpExtensionApi = {
    pi: { AgentRegistry: { global: () => registry }, VERSION: "19.2.1", ...pi },
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    getCommands: () => [{ name: "hello", source: "extension" }],
    setSessionName: async () => {},
    setThinkingLevel: () => {},
    setServiceTier: () => {},
    setModel: async () => true,
    ...apiPatch,
  };
  ompMobileBridge(api);
  const fire = (event: string, ctx: OmpExtensionContext) => handlers.get(event)?.map((handler) => handler({ type: event }, ctx));
  const ctx = (kind: string): OmpExtensionContext => ({ hasUI: true, cwd: base, sessionManager, agent: { kind, id: kind === "main" ? "main" : "sub-1" } });
  shutdown = () => fire("session_shutdown", ctx("main"));
  return { session, prompts, ctx, fire };
}

const hostsDir = () => join(home, "hosts");
const registrations = () => (existsSync(hostsDir()) ? readdirSync(hostsDir()).filter((name) => name.endsWith(".json")) : []);
const sockets = () => (existsSync(hostsDir()) ? readdirSync(hostsDir()).filter((name) => name.endsWith(".sock")) : []);
const bridgeLog = () => readFileSync(join(hostsDir(), `bridge-${process.pid}.log`), "utf8");

test("a sub-agent's session_start never listens or registers; the main agent does", () => {
  const omp = loadBridge();
  omp.fire("session_start", omp.ctx("sub"));
  omp.fire("session_start", omp.ctx("advisor"));
  expect(registrations()).toEqual([]);
  expect(sockets()).toEqual([]);

  omp.fire("session_start", omp.ctx("main"));
  expect(registrations()).toHaveLength(1);
  expect(sockets()).toHaveLength(1);

  omp.fire("session_shutdown", omp.ctx("main"));
  expect(registrations()).toEqual([]);
  expect(sockets()).toEqual([]);
});

test("a failing start leaves OMP running with no socket, no registration and a log line", () => {
  // A home this long cannot hold a Unix socket (sun_path is 103 bytes).
  home = join(base, "x".repeat(120));
  process.env.OMP_MOBILE_HOME = home;
  const omp = loadBridge();
  expect(() => omp.fire("session_start", omp.ctx("main"))).not.toThrow();
  expect(registrations()).toEqual([]);
  expect(sockets()).toEqual([]);
  expect(bridgeLog()).toContain("start failed; bridge disabled for this OMP");
  expect(bridgeLog()).toContain("sun_path");
});

test("an OMP that cannot take the ask override still runs the bridge, with questions left to the terminal", () => {
  // The fake api has no `registerTool` and no `AskTool`.
  const omp = loadBridge();
  omp.fire("session_start", omp.ctx("main"));
  expect(registrations()).toHaveLength(1);
  expect(bridgeLog()).toContain("ask override unavailable; questions stay terminal-only");
});

test("an OMP older than the supported floor gets no hook, no socket and a log line saying which OMP is needed", () => {
  const tools: unknown[] = [];
  const omp = loadBridge({ VERSION: "18.16.0" }, { registerTool: (tool) => void tools.push(tool) });
  expect(omp.fire("session_start", omp.ctx("main"))).toBeUndefined();
  expect(tools).toEqual([]);
  expect(registrations()).toEqual([]);
  expect(sockets()).toEqual([]);
  expect(bridgeLog()).toContain("OMP 18.16.0 is older than 19.0, the oldest release OMP Mobile supports; update OMP. The bridge is off in this OMP.");
});

test("the bridge registers no tool_call hook and no tool besides the ask override", () => {
  const events: string[] = [];
  const tools: { name: string }[] = [];
  loadBridge({}, {
    on: (event) => void events.push(event),
    registerTool: (tool) => void tools.push(tool as { name: string }),
  });
  expect(events).toContain("session_start");
  expect(events).not.toContain("tool_call");
  expect(tools.filter((tool) => tool.name !== "ask")).toEqual([]);
});

/** The capability manifest of the one registered host, as its `ipc.hello.ok` reports it. */
async function helloOperations(): Promise<Record<string, [string, string | undefined]>> {
  const registration = HostRegistration.parse(JSON.parse(readFileSync(join(hostsDir(), registrations()[0]!), "utf8")));
  const lines = new LineDecoder();
  const { promise, resolve } = Promise.withResolvers<IpcExtensionMessage>();
  const socket: Socket<undefined> = await Bun.connect({
    unix: registration.socketPath,
    socket: {
      data: (_socket, chunk) => {
        for (const line of lines.push(chunk)) {
          const parsed = parseIpcMessage(line, "extension");
          if (parsed.ok && parsed.message.t === "ipc.hello.ok") resolve(parsed.message);
        }
      },
    },
  });
  socket.write(`${JSON.stringify({ t: "ipc.hello", protocol: 1 })}\n`);
  const hello = await promise;
  socket.end();
  if (hello.t !== "ipc.hello.ok") throw new Error("unreachable");
  return Object.fromEntries(hello.host.capabilities.operations.map((op) => [op.id, [op.support, op.reason]]));
}

/** The `self-check <json>` lines the bridge logged, parsed. */
const selfChecks = () =>
  bridgeLog()
    .split("\n")
    .flatMap((line) => {
      const at = line.indexOf("omp-mobile-bridge: self-check ");
      return at < 0 ? [] : [JSON.parse(line.slice(at + "omp-mobile-bridge: self-check ".length)) as unknown];
    });

test("a newer minor runs every lane whose surfaces are present and names the missing ones", async () => {
  const omp = loadBridge({ VERSION: "19.3.0" });
  omp.fire("session_start", omp.ctx("main"));
  const missingAsk = [
    "api.pi.AskTool",
    "api.registerTool",
    "api.getActiveTools",
    "api.setActiveTools",
    "session.extensionRunner.hasNativeTool",
  ];
  expect(selfChecks()).toEqual([{ ompVersion: "19.3.0", ask: missingAsk, command: [], askRegistered: false, askOwned: false }]);
  const ops = await helloOperations();
  expect(ops["omp.command"]).toEqual(["supported", "rename, thinking, service tier, compact, model"]);
  expect(ops["omp.answer-ui"]).toEqual(["unsupported", `OMP 19.3.0: ${missingAsk.join(", ")} missing; update the bridge`]);
});

test("a command surface that vanished turns omp.command off, naming it", async () => {
  const omp = loadBridge({}, { setModel: undefined });
  omp.fire("session_start", omp.ctx("main"));
  expect(selfChecks()).toMatchObject([{ ompVersion: "19.2.1", command: ["api.setModel"] }]);
  expect((await helloOperations())["omp.command"]).toEqual(["unsupported", "OMP 19.2.1: api.setModel missing; update the bridge"]);
});

test("a throwing OMP api is logged, never thrown into OMP", () => {
  const omp = loadBridge({
    AgentRegistry: {
      global: () => {
        throw new Error("registry exploded");
      },
    },
  });
  expect(() => omp.fire("session_start", omp.ctx("main"))).not.toThrow();
  expect(registrations()).toEqual([]);
  expect(bridgeLog()).toContain("session_start failed");
  expect(bridgeLog()).toContain("registry exploded");
});

test("a factory whose api cannot register hooks logs the setup failure instead of throwing", () => {
  const api = {
    pi: {},
    on: () => {
      throw new Error("no hooks here");
    },
  } satisfies OmpExtensionApi;
  expect(() => ompMobileBridge(api)).not.toThrow();
  expect(bridgeLog()).toContain("extension setup failed");
  expect(bridgeLog()).toContain("no hooks here");
});

test("an unwritable home falls back instead of throwing", () => {
  const file = join(base, "not-a-dir");
  writeFileSync(file, "");
  const lines: string[] = [];
  const log = createBridgeLog(file, (line) => lines.push(line));
  expect(log.path).toBe(join(file, "hosts", `bridge-${process.pid}.log`));
  expect(() => log.warn("boom", { code: 7 })).not.toThrow();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toEndWith('boom {"code":7}');
});

test("ipc.prompt: unknown /commands are rejected before OMP sees them; extension commands run", async () => {
  const omp = loadBridge();
  omp.fire("session_start", omp.ctx("main"));
  const registration = HostRegistration.parse(JSON.parse(readFileSync(join(hostsDir(), registrations()[0]!), "utf8")));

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
  const request = async (frame: Record<string, unknown>, done: (f: IpcExtensionMessage) => boolean) => {
    socket.write(`${JSON.stringify(frame)}\n`);
    for (;;) {
      const reply = frames.find(done);
      if (reply) return reply;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  const prompt = (clientOperationId: string, text: string) =>
    request({ t: "ipc.prompt", clientOperationId, logicalSessionId: "sess-1", text }, (f) => f.t === "ipc.result" && f.clientOperationId === clientOperationId);

  try {
    // A raw-protocol bridge says so in its hello, with the version of the code actually running.
    const hello = await request({ t: "ipc.hello", protocol: 1 }, (f) => f.t === "ipc.hello.ok");
    expect(hello).toMatchObject({ rawProtocol: 1, bridgeVersion: expect.stringMatching(/^0\.1\.0\+[0-9a-f]{8}$/) });

    expect(await prompt("op-new", "/new")).toMatchObject({ outcome: "rejected", code: "slash-command-unsupported" });
    expect(await prompt("op-model", "/model gpt")).toMatchObject({ outcome: "rejected", code: "slash-command-unsupported" });
    // OMP's parse: the name ends at the first space only, so this is not `/hello`.
    expect(await prompt("op-nl", "/hello\nthere")).toMatchObject({ outcome: "rejected", code: "slash-command-unsupported" });
    expect(omp.prompts).toEqual([]);

    expect(await prompt("op-hello", "/hello world")).toMatchObject({ outcome: "admitted" });
    expect(await prompt("op-text", "not a command /new")).toMatchObject({ outcome: "admitted" });
    expect(omp.prompts).toEqual(["/hello world", "not a command /new"]);
    expect(invalid).toEqual([]);
  } finally {
    socket.end();
  }
});
