import { z } from "zod";
import { AuthError, ConnectionPing, ConnectionPong, Handshake, HandshakeOk } from "./connection";
import { EventEnvelope, RequestResult, ResyncRequired, Snapshot } from "./envelope";
import { IpcCompanionMessage, IpcExtensionMessage } from "./ipc";
import {
  OmpAbortRequest,
  OmpAnswerRequest,
  OmpCommandRequest,
  OmpPromptRequest,
  OmpSessionNew,
  OmpSessionSwitch,
  OmpSubscribe,
  OmpSubagentTranscriptSubscribe,
  OmpSubagentTranscriptUnsubscribe,
  OmpUnsubscribe,
} from "./omp";
import {
  TerminalAttach,
  TerminalCreate,
  TerminalDetach,
  TerminalInput,
  TerminalOutput,
  TerminalResize,
  TerminalStaleRejected,
  TerminalStatusMsg,
  TerminalTerminate,
} from "./terminal";

const clientMessageSchemas = [
  Handshake,
  ConnectionPong,
  OmpSubscribe,
  OmpUnsubscribe,
  OmpSubagentTranscriptSubscribe,
  OmpSubagentTranscriptUnsubscribe,
  OmpPromptRequest,
  OmpAbortRequest,
  OmpAnswerRequest,
  OmpCommandRequest,
  OmpSessionNew,
  OmpSessionSwitch,
  TerminalCreate,
  TerminalAttach,
  TerminalInput,
  TerminalResize,
  TerminalDetach,
  TerminalTerminate,
] as const;

const serverMessageSchemas = [
  HandshakeOk,
  AuthError,
  ConnectionPing,
  EventEnvelope,
  Snapshot,
  ResyncRequired,
  RequestResult,
  TerminalOutput,
  TerminalStatusMsg,
  TerminalStaleRejected,
] as const;

/** Phone → companion WebSocket frame (also the body of `POST /v1/terminals` and `…/terminate`). */
export const ClientMessage = z.discriminatedUnion("t", clientMessageSchemas);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** Companion → phone WebSocket frame. */
export const ServerMessage = z.discriminatedUnion("t", serverMessageSchemas);
export type ServerMessage = z.infer<typeof ServerMessage>;

export const AnyMessage = z.discriminatedUnion("t", [...clientMessageSchemas, ...serverMessageSchemas]);
export type AnyMessage = z.infer<typeof AnyMessage>;

export type MessageType = AnyMessage["t"];

export const AnyIpcMessage = z.discriminatedUnion("t", [
  ...IpcCompanionMessage.options,
  ...IpcExtensionMessage.options,
]);
export type AnyIpcMessage = z.infer<typeof AnyIpcMessage>;

export type IpcMessageType = AnyIpcMessage["t"];

export interface MessageIssue {
  /** Dotted path to the failing field, e.g. `body.agents.1.agentId`; empty for the root. */
  path: string;
  message: string;
}

export type ParseResult<M> =
  | { ok: true; message: M }
  | { ok: false; issues: MessageIssue[]; error: string };

/**
 * Validates `raw` against `schema`. Accepts an already-decoded value or a JSON string (a WebSocket text
 * frame or one NDJSON line). Use directly for HTTP bodies, e.g. `parseWith(HostsResponse, await res.json())`.
 */
export function parseWith<S extends z.ZodType>(schema: S, raw: unknown): ParseResult<z.output<S>> {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (cause) {
      const message = `invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`;
      return { ok: false, issues: [{ path: "", message }], error: message };
    }
  }
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, message: result.data };
  return { ok: false, ...describeIssues(result.error.issues) };
}

/** A failed parse as `ParseResult` reports it: one entry per rejected field, and all of them in one line. */
export function describeIssues(zodIssues: readonly z.core.$ZodIssue[]): { issues: MessageIssue[]; error: string } {
  const issues: MessageIssue[] = zodIssues.flatMap((issue) => {
    const path = issue.path.map(String);
    // Name each unexpected key in the path so callers see exactly which field was rejected.
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({ path: [...path, key].join("."), message: "unexpected field" }));
    }
    return [{ path: path.join("."), message: issue.message }];
  });
  return { issues, error: issues.map((issue) => `${issue.path || "<root>"}: ${issue.message}`).join("; ") };
}

type Direction = "client" | "server";

/**
 * Validates one phone ↔ companion message, discriminating on `t`. Pass `from` to accept only one direction:
 * the companion parses with `from: "client"` so it never acts on a server-shaped frame.
 */
export function parseMessage(raw: unknown): ParseResult<AnyMessage>;
export function parseMessage(raw: unknown, from: "client"): ParseResult<ClientMessage>;
export function parseMessage(raw: unknown, from: "server"): ParseResult<ServerMessage>;
export function parseMessage(raw: unknown, from?: Direction): ParseResult<AnyMessage> {
  return parseWith(from === "client" ? ClientMessage : from === "server" ? ServerMessage : AnyMessage, raw);
}

/** Validates one extension-bridge NDJSON frame; `from` names the sender. */
export function parseIpcMessage(raw: unknown): ParseResult<AnyIpcMessage>;
export function parseIpcMessage(raw: unknown, from: "companion"): ParseResult<IpcCompanionMessage>;
export function parseIpcMessage(raw: unknown, from: "extension"): ParseResult<IpcExtensionMessage>;
export function parseIpcMessage(raw: unknown, from?: "companion" | "extension"): ParseResult<AnyIpcMessage> {
  return parseWith(
    from === "companion" ? IpcCompanionMessage : from === "extension" ? IpcExtensionMessage : AnyIpcMessage,
    raw,
  );
}
