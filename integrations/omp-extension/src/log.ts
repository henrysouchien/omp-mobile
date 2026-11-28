import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Per-process cap: a failure loop must not fill the disk; one marker line is written when it is reached. */
export const BRIDGE_LOG_MAX_BYTES = 1024 * 1024;

export interface HostLogger {
  warn(message: string, detail?: unknown): void;
}

export interface BridgeLog extends HostLogger {
  /** `$OMP_MOBILE_HOME/hosts/bridge-<pid>.log`. */
  readonly path: string;
}

function formatDetail(detail: unknown): string {
  if (detail === undefined) return "";
  if (typeof detail === "string") return ` ${detail}`;
  if (detail instanceof Error) return ` ${detail.stack ?? String(detail)}`;
  try {
    return ` ${JSON.stringify(detail)}`;
  } catch {
    return ` ${String(detail)}`;
  }
}

/**
 * Append-only diagnostics for the bridge, created on first write. Never throws: when the home is not
 * writable the line goes to `fallback` (OMP's own logger when present, else stderr — stderr shares the TUI's
 * terminal, so it is the last resort).
 */
export function createBridgeLog(home: string, fallback?: (line: string) => void): BridgeLog {
  const dir = join(home, "hosts");
  const path = join(dir, `bridge-${process.pid}.log`);
  let written = 0;
  let capped = false;
  const toFallback = (line: string) => {
    try {
      if (fallback) fallback(line.trimEnd());
      else process.stderr.write(`omp-mobile-bridge: ${line}`);
    } catch {
      // Nowhere left to report; the bridge must still not throw into OMP.
    }
  };
  return {
    path,
    warn(message, detail) {
      if (capped) return;
      let line = `${new Date().toISOString()} ${message}${formatDetail(detail)}\n`;
      if (written + Buffer.byteLength(line) > BRIDGE_LOG_MAX_BYTES) {
        capped = true;
        line = `${new Date().toISOString()} log cap of ${BRIDGE_LOG_MAX_BYTES} bytes reached; further lines dropped\n`;
      }
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        appendFileSync(path, line, { mode: 0o600 });
        written += Buffer.byteLength(line);
      } catch {
        toFallback(line);
      }
    },
  };
}
