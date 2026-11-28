import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import {
  CompanionRoutes,
  HostModelsResponse,
  HostSnapshotResponse,
  HostsResponse,
  HttpErrorStatus,
  LaunchRequest,
  LaunchResponse,
  PairRequest,
  ProjectSessionsResponse,
  OmpSubagentTranscriptRoot,
  OmpSubagentTranscriptListResponse,
  TerminalCreate,
  TerminalTerminate,
  parseWith,
  UsageResponse,
  type HttpErrorCode,
  type MeResponse,
  type PairResponse,
  type ProjectsResponse,
  type RevokeResponse,
  type TerminalsResponse,
  type TerminateResponse,
} from "@omp-mobile/contracts";
import { TerminalError, TmuxAdapter, type TmuxAdapterOptions } from "@omp-mobile/terminal";
import type { Server } from "bun";
import type { z } from "zod";
import { canonicalPath, ConfigError, ensureConfig, findProject, loadConfig, normalizeOrigin, type CompanionConfig } from "./config";
import { HostRegistry, type HostSnapshotResult } from "./hosts";
import { FileReadError, readWorkspaceFile } from "./files";
import { WorkspaceIndex, listWorkspaceEntries } from "./files-list";
import { LaunchError, Launcher, ompTerminalOwners, unsupportedBridgeSessions } from "./launch";
import { createLogger, type Logger, type LogLevel } from "./log";
import { ensureDirs, resolvePaths, type CompanionPaths } from "./paths";
import { defaultSessionsDir, isInSessionBucket, listSavedSessions } from "./sessions";
import { defaultHistoryDb, RecapRepository } from "./recaps";
import { createRefusalLog } from "./refusals";
import { bundledRelease } from "./release";
import { SubagentTranscripts, SubagentTranscriptError, type SubagentLocalFileLease } from "./subagent-transcripts";
import { DeviceStore, type AuthFailure, type DeviceRecord } from "./state/devices";
import { UsageAdapter, UsageError, type UsageCommandRunner } from "./usage";
import { WS_CLOSE, WsSession, type CompanionContext, type SocketData } from "./ws";

export const DEFAULT_PORT = 47831;
export const DEFAULT_HOSTNAME = "127.0.0.1";
const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "localhost"];
/** Largest accepted WebSocket frame: a maximal `terminal.input` (1.4 MB of base64) plus its envelope. */
const MAX_WS_PAYLOAD = 2 * 1024 * 1024;
/** Bun drops sends beyond this; terminal output pauses far earlier (1 MiB), so this is only a safety net. */
const WS_BACKPRESSURE_LIMIT = 16 * 1024 * 1024;

export interface CompanionOptions {
  /** `$OMP_MOBILE_HOME`; defaults to the env var or `~/.omp-mobile`. */
  home?: string;
  port?: number;
  /** Loopback only; physical devices reach the companion through Tailscale Serve. */
  hostname?: string;
  /** tmux server for terminals and launches; `socketName` defaults to config `launch.tmuxSocket` (null = default server). */
  tmux?: TmuxAdapterOptions;
  /** Longest wait for a launched OMP's bridge to register (default 20 s). */
  launchTimeoutMs?: number;
  /**
   * Environment a launched OMP is assumed to inherit before `launch.env` (default: this process's). Only decides where
   * `launch.extensionCheck` looks for the bridge; tests point HOME away from the real `~/.omp`.
   */
  extensionCheckEnv?: Readonly<Record<string, string | undefined>>;
  /** Argv-only usage subprocess seam; does not affect launching sessions or terminal processes. */
  usageRunner?: UsageCommandRunner;
  /** Inherited usage environment override for isolated tests; production inherits process.env. */
  usageEnv?: Readonly<Record<string, string | undefined>>;
  /** Trusted read-only OMP history DB; defaults to OMP_MOBILE_HISTORY_DB or ~/.omp/agent/history.db. */
  historyDb?: string;
  scanIntervalMs?: number;
  revocationPollMs?: number;
  logLevel?: LogLevel;
  logToStderr?: boolean;
}

export interface Companion {
  url: string;
  port: number;
  paths: CompanionPaths;
  devices: DeviceStore;
  hosts: HostRegistry;
  tmux: TmuxAdapter;
  launcher: Launcher;
  stop(): Promise<void>;
}

class HttpFailure extends Error {
  constructor(
    readonly code: HttpErrorCode,
    detail: string,
    /** `HttpError.error.reason`, where the route defines one. */
    readonly reason: string | null = null,
  ) {
    super(detail);
  }
}

