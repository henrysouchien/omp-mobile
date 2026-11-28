import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
  HttpErrorCode,
  LaunchRequest,
  LaunchResponse,
  OmpHostSummary,
  OmpTmuxLocation,
  TerminalBridge,
  TerminalOwner,
} from "@omp-mobile/contracts";
import type { TmuxAdapter } from "@omp-mobile/terminal";
import { canonicalPath, findProject, resolveOmpProfile, type CompanionConfig } from "./config";
import type { HostRegistry, UnsupportedBridge } from "./hosts";
import type { Logger } from "./log";
import { ompFloorProblem } from "./omp-version";
import { defaultSessionsDir, isInSessionBucket } from "./sessions";

export const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;
const POLL_MS = 150;
const PANE_TAIL_LINES = 20;

const BRIDGE_FILE = "omp-mobile-bridge.js";
/** The bridge in OMP's default agent dir; `install-extension` copies it here unless given `--target`. */
export const BRIDGE_EXTENSION_PATH = join(homedir(), ".omp", "agent", "extensions", BRIDGE_FILE);

/**
 * Where a launched OMP loads the ambient bridge from, resolved like OMP resolves its agent dir
 * (packages/utils/src/dirs.ts): a profile (`--profile` in `extraArgs`, else OMP_PROFILE, else PI_PROFILE; "default" is
 * none) selects `$HOME/<PI_CONFIG_DIR or .omp>/profiles/<name>/agent` and wins over PI_CODING_AGENT_DIR; otherwise
 * PI_CODING_AGENT_DIR (relative to the launch cwd), else `$HOME/<PI_CONFIG_DIR or .omp>/agent`.
 */
export function bridgeExtensionPath(env: Readonly<Record<string, string | undefined>>, extraArgs: readonly string[], cwd: string): string {
  const profile = resolveOmpProfile(env, extraArgs);
  const configRoot = join(env.HOME || homedir(), env.PI_CONFIG_DIR || ".omp");
  const agentDir =
    profile && profile !== "default"
      ? join(configRoot, "profiles", profile, "agent")
      : env.PI_CODING_AGENT_DIR
        ? resolve(cwd, env.PI_CODING_AGENT_DIR)
        : join(configRoot, "agent");
  return join(agentDir, "extensions", BRIDGE_FILE);
}

/** A launch refusal/failure carrying the HTTP error code the route answers with. */
export class LaunchError extends Error {
  constructor(
    readonly code: HttpErrorCode,
    detail: string,
  ) {
    super(detail);
    this.name = "LaunchError";
  }
}

/** POSIX single-quote quoting for one word of the `sh -c` command tmux runs. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** OMP argv (after the executable) for a launch mode. */
export function ompLaunchArgs(cwd: string, request: Pick<LaunchRequest, "mode" | "sessionFile">, extraArgs: readonly string[]): string[] {
  const args = ["--cwd", cwd];
  if (request.mode === "continue") args.push("-c");
  if (request.mode === "resume") args.push("--resume", request.sessionFile!);
  return [...args, ...extraArgs];
}

/**
 * `value(item)` by the session id (`$N`) of `tmux`'s server each item runs in, from the item's own `tmux` location. An
 * item counts only when its socket is this server's socket, so `$N` ids of another server never match.
 */
async function bySession<I extends { readonly tmux: OmpTmuxLocation | null }, V>(
  tmux: TmuxAdapter,
  items: readonly I[],
  value: (item: I) => V,
): Promise<Map<string, V>> {
  const sessions = new Map<string, V>();
  const inTmux = items.filter((item) => item.tmux);
  if (inTmux.length === 0) return sessions;
  const socket = await tmux.socketPath();
  if (!socket) return sessions;
  const server = canonicalPath(socket);
  for (const item of inTmux) {
    if (canonicalPath(item.tmux!.socketPath) === server) sessions.set(item.tmux!.sessionId, value(item));
  }
  return sessions;
}

/** Session ids (`$N`) of `tmux`'s server that run a live OMP host. */
export function ompTerminalOwners(tmux: TmuxAdapter, hosts: readonly OmpHostSummary[]): Promise<Map<string, TerminalOwner>> {
  return bySession(tmux, hosts, (): TerminalOwner => "omp");
}

/** Session ids (`$N`) of `tmux`'s server whose OMP was skipped for its bridge's raw protocol, and which side is behind. */
export function unsupportedBridgeSessions(tmux: TmuxAdapter, bridges: readonly UnsupportedBridge[]): Promise<Map<string, TerminalBridge>> {
  return bySession(tmux, bridges, (bridge) => bridge.bridge);
}

export interface LauncherDeps {
  /** `$OMP_MOBILE_HOME`, exported to OMP so the bridge registers where this companion scans. */
  home: string;
  hosts: HostRegistry;
  /** The server launched sessions are created on (the one the companion lists terminals from). */
  tmux: TmuxAdapter;
  log: Logger;
  /** Re-read per launch so `projects add` takes effect without a restart. */
  config(): CompanionConfig;
  /**
   * Environment the launched OMP is assumed to inherit before `launch.env` (tmux passes its server's environment;
   * default: this process's). Only used to find where OMP loads the bridge for `launch.extensionCheck`.
   */
  extensionCheckEnv?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
}

/**
 * Starts OMP in a new tmux session for a configured project and waits for its bridge to register. At most one launch
 * per project cwd is in flight; a failed launch kills its tmux session.
 */
