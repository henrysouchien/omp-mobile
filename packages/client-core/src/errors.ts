/** Every failure surfaced by client-core. `code` is an HTTP error code, a connection error code or `client.*`. */
export class ClientError extends Error {
  readonly code: string;
  readonly status: number | null;
  /** The companion's machine reason (`HttpError.error.reason`), when it sent one. */
  readonly reason: string | null;

  constructor(code: string, message: string, status: number | null = null, reason: string | null = null) {
    super(message);
    this.name = "ClientError";
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}

/** 401 from the companion: the credential is unknown or revoked. */
export function isAuthFailure(error: unknown): error is ClientError {
  return error instanceof ClientError && error.status === 401;
}

/**
 * Stable code for a frame or response this client cannot read: the session's bridge or the companion is a
 * different version. Used as a `ClientError.code`, as `ConnectionState.reason`, and as the prefix of
 * `ObservationState.error` (`protocol-mismatch: <path>: <issue>`).
 */
export const PROTOCOL_MISMATCH = "protocol-mismatch";

/** Whether an error code, connection reason or observation/list error reports {@link PROTOCOL_MISMATCH}. */
export function isProtocolMismatch(error: string | null | undefined): boolean {
  return error === PROTOCOL_MISMATCH || error?.startsWith(`${PROTOCOL_MISMATCH}:`) === true;
}

/**
 * The app and the companion speak different app-protocol versions. Both are {@link isProtocolMismatch} codes; they
 * add which side has to be updated. Used as a `ClientError.code`, `ConnectionState.reason` and list error.
 */
export const APP_OUTDATED = `${PROTOCOL_MISMATCH}:app-outdated`;
export const COMPANION_OUTDATED = `${PROTOCOL_MISMATCH}:companion-outdated`;

/**
 * Which side a version mismatch says to update; null for any other error, a plain unreadable message included.
 * Accepts the bare code and the `<code>: <detail>` form list errors carry.
 */
export function outdatedSide(error: string | null | undefined): "app" | "companion" | null {
  const is = (code: string) => error === code || error?.startsWith(`${code}:`) === true;
  return is(APP_OUTDATED) ? "app" : is(COMPANION_OUTDATED) ? "companion" : null;
}
