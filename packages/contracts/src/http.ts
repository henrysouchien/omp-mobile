import { z } from "zod";
import { DeviceCredential } from "./connection";
import { AppSchemaVersion, AuthSessionId, Cursor, HostId, IsoTimestamp, rejectDuplicateKeys } from "./identity";
import { OmpConversationSnapshot, OmpHostModel, OmpHostSummary, OmpSessionRecap, type OmpSubagentTranscriptRoot, SessionFile } from "./omp";
import { TerminalGeneration, TerminalId, TerminalSummary } from "./terminal";

/**
 * Companion HTTP routes (docs/PROTOCOL.md). Everything except `pair` requires
 * `Authorization: Bearer <DeviceCredential>`. `socket` upgrades to the WebSocket carrying `{ t: … }` messages.
 * `POST terminals` takes a `terminal.create` message; `POST terminalTerminate` takes `terminal.terminate`;
 * `POST hostLaunch` takes a `LaunchRequest`. `fileRead` returns a `FileReadResponse`; `session` (an OMP session file)
 * is needed only to resolve `local://` paths. `fileList` returns a `FileListResponse`.
 */
export const CompanionRoutes = {
  pair: "/v1/pair",
  me: "/v1/me",
  revokeDevice: (deviceId: string) => `/v1/devices/${encodeURIComponent(deviceId)}/revoke`,
  hosts: "/v1/hosts",
  hostLaunch: "/v1/hosts/launch",
  projects: "/v1/projects",
  projectSessions: (cwd: string) => `/v1/projects/sessions?cwd=${encodeURIComponent(cwd)}`,
  hostSnapshot: (hostGeneration: string) => `/v1/hosts/${encodeURIComponent(hostGeneration)}/snapshot`,
  hostModels: (hostGeneration: string) => `/v1/hosts/${encodeURIComponent(hostGeneration)}/models`,
  subagentTranscripts: (root: OmpSubagentTranscriptRoot) =>
    `/v1/subagent-transcripts?cwd=${encodeURIComponent(root.cwd)}&rootSessionFile=${encodeURIComponent(root.rootSessionFile)}&rootLogicalSessionId=${encodeURIComponent(root.rootLogicalSessionId)}`,
  terminals: "/v1/terminals",
  terminalTerminate: (terminalId: string) => `/v1/terminals/${encodeURIComponent(terminalId)}/terminate`,
  fileRead: (root: string, path: string, session?: string) =>
    `/v1/files?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}${session === undefined ? "" : `&session=${encodeURIComponent(session)}`}`,
  fileList: (root: string, query: string) => `/v1/files/list?root=${encodeURIComponent(root)}&query=${encodeURIComponent(query)}`,
  usage: "/v1/usage",
  socket: "/v1/ws",
} as const;

/** HTTP status for each error code. */
export const HttpErrorStatus = {
  unauthenticated: 401,
  revoked: 401,
  forbidden: 403,
  "not-found": 404,
  "stale-generation": 409,
  "invalid-request": 422,
  "host-unavailable": 503,
  "extension-not-installed": 409,
  "already-live": 409,
  "launch-timeout": 504,
  "usage-unavailable": 503,
  "usage-timeout": 504,
  internal: 500,
} as const;

export const HttpErrorCode = z.enum([
  "unauthenticated",
  "revoked",
  "forbidden",
  "not-found",
  "stale-generation",
  "invalid-request",
  "host-unavailable",
  "extension-not-installed",
  "already-live",
  "launch-timeout",
  "usage-unavailable",
  "usage-timeout",
  "internal",
]);
export type HttpErrorCode = z.infer<typeof HttpErrorCode>;

/** Why the companion refused a `/v1/files` read (`forbidden`); sent as `HttpError.error.reason`. */
export const FileRefusalReason = z.enum(["sensitive", "outside-roots", "unknown-root", "local-without-session", "permission-denied"]);
export type FileRefusalReason = z.infer<typeof FileRefusalReason>;