export class Launcher {
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: LauncherDeps) {}

  async launch(request: LaunchRequest): Promise<LaunchResponse> {
    const config = this.deps.config();
    const project = findProject(config, request.projectCwd);
    if (!project) throw new LaunchError("forbidden", `${request.projectCwd} is not a configured project (add it on the Mac: projects add <cwd>)`);
    if (request.mode === "resume" && !isInSessionBucket(config.sessionsDir ?? defaultSessionsDir(), project.cwd, request.sessionFile!)) {
      throw new LaunchError("forbidden", "sessionFile is not one of this project's OMP sessions");
    }
    const { launch } = config;
    if (launch.extensionCheck && !launch.extraArgs.includes("--trusted-extension")) {
      const bridge = bridgeExtensionPath({ ...(this.deps.extensionCheckEnv ?? process.env), ...launch.env }, launch.extraArgs, project.cwd);
      if (!existsSync(bridge)) {
        const install = bridge === BRIDGE_EXTENSION_PATH ? "install-extension" : `install-extension --target ${bridge}`;
        throw new LaunchError("extension-not-installed", `the OMP Mobile bridge is not installed at ${bridge}; run ${install} on the Mac`);
      }
    }
    if (this.inFlight.has(project.cwd)) throw new LaunchError("already-live", "launch in progress");
    this.inFlight.add(project.cwd);
    try {
      return await this.run(request, project, launch);
    } finally {
      this.inFlight.delete(project.cwd);
    }
  }

  private async run(request: LaunchRequest, project: { name: string; cwd: string }, launch: CompanionConfig["launch"]): Promise<LaunchResponse> {
    const { hosts, tmux, log } = this.deps;
    await hosts.scan();
    if (request.mode === "resume") {
      const sessionFile = request.sessionFile!;
      if (!existsSync(sessionFile)) throw new LaunchError("not-found", `session file ${sessionFile} does not exist`);
      const owner = hosts.list().find((h) => h.sessionFile && canonicalPath(h.sessionFile) === canonicalPath(sessionFile));
      if (owner) throw new LaunchError("already-live", `session is already open in OMP pid ${owner.pid}`);
    }
    const before = new Set(hosts.list().map((h) => h.hostGeneration));

    const omp = isAbsolute(launch.ompPath) ? launch.ompPath : (Bun.which(launch.ompPath) ?? launch.ompPath);
    const argv = [omp, ...ompLaunchArgs(project.cwd, request, launch.extraArgs)];
    // `exec`: the pane's process is OMP itself, so the session closes when OMP exits (no shell left behind).
    const command = `exec ${argv.map(shellQuote).join(" ")}`;
    const name = await this.sessionName(request.name, project.name);
    const launchedAt = Date.now();
    const created = await tmux.createCommandSession({
      name,
      cwd: project.cwd,
      command,
      cols: 120,
      rows: 40,
      env: { ...launch.env, OMP_MOBILE_HOME: this.deps.home },
      // Keeps a failed OMP's last output readable for the 504 detail; turned off once the bridge registers.
      remainOnExit: true,
    });
    const { summary, paneId, panePid } = created;
    log.info("launch.started", { cwd: project.cwd, mode: request.mode, terminalId: summary.terminalId, name, panePid });

    const projectCwd = canonicalPath(project.cwd);
    const socket = await tmux.socketPath();
    const server = socket ? canonicalPath(socket) : null;
    const deadline = launchedAt + (this.deps.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS);
    let failure: string | null = null;
    for (;;) {
      await hosts.scan();
      const host = hosts.list().find(
        (h) =>
          !before.has(h.hostGeneration) &&
          ((h.tmux !== null && h.tmux.paneId === paneId && server !== null && canonicalPath(h.tmux.socketPath) === server) ||
            h.pid === panePid ||
            (canonicalPath(h.cwd) === projectCwd && Date.parse(h.startedAt) >= launchedAt)),
      );
      if (host) {
        await tmux.setRemainOnExit(paneId, false);
        log.info("launch.registered", { hostGeneration: host.hostGeneration, pid: host.pid, terminalId: summary.terminalId });
        return { host, terminal: { terminalId: summary.terminalId, generation: summary.generation, name: summary.name } };
      }
      const state = await tmux.paneState(paneId);
      if (!state) {
        failure = "the tmux session closed before the OMP bridge registered";
        break;
      }
      if (state.dead) {
        failure = `OMP exited${state.exitStatus === null ? "" : ` with status ${state.exitStatus}`} before the bridge registered`;
        break;
      }
      if (Date.now() >= deadline) {
        failure = `the OMP bridge did not register within ${Math.round((deadline - launchedAt) / 1000)}s`;
        break;
      }
      await Bun.sleep(POLL_MS);
    }
    const tail = await tmux.capturePane(paneId, PANE_TAIL_LINES);
    await tmux.killSession(summary.terminalId);
    // The bridge stays off in an OMP below the supported floor: say so first, the timeout is only its symptom.
    const floor = await ompFloorProblem(omp);
    if (floor !== null) failure = `${floor} (${failure})`;
    log.warn("launch.failed", { cwd: project.cwd, terminalId: summary.terminalId, reason: failure });
    throw new LaunchError("launch-timeout", tail.length > 0 ? `${failure}; last pane lines:\n${tail.join("\n")}` : failure);
  }

  /** `request.name` (sanitized) or the first free `omp-<project>-<n>`. */
  private async sessionName(requested: string | undefined, projectName: string): Promise<string> {
    const slug = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (requested !== undefined) {
      const name = slug(requested).slice(0, 64);
      if (!name) throw new LaunchError("invalid-request", "name has no usable characters ([A-Za-z0-9_-])");
      return name;
    }
    const base = `omp-${slug(projectName).slice(0, 40) || "project"}`;
    const taken = new Set((await this.deps.tmux.list()).map((t) => t.name));
    let n = 1;
    while (taken.has(`${base}-${n}`)) n++;
    return `${base}-${n}`;
  }
}
