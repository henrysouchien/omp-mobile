/** Canonical object guard for values handed to us by OMP (messages, hook events), whose fields stay `unknown`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