/**
 * The commit this companion runs from: the release SHA baked into an installed bundle (`release.ts`), or, for a dev
 * run from source, `git rev-parse --short HEAD` of its checkout with `+dirty` when tracked files differ; null outside
 * a git checkout. Logged at start so a log names the code that wrote it.
 */
function companionBuild(): string | null {
  const release = bundledRelease();
  if (release !== null) return release;
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", import.meta.dir, ...args], { stdout: "pipe", stderr: "ignore" });
  const head = git("rev-parse", "--short", "HEAD");
  if (head.exitCode !== 0) return null;
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  return `${head.stdout.toString().trim()}${dirty.exitCode === 0 && dirty.stdout.length > 0 ? "+dirty" : ""}`;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function errorResponse(code: HttpErrorCode, detail: string, reason: string | null = null): Response {
  return json({ error: reason === null ? { code, detail } : { code, detail, reason } }, HttpErrorStatus[code]);
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

async function readBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new HttpFailure("invalid-request", "body must be JSON");
  }
}

/** Whether an `Origin` header names the host the request was addressed to (the Host header, port included). */
function isSameOrigin(origin: string, host: string | null): boolean {
  if (!host) return false;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && url.host === host.toLowerCase();
  } catch {
    return false;
  }
}

function terminalFailure(error: unknown): HttpFailure {
  if (error instanceof TerminalError) {
    if (error.code === "stale-generation") return new HttpFailure("stale-generation", error.message);
    if (error.code === "not-found") return new HttpFailure("not-found", error.message);
    if (error.code === "invalid-request") return new HttpFailure("invalid-request", error.message);
  }
  return new HttpFailure("internal", "tmux command failed");
}

