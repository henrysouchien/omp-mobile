import { appendFileSync } from "node:fs";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/**
 * Structured one-line logs to `companion.log` and stderr. Callers pass metadata only: never tokens, pairing
 * codes, terminal bytes or transcript text.
 */
export function createLogger(opts: { file?: string; stderr?: boolean; level?: LogLevel } = {}): Logger {
  const order: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
  const min = order[opts.level ?? "info"];
  const write = (level: LogLevel, event: string, fields?: Record<string, unknown>) => {
    if (order[level] < min) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields });
    if (opts.stderr !== false) process.stderr.write(`${line}\n`);
    if (opts.file) {
      try {
        appendFileSync(opts.file, `${line}\n`, { mode: 0o600 });
      } catch {
        // Logging must never take the service down.
      }
    }
  };
  return {
    debug: (event, fields) => write("debug", event, fields),
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields),
  };
}
