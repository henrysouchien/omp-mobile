import type { CapabilityOperation, OmpHostSummary, Support } from "@omp-mobile/contracts";
import type { ConnectionState } from "./types";

export interface OperationSupport {
  support: Support;
  /** Why the operation is disabled; absent only when supported. */
  reason?: string;
}

/**
 * What a host advertises for one capability id. Anything not advertised is `unsupported`, so the UI
 * disables unknown mutations with a reason instead of guessing.
 */
export function operationSupport(host: OmpHostSummary | null | undefined, capabilityId: string): OperationSupport {
  if (!host) return { support: "unsupported", reason: "no live OMP host" };
  return advertised(host.capabilities.operations, capabilityId, "this host");
}

/**
 * What the companion itself advertised for one capability id in its last `connection.ready`. While not connected
 * that is unknown (`unverified`: try the request, it may still work); once connected, anything not advertised is
 * `unsupported`, e.g. an older companion without `files.read`.
 */
export function companionSupport(connection: ConnectionState, capabilityId: string): OperationSupport {
  if (connection.kind !== "connected") return { support: "unverified", reason: "not connected to the companion" };
  return advertised(connection.operations, capabilityId, "the companion");
}

function advertised(operations: readonly CapabilityOperation[], capabilityId: string, owner: string): OperationSupport {
  const op = operations.find((o) => o.id === capabilityId);
  if (!op) return { support: "unsupported", reason: `${capabilityId} is not advertised by ${owner}` };
  if (op.support === "supported") return { support: "supported" };
  return { support: op.support, reason: op.reason ?? `${capabilityId} is ${op.support} on ${owner}` };
}
