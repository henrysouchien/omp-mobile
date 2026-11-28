import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CompanionPaths {
  home: string;
  hostsDir: string;
  companionDir: string;
  devicesFile: string;
  pairingFile: string;
  logFile: string;
  /** Projects and launch settings (src/config.ts). */
  configFile: string;
}

/** `$OMP_MOBILE_HOME` (default `~/.omp-mobile`) and its fixed layout (docs/PROTOCOL.md). */
export function resolvePaths(home = process.env.OMP_MOBILE_HOME || join(homedir(), ".omp-mobile")): CompanionPaths {
  const companionDir = join(home, "companion");
  return {
    home,
    hostsDir: join(home, "hosts"),
    companionDir,
    devicesFile: join(companionDir, "devices.json"),
    pairingFile: join(companionDir, "pairing.json"),
    logFile: join(companionDir, "companion.log"),
    configFile: join(companionDir, "config.json"),
  };
}

/** Creates the owner-only directory tree. */
export function ensureDirs(paths: CompanionPaths): void {
  for (const dir of [paths.home, paths.hostsDir, paths.companionDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}
