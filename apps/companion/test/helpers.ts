import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PairResponse,
  parseMessage,
  parseWith,
  type ClientMessage,
  type Scope,
  type ServerMessage,
} from "@omp-mobile/contracts";
import { startCompanion, type Companion } from "../src/server";
import type { UsageCommandRunner } from "../src/usage";

export const scope: Scope = { product: "omp", environment: "test-mac", principal: "tester" };
export const tmuxSocket = `ompm-test-${process.pid}`;

/**
 * The OMP arguments that enable no built-in tool for a test launch. OMP ≥ 19.2 takes `--tools=` alone: its
 * `--no-tools` also loads no extensions and refuses `--trusted-extension`. Older OMPs take `--no-tools`.
 * scripts/dev-omp.sh makes the same choice.
 */
export function ompNoToolsArgs(omp: string): string[] {
  const version = Bun.spawnSync([omp, "--version"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
  const [major = 0, minor = 0] = (version.split("/").pop() ?? "").split(".").map(Number);
  return major > 19 || (major === 19 && minor >= 2) ? ["--tools="] : ["--no-tools"];
}

export interface TestCompanion {
  companion: Companion;
  home: string;
  /** Removes the temp home and stops the server. */
  close(): Promise<void>;
}

export interface TestCompanionOptions {
  /** Written to `companion/config.json` before the companion starts. */
  config?: Record<string, unknown>;
  launchTimeoutMs?: number;
  /** Defaults to `{ HOME: <temp home> }`, so the bridge install check never depends on the real ~/.omp. */
  extensionCheckEnv?: Record<string, string>;
  usageRunner?: UsageCommandRunner;
  usageEnv?: Readonly<Record<string, string | undefined>>;
  historyDb?: string;
}

/** Companion on a random loopback port with a temp OMP_MOBILE_HOME (short /tmp path: sun_path ≤ 103 bytes). */
export async function startTestCompanion(opts: TestCompanionOptions = {}): Promise<TestCompanion> {
  const home = mkdtempSync("/tmp/ompm-c-");
  if (opts.config) {
    mkdirSync(join(home, "companion"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "companion", "config.json"), JSON.stringify(opts.config));
  }
  const companion = await startCompanion({
    home,
    port: 0,
    tmux: { socketName: tmuxSocket, configFile: "/dev/null", env: { SHELL: "/bin/sh" } },
    scanIntervalMs: 100,
    revocationPollMs: 50,
    logToStderr: false,
    launchTimeoutMs: opts.launchTimeoutMs,
    extensionCheckEnv: opts.extensionCheckEnv ?? { HOME: home },
    usageRunner: opts.usageRunner,
    usageEnv: opts.usageEnv,
    historyDb: opts.historyDb ?? join(home, "history.db"),
  });
  return {
    companion,
    home,
    async close() {
      await companion.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function pairDevice(companion: Companion, deviceName = "Test iPhone"): Promise<PairResponse> {
  const { code } = companion.devices.createPairing();
  const res = await fetch(`${companion.url}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName }),
  });
  if (res.status !== 200) throw new Error(`pairing failed: ${res.status} ${await res.text()}`);
  const parsed = parseWith(PairResponse, await res.json());
  if (!parsed.ok) throw new Error(`invalid PairResponse: ${parsed.error}`);
  return parsed.message;
}

export function authed(token: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}`, "content-type": "application/json" },
  };
}

type ServerMessageOf<T extends ServerMessage["t"]> = Extract<ServerMessage, { t: T }>;

/**
 * WebSocket test client. Every server frame is validated against `ServerMessage`; frames that fail land in
 * `invalid` so tests can assert the companion never sends off-contract messages.
 */
export class WsClient {
  readonly messages: ServerMessage[] = [];
  readonly invalid: string[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private consumed = new Set<number>();
  private waiters: (() => void)[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const parsed = parseMessage(String(event.data), "server");
      if (parsed.ok) this.messages.push(parsed.message);
      else this.invalid.push(`${parsed.error}: ${String(event.data).slice(0, 200)}`);
      for (const wake of this.waiters.splice(0)) wake();
    });
    const closed = Promise.withResolvers<{ code: number; reason: string }>();
    this.closed = closed.promise;
    ws.addEventListener("close", (event) => {
      closed.resolve({ code: event.code, reason: event.reason });
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  static async open(url: string, token?: string, headers: Record<string, string> = {}): Promise<WsClient> {
    // Bun's WebSocket accepts `{ headers }` as its second argument; the DOM typing only knows protocols.
    const all = token ? { ...headers, authorization: `Bearer ${token}` } : headers;
    const bunOptions = Object.keys(all).length > 0 ? ({ headers: all } as unknown as string[]) : undefined;
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v1/ws`, bunOptions);
    const client = new WsClient(ws);
    const opened = Promise.withResolvers<void>();
    ws.addEventListener("open", () => opened.resolve(), { once: true });
    ws.addEventListener("error", () => opened.reject(new Error("websocket failed to open")), { once: true });
    await opened.promise;
    return client;
  }

  send(message: ClientMessage | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(message));
  }

  close(): void {
    this.ws.close();
  }

  /** Performs `connection.hello` and returns `connection.ready`. */
  async hello(pairing: PairResponse, want: ("omp.observe" | "terminal")[] = ["omp.observe", "terminal"]): Promise<ServerMessageOf<"connection.ready">> {
    this.send({
      t: "connection.hello",
      schemaVersion: 1,
      scope,
      authSessionId: pairing.deviceId,
      deviceCredential: pairing.token,
      want,
    });
    return this.next("connection.ready");
  }

  /** Resolves with the first unconsumed message of type `t` matching `where`, waiting up to `timeoutMs`. */
  async next<T extends ServerMessage["t"]>(
    t: T,
    where: (m: ServerMessageOf<T>) => boolean = () => true,
    timeoutMs = 5000,
  ): Promise<ServerMessageOf<T>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = 0; i < this.messages.length; i++) {
        if (this.consumed.has(i)) continue;
        const m = this.messages[i]!;
        if (m.t === t && where(m as ServerMessageOf<T>)) {
          this.consumed.add(i);
          return m as ServerMessageOf<T>;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timed out waiting for ${t}; received: ${this.messages.map((m) => m.t).join(", ") || "nothing"}`);
      }
      // Wake on the next frame or close; the timer only bounds a hung test.
      const woken = Promise.withResolvers<void>();
      const timer = setTimeout(woken.resolve, remaining);
      this.waiters.push(() => {
        clearTimeout(timer);
        woken.resolve();
      });
      await woken.promise;
    }
  }

  /** Index of a message in arrival order (for ordering assertions). */
  indexOf(message: ServerMessage): number {
    return this.messages.indexOf(message);
  }
}