export async function startCompanion(options: CompanionOptions = {}): Promise<Companion> {
  const hostnameOpt = options.hostname ?? DEFAULT_HOSTNAME;
  if (!LOOPBACK_HOSTS.includes(hostnameOpt)) {
    throw new Error(`refusing to bind ${hostnameOpt}: the companion listens on loopback only (use Tailscale Serve for devices)`);
  }
  const paths = resolvePaths(options.home);
  ensureDirs(paths);
  const log: Logger = createLogger({ file: paths.logFile, stderr: options.logToStderr ?? true, level: options.logLevel });
  const devices = new DeviceStore(paths);
  const recaps = new RecapRepository(options.historyDb ?? defaultHistoryDb(), log);
  const hosts = new HostRegistry(paths.hostsDir, log, { recaps });
  const wire = hosts.wire;
  const startupConfig = ensureConfig(paths.configFile);
  const tmuxSocket = options.tmux?.socketName ?? startupConfig.launch.tmuxSocket ?? undefined;
  const tmux = new TmuxAdapter({ ...options.tmux, socketName: tmuxSocket });
  const readConfig = (): CompanionConfig => {
    try {
      return loadConfig(paths.configFile);
    } catch (error) {
      if (error instanceof ConfigError) throw new HttpFailure("internal", error.message);
      throw error;
    }
  };
  const launcher = new Launcher({
    home: paths.home,
    hosts,
    tmux,
    log,
    config: readConfig,
    extensionCheckEnv: options.extensionCheckEnv,
    timeoutMs: options.launchTimeoutMs,
  });
  const usage = new UsageAdapter({ config: readConfig, runner: options.usageRunner, env: options.usageEnv });
  const machineId = hostname();
  const sessions = new Set<WsSession>();
  const terminated: string[] = [];
  const workspaceIndex = new WorkspaceIndex();
  const subagentTranscripts = new SubagentTranscripts({
    sessionsDir: () => readConfig().sessionsDir ?? defaultSessionsDir(),
    roots: () => [...readConfig().projects.map((project) => project.cwd), ...hosts.list().map((host) => host.cwd)],
    hosts: () => hosts.list(),
    agents: (generation) => hosts.agents(generation),
  });

  const refusals = createRefusalLog(log);

  const ctx: CompanionContext = {
    log,
    wire,
    devices,
    hosts,
    subagentTranscripts,
    tmux,
    sessions,
    awaitingHello: new Set(),
    refusals,
    sessionsDir: () => readConfig().sessionsDir ?? defaultSessionsDir(),
    async terminateTerminal(terminalId, generation) {
      terminated.push(generation);
      if (terminated.length > 256) terminated.shift();
      try {
        await tmux.terminate(terminalId, generation);
      } catch (error) {
        terminated.splice(terminated.lastIndexOf(generation), 1);
        throw error;
      }
      log.info("terminal.terminated", { terminalId });
    },
    wasTerminated: (generation) => terminated.includes(generation),
    listTerminals: async () => {
      const [terminals, bridges] = await Promise.all([
        ompTerminalOwners(tmux, hosts.list()).then((owners) => tmux.list(owners)),
        unsupportedBridgeSessions(tmux, hosts.unsupportedBridges()),
      ]);
      // An OMP skipped for its bridge's raw protocol is not listed as a host: its session says why.
      return terminals.map((terminal) => {
        const bridge = bridges.get(terminal.terminalId);
        return bridge ? { ...terminal, bridge } : terminal;
      });
    },
    getTerminal: async (terminalId) => tmux.get(terminalId, await ompTerminalOwners(tmux, hosts.list())),
  };

  const closeDeviceSockets = (deviceId: string) => {
    for (const session of [...sessions]) {
      if (session.device?.deviceId === deviceId) session.fail("revoked", "device revoked", WS_CLOSE.revoked);
    }
  };

  /** Logs why a token was refused, then fails the request with its 401. */
  const refuse = (route: string, token: string | null, auth: AuthFailure): never => {
    if (auth.code === "revoked") {
      refusals.record({ reason: "revoked", route, deviceId: auth.deviceId });
      throw new HttpFailure("revoked", "device revoked");
    }
    refusals.record({ reason: token === null ? "no-token" : "unknown-token", route, deviceId: null });
    throw new HttpFailure("unauthenticated", "missing or invalid bearer token");
  };

  const authenticate = (req: Request): DeviceRecord => {
    const token = bearerToken(req);
    const auth = devices.authenticate(token);
    if (!auth.ok) return refuse(new URL(req.url).pathname, token, auth);
    return auth.device;
  };

  /** An OMP-derived HTTP body through the wire guard: sent as is or repaired; unrepairable is a 500 the app words, never an invalid body. */
  const wireJson = (schema: z.ZodType, body: unknown, source: string, hostGeneration: string | null = null): Response => {
    const encoded = wire.encode(schema, body, { source, hostGeneration });
    if (!encoded) throw new HttpFailure("internal", "the companion could not encode this response for the phone");
    return new Response(encoded.text, { headers: { "content-type": "application/json" } });
  };

  const requireTerminal = (device: DeviceRecord) => {
    if (!device.terminalAllowed) throw new HttpFailure("forbidden", "terminal permission is not granted to this device");
  };

  const route = async (req: Request, server: Server<SocketData>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (path === CompanionRoutes.socket) {
      // Browsers attach their page's Origin to cross-site upgrades; native clients send none or the socket's own origin.
      // `allowedOrigins` covers proxies that rewrite Host (Tailscale Serve preserves it).
      const origin = req.headers.get("origin");
      if (origin !== null && !isSameOrigin(origin, req.headers.get("host")) && !readConfig().allowedOrigins.includes(normalizeOrigin(origin) ?? "")) {
        log.warn("ws.origin-rejected", { origin, host: req.headers.get("host") });
        throw new HttpFailure("forbidden", "cross-origin WebSocket upgrades are refused (see `serve --allow-origin`)");
      }
      const token = bearerToken(req);
      let upgradeDeviceId: string | null = null;
      if (token) {
        const auth = devices.authenticate(token);
        if (!auth.ok) return refuse(path, token, auth);
        upgradeDeviceId = auth.device.deviceId;
      }
      const data: SocketData = { connectionId: `conn_${randomUUID()}`, upgradeDeviceId, session: null };
      if (server.upgrade(req, { data })) return undefined;
      throw new HttpFailure("invalid-request", "expected a WebSocket upgrade");
    }

    if (path === CompanionRoutes.pair && method === "POST") {
      const parsed = parseWith(PairRequest, await readBody(req));
      if (!parsed.ok) throw new HttpFailure("invalid-request", parsed.error);
      const redeemed = devices.redeemPairing(parsed.message.code, parsed.message.deviceName);
      if (!redeemed.ok) {
        log.warn("pair.rejected", { reason: redeemed.reason });
        throw new HttpFailure("unauthenticated", "invalid or expired pairing code");
      }
      log.info("pair.accepted", { deviceId: redeemed.device.deviceId });
      const body: PairResponse = {
        deviceId: redeemed.device.deviceId,
        token: redeemed.token,
        companion: { protocol: 1, hostId: machineId },
      };
      return json(body);
    }

    const device = authenticate(req);

    if (path === CompanionRoutes.usage && method === "GET") {
      // Bun's default idle deadline is shorter than the bounded CLI read. Keep only this request alive
      // long enough to deliver its 30-second usage-timeout response (plus kill/reap/encoding slack).
      server.timeout(req, 40);
      try {
        return wireJson(UsageResponse, await usage.read(), "usage.read");
      } catch (error) {
        if (error instanceof UsageError) throw new HttpFailure(error.code, error.message, error.reason);
        throw new HttpFailure("internal", "The companion could not read provider usage", "invalid-output");
      }
    }

    if (path === CompanionRoutes.me && method === "GET") {
      const body: MeResponse = {
        deviceId: device.deviceId,
        label: device.label,
        grants: { ompObserve: true, terminal: device.terminalAllowed },
        protocol: 1,
      };
      return json(body);
    }

    const revokeMatch = path.match(/^\/v1\/devices\/([^/]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      const target = decodeURIComponent(revokeMatch[1]!);
      if (target !== device.deviceId) throw new HttpFailure("forbidden", "a device can only revoke itself; use the Mac CLI for others");
      devices.revoke(target);
      log.info("device.revoked", { deviceId: target, via: "http" });
      closeDeviceSockets(target);
      const body: RevokeResponse = { revoked: true };
      return json(body);
    }

    if (path === CompanionRoutes.projects && method === "GET") {
      const config = readConfig();
      await hosts.scan();
      const live = hosts.list().map((h) => canonicalPath(h.cwd));
      const body: ProjectsResponse = {
        projects: config.projects.map((p) => ({ name: p.name, cwd: p.cwd, liveHosts: live.filter((cwd) => cwd === canonicalPath(p.cwd)).length })),
      };
      return json(body);
    }

    if (path === "/v1/projects/sessions" && method === "GET") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd || !cwd.startsWith("/")) throw new HttpFailure("invalid-request", "cwd query parameter (absolute path) is required");
      const config = readConfig();
      const project = findProject(config, cwd);
      if (!project) throw new HttpFailure("forbidden", "cwd is not a configured project");
      await hosts.scan();
      const liveSessionFiles = new Set(hosts.list().flatMap((h) => (h.sessionFile ? [h.sessionFile] : [])));
      const body: ProjectSessionsResponse = {
        sessions: listSavedSessions({ sessionsDir: config.sessionsDir ?? defaultSessionsDir(), cwd: project.cwd, liveSessionFiles, recaps }),
      };
      return wireJson(ProjectSessionsResponse, body, "GET /v1/projects/sessions");
    }

    if (path === CompanionRoutes.hostLaunch && method === "POST") {
      const parsed = parseWith(LaunchRequest, await readBody(req));
      if (!parsed.ok) throw new HttpFailure("invalid-request", parsed.error);
      try {
        const body = await launcher.launch(parsed.message);
        log.info("host.launched", { deviceId: device.deviceId, mode: parsed.message.mode, hostGeneration: body.host.hostGeneration });
        return wireJson(LaunchResponse, body, "POST /v1/hosts/launch", body.host.hostGeneration);
      } catch (error) {
        if (error instanceof LaunchError) throw new HttpFailure(error.code, error.message);
        if (error instanceof TerminalError) throw terminalFailure(error);
        throw error;
      }
    }

    if (path === CompanionRoutes.hosts && method === "GET") {
      await hosts.scan();
      const body: HostsResponse = { hosts: hosts.list() };
      return wireJson(HostsResponse, body, "GET /v1/hosts");
    }

    const snapshotMatch = path.match(/^\/v1\/hosts\/([^/]+)\/snapshot$/);
    if (snapshotMatch && method === "GET") {
      const generation = decodeURIComponent(snapshotMatch[1]!);
      if (!hosts.get(generation)) await hosts.scan();
      const listed = hosts.get(generation);
      if (!listed) throw new HttpFailure("not-found", "no live host with this generation");
      let result: HostSnapshotResult | null;
      try {
        result = await hosts.snapshot(generation);
      } catch {
        throw new HttpFailure("host-unavailable", "the OMP bridge did not answer");
      }
      if (!result) throw new HttpFailure("not-found", "no live host with this generation");
      const body: HostSnapshotResponse = {
        snapshot: result.snapshot,
        cursor: { scope: "omp.observation", generation, position: String(result.seq), retention: "host-snapshot-plus-deltas" },
      };
      return wireJson(HostSnapshotResponse, body, "GET /v1/hosts/:hostGeneration/snapshot", generation);
    }

    const modelsMatch = path.match(/^\/v1\/hosts\/([^/]+)\/models$/);
    if (modelsMatch && method === "GET") {
      const generation = decodeURIComponent(modelsMatch[1]!);
      if (!hosts.get(generation)) await hosts.scan();
      const models = hosts.models(generation);
      if (!models) throw new HttpFailure("not-found", "no live host with this generation");
      const body: HostModelsResponse = { models };
      return wireJson(HostModelsResponse, body, "GET /v1/hosts/:hostGeneration/models", generation);
    }

    if (path === CompanionRoutes.terminals && method === "GET") {
      requireTerminal(device);
      let terminals: TerminalsResponse["terminals"];
      try {
        terminals = await ctx.listTerminals();
      } catch (error) {
        throw terminalFailure(error);
      }
      const body: TerminalsResponse = { terminals };
      return json(body);
    }

    if (path === CompanionRoutes.terminals && method === "POST") {
      requireTerminal(device);
      const parsed = parseWith(TerminalCreate, await readBody(req));
      if (!parsed.ok) throw new HttpFailure("invalid-request", parsed.error);
      try {
        const summary = await tmux.create({
          name: parsed.message.name,
          cols: parsed.message.grid?.cols,
          rows: parsed.message.grid?.rows,
        });
        log.info("terminal.created", { terminalId: summary.terminalId, deviceId: device.deviceId });
        return json(summary);
      } catch (error) {
        throw terminalFailure(error);
      }
    }

    const terminateMatch = path.match(/^\/v1\/terminals\/([^/]+)\/terminate$/);
    if (terminateMatch && method === "POST") {
      requireTerminal(device);
      const terminalId = decodeURIComponent(terminateMatch[1]!);
      const parsed = parseWith(TerminalTerminate, await readBody(req));
      if (!parsed.ok) throw new HttpFailure("invalid-request", `terminate requires confirm:true and the terminal generation (${parsed.error})`);
      if (parsed.message.terminalId !== terminalId) throw new HttpFailure("invalid-request", "body terminalId does not match the route");
      try {
        await ctx.terminateTerminal(terminalId, parsed.message.generation);
      } catch (error) {
        throw terminalFailure(error);
      }
      const body: TerminateResponse = { ok: true };
      return json(body);
    }

    if (path === "/v1/subagent-transcripts" && method === "GET") {
      const parsed = parseWith(OmpSubagentTranscriptRoot, {
        cwd: url.searchParams.get("cwd"),
        rootSessionFile: url.searchParams.get("rootSessionFile"),
        rootLogicalSessionId: url.searchParams.get("rootLogicalSessionId"),
      });
      if (!parsed.ok) throw new HttpFailure("invalid-request", parsed.error);
      await hosts.scan();
      try {
        const body = await subagentTranscripts.list(parsed.message);
        return wireJson(OmpSubagentTranscriptListResponse, body, "GET /v1/subagent-transcripts");
      } catch (error) {
        if (!(error instanceof SubagentTranscriptError)) throw error;
        const code = error.code === "forbidden" ? "forbidden" : error.code === "not-found" ? "not-found" : error.code === "stale-root" ? "stale-generation" : "internal";
        throw new HttpFailure(code, error.message, error.code);
      }
    }

    if (path === "/v1/files" && method === "GET") {
      const root = url.searchParams.get("root");
      const filePath = url.searchParams.get("path");
      if (!root || !filePath) throw new HttpFailure("invalid-request", "root and path query parameters are required");
      const config = readConfig();
      await hosts.scan();
      const live = hosts.list();
      const roots = [...config.projects.map((p) => p.cwd), ...live.map((h) => h.cwd)];
      const sessionsDir = config.sessionsDir ?? defaultSessionsDir();
      const liveSessionFiles = new Set(live.flatMap((h) => (h.sessionFile ? [canonicalPath(h.sessionFile)] : [])));
      const sessionFile = url.searchParams.get("session");
      let localContext: SubagentLocalFileLease | null = null;
      try {
        if (sessionFile && filePath.startsWith("local://")) localContext = await subagentTranscripts.localSession(sessionFile);
        const body = await readWorkspaceFile({
          roots,
          root,
          path: filePath,
          home: homedir(),
          session: sessionFile,
          localContext: localContext ?? undefined,
          isKnownSession: (file) => liveSessionFiles.has(canonicalPath(file)) || roots.some((cwd) => isInSessionBucket(sessionsDir, cwd, file)),
        });
        log.info("files.read", { deviceId: device.deviceId, outcome: body.content.kind === "text" && body.content.truncated ? "truncated" : body.content.kind, bytes: body.size });
        return json(body);
      } catch (error) {
        if (!(error instanceof FileReadError)) throw error;
        log.info("files.read", { deviceId: device.deviceId, outcome: error.outcome, bytes: null });
        throw new HttpFailure(error.code, error.message, error.reason);
      } finally {
        await localContext?.close();
      }
    }

    if (path === "/v1/files/list" && method === "GET") {
      const root = url.searchParams.get("root");
      const query = url.searchParams.get("query");
      if (!root || query === null) throw new HttpFailure("invalid-request", "root and query query parameters are required");
      const config = readConfig();
      await hosts.scan();
      const roots = [...config.projects.map((p) => p.cwd), ...hosts.list().map((h) => h.cwd)];
      // Route time and whether the root's walk ran or was reused; still no root, query or paths.
      const started = performance.now();
      const timing = { walk: null as "cold" | "cached" | null };
      try {
        const body = await listWorkspaceEntries({ roots, root, query, home: homedir(), index: workspaceIndex, onWalk: (walk) => (timing.walk = walk) });
        const ms = Math.round((performance.now() - started) * 10) / 10;
        log.info("files.list", { deviceId: device.deviceId, outcome: body.truncated ? "truncated" : "ok", count: body.entries.length, ms, walk: timing.walk });
        return json(body);
      } catch (error) {
        if (!(error instanceof FileReadError)) throw error;
        const ms = Math.round((performance.now() - started) * 10) / 10;
        log.info("files.list", { deviceId: device.deviceId, outcome: error.outcome, count: null, ms, walk: timing.walk });
        throw new HttpFailure(error.code, error.message, error.reason);
      }
    }

    throw new HttpFailure("not-found", `no route for ${method} ${path}`);
  };

  const server = Bun.serve({
    hostname: hostnameOpt,
    port: options.port ?? DEFAULT_PORT,
    async fetch(req, srv) {
      let response: Response | undefined;
      try {
        response = await route(req, srv);
      } catch (error) {
        if (error instanceof HttpFailure) response = errorResponse(error.code, error.message, error.reason);
        else {
          log.error("http.failed", { path: new URL(req.url).pathname, error: String(error) });
          response = errorResponse("internal", "internal error");
        }
      }
      if (response && new URL(req.url).pathname === CompanionRoutes.usage) response.headers.set("Cache-Control", "no-store");
      return response;
    },
    websocket: {
      data: {} as SocketData,
      maxPayloadLength: MAX_WS_PAYLOAD,
      backpressureLimit: WS_BACKPRESSURE_LIMIT,
      open(ws) {
        ws.data.session = new WsSession(ws, ctx);
      },
      async message(ws, message) {
        await ws.data.session?.onMessage(message);
      },
      drain(ws) {
        ws.data.session?.onDrain();
      },
      close(ws) {
        ws.data.session?.dispose();
      },
    },
  });

  hosts.start(options.scanIntervalMs ?? 2000);
  // devices.json may be edited by the CLI (`revoke`): close revoked devices' sockets promptly. `get` reloads the
  // file when it changed on disk, so this also covers revocations made by another process.
  const revocationTimer = setInterval(() => {
    for (const session of [...sessions]) {
      const id = session.device?.deviceId;
      if (!id) continue;
      const record = devices.get(id);
      if (!record || record.revokedAt) closeDeviceSockets(id);
    }
  }, options.revocationPollMs ?? 1000);

  const port = server.port ?? options.port ?? DEFAULT_PORT;
  const url = `http://${hostnameOpt.includes(":") ? `[${hostnameOpt}]` : hostnameOpt}:${port}`;
  log.info("companion.listening", { url, home: paths.home, tmuxSocket: tmuxSocket ?? "default", build: companionBuild() });

  return {
    url,
    port,
    paths,
    devices,
    hosts,
    tmux,
    launcher,
    async stop() {
      clearInterval(revocationTimer);
      await usage.dispose();
      for (const session of [...sessions]) session.dispose();
      subagentTranscripts.dispose();
      hosts.stop();
      recaps.close();
      // Bun 1.3.x never resolves stop() once the server itself closed a WebSocket (fixed in 1.4.0,
      // https://github.com/gurenjs/guren/pull/1046); the listener closes synchronously, so bound the wait.
      await Promise.race([server.stop(true), Bun.sleep(250)]);
      log.info("companion.stopped", {});
    },
  };
}
