import type { SecureStore } from "./types";

export const CredentialKeys = {
  baseUrl: "omp-mobile.baseUrl",
  deviceId: "omp-mobile.deviceId",
  token: "omp-mobile.token",
} as const;

export interface Credentials {
  baseUrl: string;
  deviceId: string;
  token: string;
}

/** Normalizes a companion origin: trims whitespace and trailing slashes; only http(s) is accepted. */
export function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return /^https?:\/\/[^/\s]+(\/[^\s]*)?$/i.test(trimmed) ? trimmed : null;
}

/** Credentials live only in platform secure storage; a partial record is treated as unpaired. */
export async function loadCredentials(store: SecureStore): Promise<Credentials | null> {
  const [baseUrl, deviceId, token] = await Promise.all([
    store.get(CredentialKeys.baseUrl),
    store.get(CredentialKeys.deviceId),
    store.get(CredentialKeys.token),
  ]);
  if (!baseUrl || !deviceId || !token) return null;
  return { baseUrl, deviceId, token };
}

export async function saveCredentials(store: SecureStore, creds: Credentials): Promise<void> {
  // Token last: a crash mid-write leaves an incomplete record, which loads as unpaired.
  await store.set(CredentialKeys.baseUrl, creds.baseUrl);
  await store.set(CredentialKeys.deviceId, creds.deviceId);
  await store.set(CredentialKeys.token, creds.token);
}

export async function clearCredentials(store: SecureStore): Promise<void> {
  await Promise.all([
    store.delete(CredentialKeys.token),
    store.delete(CredentialKeys.deviceId),
    store.delete(CredentialKeys.baseUrl),
  ]);
}
