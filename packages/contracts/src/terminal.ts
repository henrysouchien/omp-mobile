import { z } from "zod";
import { ClientOperationId, IsoTimestamp, Scope } from "./identity";

/** A tmux session handle; not an agent or conversation id. */
export const TerminalId = z.string().min(1);
/** Session/pane generation: writes addressed to an old generation are rejected, never retargeted. */
export const TerminalGeneration = z.string().min(1);

/** Largest accepted `terminal.input` payload, in base64 characters (1 MiB decoded). */
export const TerminalInputMaxBase64 = 1_398_104;

/** Non-empty standard base64 (with padding) carrying raw terminal bytes. */
export const TerminalBytes = z.base64().min(1);

export const Grid = z.strictObject({
  cols: z.number().int().min(2).max(1000),
  rows: z.number().int().min(1).max(500),
});
export type Grid = z.infer<typeof Grid>;

export const TerminalStatus = z.enum([
  "discovered",
  "creating",
  "attached",
  "detached",
  "exited",
  "terminated",
  "unavailable",
]);
export type TerminalStatus = z.infer<typeof TerminalStatus>;

export const TerminalOwner = z.enum(["companion", "external", "omp", "unknown"]);
export type TerminalOwner = z.infer<typeof TerminalOwner>;

/**
 * Which side is behind when an OMP in this tmux session runs a bridge whose raw protocol the companion does not speak
 * (that OMP is not listed as a host): `older` = update the OMP Mobile extension and start a new OMP session there,
 * `newer` = update the companion.
 */
export const TerminalBridge = z.enum(["older", "newer"]);
export type TerminalBridge = z.infer<typeof TerminalBridge>;

/** One tmux session in a discovery list. */
export const TerminalSummary = z.strictObject({
  terminalId: TerminalId,
  generation: TerminalGeneration,
  name: z.string().min(1),
  kind: z.literal("tmux-session"),
  windows: z.number().int().nonnegative(),
  attachedClients: z.number().int().nonnegative(),
  created: IsoTimestamp,
  status: TerminalStatus,
  owner: TerminalOwner,
  /** Present only when an OMP in this session was skipped for its bridge's raw protocol. */
  bridge: TerminalBridge.optional(),
});
export type TerminalSummary = z.infer<typeof TerminalSummary>;

/** Create a companion-owned tmux session (`POST /v1/terminals` body; the response is a `TerminalSummary`). */
export const TerminalCreate = z.strictObject({
  t: z.literal("terminal.create"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  name: z.string().min(1).optional(),
  grid: Grid.optional(),
});
export type TerminalCreate = z.infer<typeof TerminalCreate>;

export const TerminalAttach = z.strictObject({
  t: z.literal("terminal.attach"),
  clientOperationId: ClientOperationId,
  scope: Scope,
  terminalId: TerminalId,
  expectedGeneration: TerminalGeneration.optional(),
  readOnly: z.boolean(),
  /** Initial client size for the attach PTY. */
  grid: Grid.optional(),
});
export type TerminalAttach = z.infer<typeof TerminalAttach>;

/** Raw input bytes. Acceptance means delivered to the PTY, not that a command completed. No replay queue. */
export const TerminalInput = z.strictObject({
  t: z.literal("terminal.input"),
  clientOperationId: ClientOperationId,
  terminalId: TerminalId,
  generation: TerminalGeneration,
  bytes: TerminalBytes.max(TerminalInputMaxBase64),
});
export type TerminalInput = z.infer<typeof TerminalInput>;

/** Incremental PTY output. `seq` orders chunks within one attachment; it is not a resume cursor. */
export const TerminalOutput = z.strictObject({
  t: z.literal("terminal.output"),
  terminalId: TerminalId,
  generation: TerminalGeneration,
  seq: z.number().int().nonnegative(),
  bytes: TerminalBytes,
  altScreen: z.boolean().optional(),
});
export type TerminalOutput = z.infer<typeof TerminalOutput>;

export const TerminalResize = z.strictObject({
  t: z.literal("terminal.resize"),
  clientOperationId: ClientOperationId,
  terminalId: TerminalId,
  generation: TerminalGeneration,
  grid: Grid,
  /** `viewer-fit` must not thrash the desktop client's window size. */
  role: z.enum(["active-controller", "viewer-fit"]),
});
export type TerminalResize = z.infer<typeof TerminalResize>;

export const TerminalStatusMsg = z.strictObject({
  t: z.literal("terminal.status"),
  terminalId: TerminalId,
  generation: TerminalGeneration,
  status: TerminalStatus,
  grid: Grid.optional(),
  owner: TerminalOwner,
  managedController: z.enum(["phone", "local-service", "none"]),
  /** A companion lease never excludes native tmux clients on the Mac. */
  independentLocalInputPossible: z.literal(true),
  exit: z
    .strictObject({
      code: z.number().int().nullable(),
      signal: z.string().nullable(),
    })
    .optional(),
});
export type TerminalStatusMsg = z.infer<typeof TerminalStatusMsg>;

/** Kills the tmux session. Distinct from detach and from a companion restart. */
export const TerminalTerminate = z.strictObject({
  t: z.literal("terminal.terminate"),
  clientOperationId: ClientOperationId,
  terminalId: TerminalId,
  generation: TerminalGeneration,
  confirm: z.literal(true),
});
export type TerminalTerminate = z.infer<typeof TerminalTerminate>;

/** Ends this client's attach; the tmux-owned process keeps running. */
export const TerminalDetach = z.strictObject({
  t: z.literal("terminal.detach"),
  clientOperationId: ClientOperationId,
  terminalId: TerminalId,
  generation: TerminalGeneration,
});
export type TerminalDetach = z.infer<typeof TerminalDetach>;

export const TerminalStaleRejected = z.strictObject({
  t: z.literal("terminal.stale"),
  clientOperationId: ClientOperationId,
  terminalId: TerminalId,
  /** The generation the request addressed. */
  generation: TerminalGeneration,
  /** The terminal's live generation, or null if it no longer exists. Clients re-attach; nothing is retargeted. */
  currentGeneration: TerminalGeneration.nullable(),
  outcome: z.literal("rejected"),
});
export type TerminalStaleRejected = z.infer<typeof TerminalStaleRejected>;
