import { realpathSync } from "node:fs";
import { basename } from "node:path";

/**
 * What a compiled companion binary carries (`scripts/build-companion.ts`): its version and the bridge bundle it was
 * built with, so it needs no checkout, no Bun and no `bun install` on the Mac it runs on.
 */
export interface Packaged {
  /** `<package version>+<short commit>`, e.g. `0.1.0+e2323ad`. */
  version: string;
  /** The text of `omp-mobile-bridge.js`, written out by `install-extension`. */
  bridge: string;
}

let packaged: Packaged | null = null;

/** Called once by the binary's entry point before any command runs. */
export function setPackaged(value: Packaged): void {
  packaged = value;
}

/** Null when running from source or from an `install-service --sha` bundle. */
export function getPackaged(): Packaged | null {
  return packaged;
}

/**
 * The path a LaunchAgent should run for this binary. A package manager installs the real file under a versioned
 * directory that an upgrade deletes, and keeps a stable link to it on `PATH`: when the name on `PATH` leads to this
 * binary, that link is the path that survives upgrades. Otherwise the binary's own path.
 */
export function stableBinaryPath(execPath: string = process.execPath, which: (name: string) => string | null = Bun.which): string {
  const onPath = which(basename(execPath));
  try {
    if (onPath !== null && realpathSync(onPath) === realpathSync(execPath)) return onPath;
  } catch {
    // A dangling link or an unreadable path: fall through to the binary itself.
  }
  return execPath;
}
