#!/usr/bin/env bun
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TmuxAdapter } from "@omp-mobile/terminal";
import { parseCommand, type Flags } from "./cli-args";
import { addAllowedOrigin, addProject, ensureConfig, removeProject, saveConfig } from "./config";
import { HostRegistry } from "./hosts";
import { BRIDGE_EXTENSION_PATH } from "./launch";
import { createLogger } from "./log";
import { ompFloorProblem } from "./omp-version";
import { getPackaged, setPackaged, stableBinaryPath, type Packaged } from "./packaged";
import { pairingInstructions } from "./pair";
import { ensureDirs, resolvePaths } from "./paths";
import { buildRelease, bundledRelease, resolveCommit } from "./release";
import { DEFAULT_HOSTNAME, DEFAULT_PORT, startCompanion } from "./server";
import { installService, launchAgentPlistPath, SERVICE_LABEL, servicePath, uninstallService } from "./service";
import { installedBridge, liveStaleHosts, staleReport } from "./stale-bridge";
import { DeviceStore } from "./state/devices";
import { bunCommandRunner, tailscaleServe } from "./tailscale";

/** Values of string options; the parser has already rejected a string option given without a value. */
function stringFlag(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function portFlag(flags: Flags): number {
  const value = stringFlag(flags, "port");
  const port = value === undefined ? DEFAULT_PORT : Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port ${value}`);
  return port;
}

/** `--yes`, or a "y"/"yes" typed at the prompt. Without a terminal to answer, the answer is no. */
function confirmed(flags: Flags): boolean {
  if (flags.yes === true) return true;
  const answer = prompt("Proceed? [y/N]");
  if (answer && /^y(es)?$/i.test(answer.trim())) return true;
  process.stdout.write("Cancelled; nothing was changed.\n");
  process.exitCode = 1;
  return false;
}

async function serve(flags: Flags): Promise<void> {
  const port = portFlag(flags);
  const socketName = stringFlag(flags, "tmux-socket");
  const allowOrigin = stringFlag(flags, "allow-origin");
  if (allowOrigin !== undefined) {
    const paths = resolvePaths();
    ensureDirs(paths);
    const added = addAllowedOrigin(ensureConfig(paths.configFile), allowOrigin);
    saveConfig(paths.configFile, added.config);
    process.stdout.write(`Accepting WebSocket Origin ${added.origin} (stored in ${paths.configFile}).\n`);
  }
  const companion = await startCompanion({
    port,
    hostname: stringFlag(flags, "host") ?? DEFAULT_HOSTNAME,
    tmux: socketName ? { socketName } : undefined,
    historyDb: stringFlag(flags, "history-db"),
  });
  process.stdout.write(`omp-mobile companion listening on ${companion.url} (home ${companion.paths.home})\n`);
  const shutdown = async () => {
    await companion.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function pair(flags: Flags): void {
  const baseUrl = stringFlag(flags, "base-url") ?? `http://${DEFAULT_HOSTNAME}:${DEFAULT_PORT}`;
  if (!/^https?:\/\/[^/\s]+/.test(baseUrl)) throw new Error(`invalid --base-url ${baseUrl}`);
  const paths = resolvePaths();
  ensureDirs(paths);
  const { code, expiresAt } = new DeviceStore(paths).createPairing();
  process.stdout.write(pairingInstructions({ code, expiresAt, baseUrl, qr: flags.qr === true }));
}

async function tailscaleServeCommand(flags: Flags): Promise<void> {
  const result = await tailscaleServe({ port: portFlag(flags), run: bunCommandRunner, out: (line) => process.stdout.write(`${line}\n`) });
  if (result.exitCode !== 0) process.exit(result.exitCode);
}

function devices(): void {
  const paths = resolvePaths();
  const list = new DeviceStore(paths).list().map(({ tokenSha256: _hash, ...rest }) => rest);
  process.stdout.write(`${JSON.stringify({ devices: list }, null, 2)}\n`);
}

function revoke(deviceId: string, flags: Flags): void {
  const paths = resolvePaths();
  const store = new DeviceStore(paths);
  const device = store.get(deviceId);
  if (!device) throw new Error(`no paired device ${deviceId}`);
  if (device.revokedAt) {
    process.stdout.write(`${deviceId} was already revoked.\n`);
    return;
  }
  process.stdout.write(`Will revoke ${deviceId} ("${device.label}", paired ${device.createdAt}); it must pair again to reconnect.\n`);
  if (!confirmed(flags)) return;
  const outcome = store.revoke(deviceId);
  if (outcome === "not-found") throw new Error(`no paired device ${deviceId}`);
  if (outcome === "revoked") createLogger({ file: paths.logFile, stderr: false }).info("device.revoked", { deviceId, via: "cli" });
  process.stdout.write(outcome === "revoked" ? `Revoked ${deviceId}.\n` : `${deviceId} was already revoked.\n`);
}

async function installExtension(flags: Flags): Promise<void> {
  const packaged = getPackaged();
  const source = resolve(import.meta.dir, "../../../integrations/omp-extension/dist/omp-mobile-bridge.js");
  const target = stringFlag(flags, "target") ?? BRIDGE_EXTENSION_PATH;
  if (!packaged && !existsSync(source)) {
    throw new Error(`extension bundle not found at ${source}; build integrations/omp-extension first`);
  }
  const overwrite = existsSync(target);
  const replacing = overwrite ? " (replacing the existing file)" : "";
  process.stdout.write(packaged ? `Will write the OMP bridge built into this companion to\n  ${target}${replacing}\n` : `Will copy\n  ${source}\nto\n  ${target}${replacing}\n`);
  if (!confirmed(flags)) return;
  // OMP auto-loads every *.js here with no trust prompt: never leave the directory writable to others.
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  chmodSync(dirname(target), 0o700);
  if (packaged) {
    // Beside the target, then renamed: OMP never loads a half-written bridge.
    writeFileSync(`${target}.partial`, packaged.bridge, { mode: 0o644 });
    renameSync(`${target}.partial`, target);
  } else {
    copyFileSync(source, target);
  }
  chmodSync(target, 0o644);
  process.stdout.write(`${packaged ? "Written" : "Copied"}. Restart OMP (or start a new session) to load the bridge.\n`);
  const floor = await ompFloorProblem("omp");
  if (floor !== null) process.stdout.write(`Warning: ${floor}. The bridge stays off in an older OMP.\n`);
  // Running hosts keep the bridge they started with; name them, never restart one.
  if (resolve(target) === BRIDGE_EXTENSION_PATH) {
    const installed = installedBridge(target);
    process.stdout.write(staleReport(installed, await liveStaleHosts(resolvePaths().hostsDir, installed)));
  }
}

async function status(flags: Flags): Promise<void> {
  const paths = resolvePaths();
  ensureDirs(paths);
  const log = createLogger({ file: paths.logFile, stderr: false });
  const registry = new HostRegistry(paths.hostsDir, log);
  const socketName = stringFlag(flags, "tmux-socket") ?? ensureConfig(paths.configFile).launch.tmuxSocket ?? undefined;
  const tmux = new TmuxAdapter(socketName ? { socketName } : {});
  try {
    await registry.scan();
    const terminals = await tmux.list();
    process.stdout.write(`${JSON.stringify({ hosts: registry.list(), terminals }, null, 2)}\n`);
  } finally {
    registry.stop();
  }
}

function projects([action, cwd]: string[], flags: Flags): void {
  const paths = resolvePaths();
  ensureDirs(paths);
  const config = ensureConfig(paths.configFile);
  if (action === "add") {
    const added = addProject(config, cwd!, stringFlag(flags, "name"));
    saveConfig(paths.configFile, added.config);
    process.stdout.write(`Added project ${added.project.name} (${added.project.cwd}).\n`);
  } else if (action === "remove") {
    const removed = removeProject(config, cwd!);
    if (!removed.removed) throw new Error(`${cwd} is not a configured project`);
    saveConfig(paths.configFile, removed.config);
    process.stdout.write(`Removed project ${removed.removed.name} (${removed.removed.cwd}).\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ projects: config.projects }, null, 2)}\n`);
  }
}

function installServiceCommand(flags: Flags): void {
  const paths = resolvePaths();
  ensureDirs(paths);
  const logs = { stdoutPath: join(paths.companionDir, "service.out.log"), stderrPath: join(paths.companionDir, "service.err.log") };
  const replaces = `There is one per macOS user: a service already installed for another home is replaced.\n`;
  if (getPackaged()) {
    const binary = stableBinaryPath();
    process.stdout.write(
      `Will write ${launchAgentPlistPath()} to run ${binary} serve for OMP_MOBILE_HOME=${paths.home} and (re)start the LaunchAgent ${SERVICE_LABEL}.\n${replaces}`,
    );
    if (!confirmed(flags)) return;
    const steps = installService({ label: SERVICE_LABEL, program: [binary], ompMobileHome: paths.home, path: servicePath(), ...logs });
    process.stdout.write(`${steps.join("\n")}\n`);
    return;
  }
  const repo = stringFlag(flags, "repo") ?? resolve(import.meta.dir, "../../..");
  const rev = stringFlag(flags, "sha")!;
  const sha = resolveCommit(repo, rev);
  const releasesDir = join(paths.companionDir, "releases");
  process.stdout.write(
    `Will build the companion from ${sha} (${repo}) into ${releasesDir}/${sha.slice(0, 7)}/, write ${launchAgentPlistPath()} ` +
      `for OMP_MOBILE_HOME=${paths.home} and (re)start the LaunchAgent ${SERVICE_LABEL}.\n${replaces}`,
  );
  if (!confirmed(flags)) return;
  const release = buildRelease({ repo, rev: sha, releasesDir, bun: process.execPath });
  process.stdout.write(`Built ${release.bundle}\n`);
  const steps = installService({ label: SERVICE_LABEL, program: [process.execPath, release.bundle], ompMobileHome: paths.home, path: servicePath(), ...logs });
  process.stdout.write(`${steps.join("\n")}\n`);
}

function uninstallServiceCommand(flags: Flags): void {
  process.stdout.write(
    `Will stop the LaunchAgent ${SERVICE_LABEL} (launchctl bootout gui/${process.getuid!()}/${SERVICE_LABEL}) and delete ${launchAgentPlistPath()}.\n` +
      `There is one per macOS user, whatever OMP_MOBILE_HOME it serves.\n`,
  );
  if (!confirmed(flags)) return;
  process.stdout.write(`${uninstallService().join("\n")}\n`);
}

async function main(argv: string[]): Promise<void> {
  const parsed = parseCommand(argv, getPackaged() !== null);
  if (parsed.kind === "help") {
    process.stdout.write(`${parsed.text}\n`);
    return;
  }
  if (parsed.kind === "usage-error") {
    process.stderr.write(`${parsed.message}\n\n${parsed.text}\n`);
    process.exit(2);
  }
  const { command, positional, flags } = parsed;
  switch (command) {
    case "version":
      process.stdout.write(`omp-mobile-companion ${bundledRelease() ?? "from source"}\n`);
      return;
    case "serve":
      return serve(flags);
    case "pair":
      return pair(flags);
    case "tailscale-serve":
      return tailscaleServeCommand(flags);
    case "devices":
      return devices();
    case "revoke":
      return revoke(positional[0]!, flags);
    case "install-extension":
      return installExtension(flags);
    case "status":
      return status(flags);
    case "projects":
      return projects(positional, flags);
    case "install-service":
      return installServiceCommand(flags);
    case "uninstall-service":
      return uninstallServiceCommand(flags);
  }
}

function runMain(): void {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}

/** Entry point of a compiled binary (`scripts/build-companion.ts` generates the module that calls it). */
export function runPackaged(packaged: Packaged): void {
  setPackaged(packaged);
  runMain();
}

if (import.meta.main) runMain();
