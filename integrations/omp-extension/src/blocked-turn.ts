import type { BlockedSince } from "@omp-mobile/contracts";
import { isRecord } from "./guards";

/** Which kind of barrier a tool call is; decided once, from its tool identity and arguments, at `tool_execution_start`. */
export type BlockedKind = BlockedSince["kind"];

/**
 * The barrier kind of a tool call (README "Blocked turns"), or null when it is not one: `wait` (and the legacy `hub`
 * with `op: "wait"`) and a `task` call. Never read from prompt or activity text.
 */
export function blockedKind(tool: string, args: unknown): BlockedKind | null {
  if (tool === "wait") return "wait";
  if (tool === "hub") return isRecord(args) && args.op === "wait" ? "wait" : null;
  if (tool === "task") return "task";
  return null;
}