/**
 * Body of every non-2xx response. `detail` never contains tokens or transcript text. `reason` is a stable machine
 * reason where a route defines one (a {@link FileRefusalReason} on every `/v1/files` refusal), absent elsewhere; a
 * plain string so a reason added later still parses.
 */
export const HttpError = z.strictObject({
  error: z.strictObject({
    code: HttpErrorCode,
    detail: z.string(),
    reason: z.string().min(1).optional(),
  }),
});
export type HttpError = z.infer<typeof HttpError>;

/** `POST /v1/pair` body: the one-time code shown by `omp-mobile-companion pair`. */
export const PairRequest = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9-]{4,32}$/, "pairing code must be 4-32 letters, digits or dashes"),
  deviceName: z.string().min(1).max(64),
});
export type PairRequest = z.infer<typeof PairRequest>;

/** `POST /v1/pair` response, returned once. The companion keeps only SHA-256(token). */
export const PairResponse = z.strictObject({
  deviceId: AuthSessionId,
  token: DeviceCredential,
  companion: z.strictObject({
    protocol: AppSchemaVersion,
    /** Stable machine-level id of the Mac (informational). */
    hostId: HostId,
  }),
});
export type PairResponse = z.infer<typeof PairResponse>;

/**
 * What every app version must be able to read from the pair response, whatever `AppProtocolVersion` the companion
 * speaks: the code is spent once the companion answers, so the app keeps the credential first and judges the
 * version (`probeAppProtocol`) after. These three fields keep their names and shapes across protocol versions.
 */
export const PairResponseCore = z.object({
  deviceId: AuthSessionId,
  token: DeviceCredential,
  companion: z.object({ protocol: z.unknown() }),
});
export type PairResponseCore = z.infer<typeof PairResponseCore>;

/** `GET /v1/me`. */
export const MeResponse = z.strictObject({
  deviceId: AuthSessionId,
  label: z.string().min(1),
  grants: z.strictObject({
    ompObserve: z.boolean(),
    terminal: z.boolean(),
  }),
  protocol: AppSchemaVersion,
});
export type MeResponse = z.infer<typeof MeResponse>;

/** `POST /v1/devices/:id/revoke` response (the device's sockets are closed too). */
export const RevokeResponse = z.strictObject({ revoked: z.literal(true) });
export type RevokeResponse = z.infer<typeof RevokeResponse>;

/** `GET /v1/hosts`: live, hello-verified registrations only. */
export const HostsResponse = z
  .strictObject({ hosts: z.array(OmpHostSummary) })
  .superRefine((body, ctx) => {
    rejectDuplicateKeys(body.hosts, (h) => h.hostGeneration, ctx, ["hosts"], "hostGeneration");
  });
export type HostsResponse = z.infer<typeof HostsResponse>;

/** `GET /v1/hosts/:hostGeneration/snapshot`. */
export const HostSnapshotResponse = z
  .strictObject({
    snapshot: OmpConversationSnapshot,
    cursor: Cursor,
  })
  .superRefine((body, ctx) => {
    if (body.cursor.scope !== "omp.observation") {
      ctx.addIssue({ code: "custom", message: "snapshot cursor must be an omp.observation cursor", path: ["cursor", "scope"] });
    }
    if (body.cursor.generation !== body.snapshot.hostGeneration) {
      ctx.addIssue({ code: "custom", message: "cursor generation must match snapshot hostGeneration", path: ["cursor", "generation"] });
    }
  });
export type HostSnapshotResponse = z.infer<typeof HostSnapshotResponse>;

/**
 * `GET /v1/hosts/:hostGeneration/models`: the models that host's OMP can switch to (empty when its bridge cannot
 * enumerate them). Fetched when the model picker opens; the host summary carries none (the catalog is large).
 */
export const HostModelsResponse = z.strictObject({ models: z.array(OmpHostModel) });
export type HostModelsResponse = z.infer<typeof HostModelsResponse>;

