import { HttpError } from "@omp-mobile/contracts";
import type { z } from "zod";
import { ClientError, PROTOCOL_MISMATCH } from "./errors";
import type { FetchLike, Timers } from "./types";
import { WireReader } from "./wire";

export interface HttpTarget {
  baseUrl: string;
  /** Bearer credential; omitted only for `POST /v1/pair`. */
  token?: string;
}

/** One deadline for both response headers and the complete response body. */
export const HTTP_TIMEOUT_MS = 15_000;

export interface HttpRequestOptions {
  /** Override only for operations whose server deadline exceeds the default. */
  timeoutMs?: number;
  signal?: AbortSignal;
  timers?: Timers;
  /** The client's reader, so what it tolerates is logged once; a throwaway one otherwise. */
  reader?: WireReader;
  /**
   * Sees a 2xx body as decoded JSON before it is validated, and may throw: for what must be decided from one
   * field whatever the rest of the body looks like (the protocol number).
   */
  probe?(body: unknown): void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as number),
};

/**
 * One companion HTTP call. Every response body is validated with the contracts schema; non-2xx bodies are
 * decoded as `HttpError`. Fetch and body reads share a bounded deadline, even if the transport ignores abort.
 * Throws `ClientError` (status 401 for unauthenticated/revoked credentials).
 */
export async function httpRequest<S extends z.ZodType>(
  fetchImpl: FetchLike,
  target: HttpTarget,
  method: "GET" | "POST",
  path: string,
  schema: S,
  body?: unknown,
  options: HttpRequestOptions = {},
): Promise<z.output<S>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (target.token) headers.authorization = `Bearer ${target.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";

  let status: number;
  let text: string;
  const controller = new AbortController();
  const { signal } = options;
  const timers = options.timers ?? defaultTimers;
  const timeoutMs = options.timeoutMs ?? HTTP_TIMEOUT_MS;
  let deadline: unknown;
  let onAbort: (() => void) | undefined;
  try {
    if (signal?.aborted) {
      controller.abort(signal.reason);
      throw signal.reason ?? new Error("request aborted");
    }
    // The core targets ES2022; do not require Promise.withResolvers on the native runtime.
    const cancelled = new Promise<never>((_, reject) => {
      const cancel = (reason: unknown) => {
        // Settle independently of fetch: some transports do not reject when their signal is aborted.
        reject(reason);
        controller.abort(reason);
      };
      onAbort = () => cancel(signal?.reason ?? new Error("request aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      deadline = timers.setTimeout(
        () => cancel(new Error(`request timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    ({ status, text } = await Promise.race([
      (async () => {
        const res = await fetchImpl(`${target.baseUrl}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        return { status: res.status, text: await res.text() };
      })(),
      cancelled,
    ]));
  } catch (cause) {
    throw new ClientError("client.network", `request to ${path} failed: ${describe(cause)}`);
  } finally {
    timers.clearTimeout(deadline);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }

  const reader = options.reader ?? new WireReader();
  const source = `${method} ${path.split("?")[0]}`;
  if (status < 200 || status > 299) {
    const parsed = reader.read(HttpError, text, source);
    if (parsed.ok) {
      const { code, detail, reason } = parsed.message.error;
      throw new ClientError(code, detail, status, reason ?? null);
    }
    throw new ClientError(`client.http-${status}`, `unexpected ${status} response from ${path}`, status);
  }

  if (options.probe) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      // Not JSON: reported by the reader below.
    }
    if (decoded !== undefined) options.probe(decoded);
  }
  const parsed = reader.read(schema, text, source);
  if (!parsed.ok) throw new ClientError(PROTOCOL_MISMATCH, `invalid response from ${path}: ${parsed.error}`, status);
  return parsed.message;
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
