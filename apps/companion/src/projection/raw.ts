/** Canonical object guard for raw OMP values (messages, events, bus frames) whose fields stay `unknown`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** One raw OMP `AgentMessage` as the bridge forwards it (ipc-raw.ts); read defensively. */
export interface OmpMessage {
  role: string;
  [key: string]: unknown;
}