/** `GET /v1/terminals`: sessions on the user's default tmux server. */
export const TerminalsResponse = z
  .strictObject({ terminals: z.array(TerminalSummary) })
  .superRefine((body, ctx) => {
    rejectDuplicateKeys(body.terminals, (s) => s.terminalId, ctx, ["terminals"], "terminalId");
  });
export type TerminalsResponse = z.infer<typeof TerminalsResponse>;

/** `POST /v1/terminals/:id/terminate` response. */
export const TerminateResponse = z.strictObject({ ok: z.literal(true) });
export type TerminateResponse = z.infer<typeof TerminateResponse>;

/** One saved OMP session JSONL. `live`: a live host currently has this `sessionFile`. */
export const SavedSessionSummary = z.strictObject({
  sessionFile: SessionFile,
  id: z.string().min(1),
  title: z.string().nullable(),
  /** First user message, one line, ≤200 chars (OMP's resume-picker label for an untitled session); null if none found. */
  firstMessage: z.string().nullable(),
  timestamp: IsoTimestamp,
  cwd: z.string().min(1),
  turns: z.number().int().nonnegative().nullable(),
  live: z.boolean(),
  /** Absent when recap lookup is unavailable; null when this session has no persisted recap. */
  latestRecap: OmpSessionRecap.nullable().optional(),
});
export type SavedSessionSummary = z.infer<typeof SavedSessionSummary>;

/** A project directory with saved sessions and/or live hosts. */
export const ProjectSummary = z.strictObject({
  name: z.string().min(1),
  cwd: z.string().min(1),
  liveHosts: z.number().int().nonnegative(),
});
export type ProjectSummary = z.infer<typeof ProjectSummary>;

/** `GET /v1/projects`. */
export const ProjectsResponse = z
  .strictObject({ projects: z.array(ProjectSummary) })
  .superRefine((body, ctx) => {
    rejectDuplicateKeys(body.projects, (p) => p.cwd, ctx, ["projects"], "project cwd");
  });
export type ProjectsResponse = z.infer<typeof ProjectsResponse>;

/** `GET /v1/projects/sessions?cwd=<cwd>`: saved sessions for one project. */
export const ProjectSessionsResponse = z
  .strictObject({ sessions: z.array(SavedSessionSummary) })
  .superRefine((body, ctx) => {
    rejectDuplicateKeys(body.sessions, (s) => s.sessionFile, ctx, ["sessions"], "sessionFile");
  });
export type ProjectSessionsResponse = z.infer<typeof ProjectSessionsResponse>;

/**
 * `POST /v1/hosts/launch`: start OMP in a new companion-owned tmux session. `fresh` = `omp`, `continue` =
 * `omp -c`, `resume` = `omp --session <sessionFile>` (required for, and only allowed with, `resume`).
 * `name` is the tmux session name. Errors: `extension-not-installed` / `already-live` (409),
 * `launch-timeout` (504, the extension did not register in time).
 */
export const LaunchRequest = z
  .strictObject({
    projectCwd: z.string().startsWith("/"),
    mode: z.enum(["fresh", "continue", "resume"]),
    sessionFile: SessionFile.optional(),
    name: z.string().min(1).optional(),
  })
  .superRefine((body, ctx) => {
    if ((body.mode === "resume") !== (body.sessionFile !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "sessionFile is required for resume and not allowed otherwise",
        path: ["sessionFile"],
      });
    }
  });
export type LaunchRequest = z.infer<typeof LaunchRequest>;

/** `POST /v1/hosts/launch` response: the registered host and the tmux session it runs in. */
export const LaunchResponse = z.strictObject({
  host: OmpHostSummary,
  terminal: z.strictObject({
    terminalId: TerminalId,
    generation: TerminalGeneration,
    name: z.string().min(1),
  }),
});
export type LaunchResponse = z.infer<typeof LaunchResponse>;
