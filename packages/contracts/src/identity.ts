import { z } from "zod";

/**
 * Three protocols version separately, so that changing one never disconnects the peers of another:
 * - the app ↔ companion protocol (HTTP bodies and WebSocket frames the phone reads and writes);
 * - the companion ↔ bridge IPC hello (a running OMP keeps the bridge it started with);
 * - the layout of a capability manifest, which a bridge writes and the app reads through the companion.
 * The raw observation protocol has a fourth number, `RawProtocolVersion`.
 */
export const AppProtocolVersion = 1 as const;
export const AppSchemaVersion = z.literal(AppProtocolVersion);
export const IpcProtocolVersion = 1 as const;
export const ManifestSchemaVersion = 1 as const;

/** How a peer's app-protocol number compares with this build's; `malformed` when it is not a positive integer. */
export type AppProtocolProbe = "same" | "peer-older" | "peer-newer" | "malformed";

/**
 * Reads only the number, before anything version-specific is validated, so a peer on another protocol version is
 * told apart from a message that is merely broken. Pass the value of `schemaVersion` or `protocol` as received.
 */
export function probeAppProtocol(value: unknown): AppProtocolProbe {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return "malformed";
  return value === AppProtocolVersion ? "same" : value < AppProtocolVersion ? "peer-older" : "peer-newer";
}

/** The product a manifest or scope belongs to. An enum, so another product's namespace can be added without colliding. */
export const ProductId = z.enum(["omp"]);
export type ProductId = z.infer<typeof ProductId>;

/** Cache/auth scope (one paired Mac), not a conversation. */
export const EnvironmentId = z.string().min(1);
export const PrincipalId = z.string().min(1);

export const Scope = z.strictObject({
  product: ProductId,
  environment: EnvironmentId,
  principal: PrincipalId,
});
export type Scope = z.infer<typeof Scope>;

/** Extension-observed live OMP runtime; not a PID or a path. */
export const HostId = z.string().min(1);
/** Incarnation fence for a host: stale IPC must never retarget a newer generation. */
export const HostGeneration = z.string().min(1);
/** OMP logical session id; distinct from host generation, room and connection. */
export const LogicalSessionId = z.string().min(1);
export const AgentId = z.string().min(1);
/** Current subscription; losing it does not mean execution ended. */
export const AttachmentId = z.string().min(1);
/** Client correlation id; not a durable receipt. */
export const ClientOperationId = z.string().min(1).max(128);
/** Pairing/login authority (the paired device); never equal to a LogicalSessionId. */
export const AuthSessionId = z.string().min(1);

/** Resume position. A raw sequence number is not a cursor. */
export const Cursor = z.strictObject({
  scope: z.enum(["omp.observation", "omp.subagent-transcript", "terminal.output"]),
  generation: z.string().min(1),
  position: z.string().min(1),
  retention: z.enum(["unverified", "host-snapshot-plus-deltas", "file-snapshot-replace", "terminal-resync"]),
});
export type Cursor = z.infer<typeof Cursor>;

/** ISO-8601 timestamp with offset (e.g. `2026-09-27T21:08:00.000Z`). */
export const IsoTimestamp = z.iso.datetime({ offset: true });

/**
 * Adds a custom issue for every item whose key repeats an earlier item's key.
 * Colliding ids inside one message are a protocol error, not a merge instruction.
 */
export function rejectDuplicateKeys<T>(
  items: readonly T[],
  keyOf: (item: T) => string | number,
  ctx: z.RefinementCtx,
  path: (string | number)[],
  label: string,
): void {
  const seen = new Set<string | number>();
  items.forEach((item, index) => {
    const key = keyOf(item);
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", message: `duplicate ${label} ${JSON.stringify(key)}`, path: [...path, index] });
    }
    seen.add(key);
  });
}
