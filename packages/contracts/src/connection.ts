import { z } from "zod";
import { CapabilitiesManifest } from "./capabilities";
import {
  AttachmentId,
  AuthSessionId,
  ClientOperationId,
  HostGeneration,
  HostId,
  AppSchemaVersion,
  Scope,
} from "./identity";

/** Opaque device token: 32 random bytes, base64url without padding. Sent as `Authorization: Bearer <token>`. */
export const DeviceCredential = z.base64url().length(43);

/**
 * First WebSocket frame. Nothing else is accepted before `connection.ready`. The credential repeats the
 * upgrade's bearer header so clients that cannot set WebSocket headers still authenticate before subscribing.
 */
export const Handshake = z
  .strictObject({
    t: z.literal("connection.hello"),
    schemaVersion: AppSchemaVersion,
    scope: Scope,
    /** The paired device id. */
    authSessionId: AuthSessionId,
    deviceCredential: DeviceCredential,
    want: z.array(z.enum(["omp.observe", "terminal"])).min(1),
  })
  .superRefine((hello, ctx) => {
    if (new Set(hello.want).size !== hello.want.length) {
      ctx.addIssue({ code: "custom", message: "duplicate entry in want", path: ["want"] });
    }
  });
export type Handshake = z.infer<typeof Handshake>;

export const HostAvailability = z.discriminatedUnion("available", [
  z.strictObject({
    available: z.literal(true),
    hostId: HostId,
    generation: HostGeneration,
  }),
  z.strictObject({
    available: z.literal(false),
    unavailableReason: z.enum(["unprepared-host", "stale-registration", "stopped"]),
    /** Last known identity, if a host ever registered. */
    hostId: HostId.optional(),
    generation: HostGeneration.optional(),
  }),
]);
export type HostAvailability = z.infer<typeof HostAvailability>;

export const HandshakeOk = z.strictObject({
  t: z.literal("connection.ready"),
  scope: Scope,
  attachmentId: AttachmentId,
  host: HostAvailability,
  capabilities: CapabilitiesManifest,
  /** Authorization, separate from capability support. */
  grants: z.strictObject({
    ompObserve: z.boolean(),
    terminal: z.boolean(),
  }),
});
export type HandshakeOk = z.infer<typeof HandshakeOk>;

export const AuthErrorCode = z.enum([
  "unauthenticated",
  "revoked",
  "forbidden",
  "stale-host",
  "unsupported-schema",
  "scope-mismatch",
  "invalid-message",
]);
export type AuthErrorCode = z.infer<typeof AuthErrorCode>;

export const AuthError = z.strictObject({
  t: z.literal("connection.error"),
  code: AuthErrorCode,
  detail: z.string(),
  /** Set when the error answers a specific request. */
  clientOperationId: ClientOperationId.optional(),
});
export type AuthError = z.infer<typeof AuthError>;

/**
 * Companion liveness beat, sent every `intervalMs` once the connection is ready. A client that has seen one treats
 * a silence of two intervals as a dead link (half-open TCP never closes on its own) and reconnects. Clients that
 * predate it drop the frame as unreadable; it names no generation, so nothing is marked on a session.
 */
export const ConnectionPing = z.strictObject({
  t: z.literal("connection.ping"),
  id: z.string().min(1).max(64),
  intervalMs: z.number().int().min(1000).max(300_000),
});
export type ConnectionPing = z.infer<typeof ConnectionPing>;

/** The client's answer to `connection.ping` (same `id`); a companion closes a connection that stops answering. */
export const ConnectionPong = z.strictObject({
  t: z.literal("connection.pong"),
  id: z.string().min(1).max(64),
});
export type ConnectionPong = z.infer<typeof ConnectionPong>;
