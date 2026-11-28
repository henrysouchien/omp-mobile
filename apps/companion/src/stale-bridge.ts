import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { HostRegistration } from "@omp-mobile/contracts";

/**
 * Hosts that keep an older bridge in memory after `install-extension` replaced the file. A running OMP never reloads
 * the bridge it started with (docs/INSTALL.md), so a host started before an install runs the code that install
 * replaced until it restarts. The bridge reports `bridgeVersion` = `<package version>+<first 8 hex of sha256 of
 * the file it loaded>` in `ipc.hello.ok` (integrations/omp-extension src/raw.ts); this compares that hash with the
 * installed file's.
 */

/** The first 8 hex of sha256 of the file: the suffix of `bridgeVersion`. */
export function bridgeBuild(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 8);
}

/** The build hash inside a `bridgeVersion`; null when the bridge could not hash its own file (version only). */
export function buildOf(bridgeVersion: string | undefined): string | null {
  const build = bridgeVersion?.split("+")[1];
  return build ? build : null;
}

export interface InstalledBridge {
  build: string;
  mtimeMs: number;
}

export interface LiveHostFacts {
  pid: number;
  /** `ipc.hello.ok`'s `bridgeVersion`; undefined when the host did not answer or sent none. */
  bridgeVersion?: string;
  /** The registration's `startedAt` (ISO). */
  startedAt: string;
  /** `host.runState` from the hello; undefined when the host did not answer. */
  runState?: string;
}

export interface StaleHost {
  pid: number;
  running: string | null;
  runState: string | null;
  /** `build`: the hello named a different hash. `start-time`: no hash, the host started before the installed file's mtime. */
  basis: "build" | "start-time";
}

/** Null when the host is current or cannot be told apart (no hash and started after the install). */
export function staleHost(host: LiveHostFacts, installed: InstalledBridge): StaleHost | null {
  const running = buildOf(host.bridgeVersion);
  const runState = host.runState ?? null;
  if (running !== null) return running === installed.build ? null : { pid: host.pid, running, runState, basis: "build" };
  const started = Date.parse(host.startedAt);
  return started < installed.mtimeMs ? { pid: host.pid, running: null, runState, basis: "start-time" } : null;
}

/** What to do about a stale host. Report only: this module never exits, types into or restarts a session. */
export const REMEDY = "restart it once it is idle to load the installed bridge (`omp --continue` resumes the previous session)";

/** The line for one stale host. */
export function remedy(host: StaleHost): string {
  const on = host.running ? `bridge ${host.running}` : "a bridge older than the install";
  return `  ${host.pid}  ${host.runState ?? "state unknown"}, on ${on}: ${REMEDY}`;
}

export function staleReport(installed: InstalledBridge, hosts: readonly StaleHost[]): string {
  if (hosts.length === 0) return `No live OMP host is on a bridge older than the installed ${installed.build}.\n`;
  return (
    `${hosts.length} live OMP host(s) still run a bridge older than the installed ${installed.build} ` +
    `(a host keeps the bridge it started with; this only reports, it restarts nothing):\n${hosts.map(remedy).join("\n")}\n`
  );
}

const HELLO_TIMEOUT_MS = 1_000;

type Hello = { bridgeVersion?: string; runState?: string } | null;

/** One `ipc.hello` on the host's socket: its `bridgeVersion` and `runState`; null when it does not answer in time. */
export function probeHello(socketPath: string, timeoutMs = HELLO_TIMEOUT_MS): Promise<Hello> {
  const { promise, resolve } = Promise.withResolvers<Hello>();
  const socket = createConnection(socketPath);
  let buffered = "";
  const timer = setTimeout(() => finish(null), timeoutMs);
  function finish(value: Hello): void {
    clearTimeout(timer);
    socket.destroy();
    resolve(value);
  }
  socket.on("connect", () => socket.write(`${JSON.stringify({ t: "ipc.hello", protocol: 1 })}\n`));
  socket.on("error", () => finish(null));
  socket.on("close", () => finish(null));
  socket.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      let frame: { t?: unknown; bridgeVersion?: unknown; host?: { runState?: unknown } };
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame.t !== "ipc.hello.ok") continue;
      finish({
        ...(typeof frame.bridgeVersion === "string" ? { bridgeVersion: frame.bridgeVersion } : {}),
        ...(typeof frame.host?.runState === "string" ? { runState: frame.host.runState } : {}),
      });
      return;
    }
  });
  return promise;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The live registered hosts (pid alive) whose bridge differs from `installed`; hosts probed in parallel. */
export async function liveStaleHosts(hostsDir: string, installed: InstalledBridge, probe = probeHello): Promise<StaleHost[]> {
  let names: string[];
  try {
    names = readdirSync(hostsDir);
  } catch {
    return [];
  }
  const live: HostRegistration[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(hostsDir, name), "utf8"));
    } catch {
      continue;
    }
    const parsed = HostRegistration.safeParse(raw);
    if (parsed.success && alive(parsed.data.pid)) live.push(parsed.data);
  }
  const found = await Promise.all(
    live.map(async (registration) => {
      const hello = await probe(registration.socketPath);
      return staleHost({ pid: registration.pid, startedAt: registration.startedAt, ...hello }, installed);
    }),
  );
  return found.filter((host): host is StaleHost => host !== null).sort((a, b) => a.pid - b.pid);
}

export function installedBridge(file: string): InstalledBridge {
  return { build: bridgeBuild(file), mtimeMs: statSync(file).mtimeMs };
}
