import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { DeviceCredential } from "@omp-mobile/contracts";
import type { CompanionPaths } from "../paths";

export interface DeviceRecord {
  deviceId: string;
  tokenSha256: string;
  label: string;
  createdAt: string;
  /**
   * Terminal permission. Defaults to TRUE for this single-user personal deployment (the Mac owner pairs their own
   * phone); flip to false in devices.json to pair an observe-only device.
   */
  terminalAllowed: boolean;
  revokedAt?: string;
}

interface PairingRecord {
  codeSha256: string;
  createdAt: string;
  expiresAt: string;
  failedAttempts: number;
}

/** `revoked` names the device: its token still identifies it. */
export type AuthFailure = { ok: false; code: "unauthenticated" } | { ok: false; code: "revoked"; deviceId: string };
export type AuthResult = { ok: true; device: DeviceRecord } | AuthFailure;

export type RedeemResult =
  | { ok: true; device: DeviceRecord; token: string }
  | { ok: false; reason: "no-pairing" | "expired" | "mismatch" };

export const PAIRING_TTL_MS = 5 * 60 * 1000;
/** A wrong guess burns the code after this many attempts. */
const MAX_PAIRING_ATTEMPTS = 5;
/** Crockford-style alphabet without look-alikes (0/O, 1/I/L, U). */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Pairing codes compare case-insensitively and ignore dashes. */
const normalizeCode = (code: string) => code.toUpperCase().replace(/-/g, "");

export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Paired devices and the one-time pairing code, persisted as `companion/devices.json` and `companion/pairing.json`.
 * Only SHA-256 digests of tokens and codes touch disk. The CLI and the server share the files, so every read
 * path reloads when the file changed on disk and every mutation re-reads before writing.
 */
export class DeviceStore {
  private devices: DeviceRecord[] = [];
  private stamp = "";

  constructor(private readonly paths: CompanionPaths) {
    this.reload();
  }

  /** Re-reads devices.json when its mtime/size changed. Returns true when the contents were reloaded. */
  reload(): boolean {
    let stamp = "missing";
    try {
      const st = statSync(this.paths.devicesFile);
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      // No devices paired yet.
    }
    if (stamp === this.stamp) return false;
    this.stamp = stamp;
    const parsed = readJson<{ devices?: DeviceRecord[] }>(this.paths.devicesFile);
    this.devices = Array.isArray(parsed?.devices) ? parsed.devices : [];
    return true;
  }

  private save(): void {
    writeJsonAtomic(this.paths.devicesFile, { devices: this.devices });
    this.stamp = "";
    this.reload();
  }

  list(): DeviceRecord[] {
    this.reload();
    return this.devices.map((d) => ({ ...d }));
  }

  get(deviceId: string): DeviceRecord | null {
    this.reload();
    const device = this.devices.find((d) => d.deviceId === deviceId);
    return device ? { ...device } : null;
  }

  /** Constant-time comparison against every stored hash (no early exit on a match). */
  authenticate(token: string | null | undefined): AuthResult {
    if (!token || !DeviceCredential.safeParse(token).success) return { ok: false, code: "unauthenticated" };
    this.reload();
    const presented = Buffer.from(sha256(token), "hex");
    let match: DeviceRecord | null = null;
    for (const device of this.devices) {
      const stored = Buffer.from(device.tokenSha256, "hex");
      if (stored.length === presented.length && timingSafeEqual(stored, presented)) match = device;
    }
    if (!match) return { ok: false, code: "unauthenticated" };
    if (match.revokedAt) return { ok: false, code: "revoked", deviceId: match.deviceId };
    return { ok: true, device: { ...match } };
  }

  /** Mints a fresh one-time code (replacing any previous one). The plaintext is returned once and never stored. */
  createPairing(now = Date.now()): { code: string; expiresAt: string } {
    const bytes = randomBytes(8);
    const chars = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
    const code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
    const record: PairingRecord = {
      codeSha256: sha256(normalizeCode(code)),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PAIRING_TTL_MS).toISOString(),
      failedAttempts: 0,
    };
    writeJsonAtomic(this.paths.pairingFile, record);
    return { code, expiresAt: record.expiresAt };
  }

  /** Burns the code on success (single use); wrong guesses count toward MAX_PAIRING_ATTEMPTS. */
  redeemPairing(code: string, label: string, now = Date.now()): RedeemResult {
    const pairing = readJson<PairingRecord>(this.paths.pairingFile);
    if (!pairing || typeof pairing.codeSha256 !== "string") return { ok: false, reason: "no-pairing" };
    if (Date.parse(pairing.expiresAt) <= now) {
      this.deletePairing();
      return { ok: false, reason: "expired" };
    }
    const expected = Buffer.from(pairing.codeSha256, "hex");
    const presented = Buffer.from(sha256(normalizeCode(code)), "hex");
    if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
      const failedAttempts = (pairing.failedAttempts ?? 0) + 1;
      if (failedAttempts >= MAX_PAIRING_ATTEMPTS) this.deletePairing();
      else writeJsonAtomic(this.paths.pairingFile, { ...pairing, failedAttempts });
      return { ok: false, reason: "mismatch" };
    }
    this.deletePairing();
    const token = randomBytes(32).toString("base64url");
    const device: DeviceRecord = {
      deviceId: `dev_${randomBytes(8).toString("hex")}`,
      tokenSha256: sha256(token),
      label,
      createdAt: new Date(now).toISOString(),
      terminalAllowed: true,
    };
    this.stamp = "";
    this.reload();
    this.devices.push(device);
    this.save();
    return { ok: true, device: { ...device }, token };
  }

  revoke(deviceId: string, now = Date.now()): "revoked" | "already-revoked" | "not-found" {
    this.stamp = "";
    this.reload();
    const device = this.devices.find((d) => d.deviceId === deviceId);
    if (!device) return "not-found";
    if (device.revokedAt) return "already-revoked";
    device.revokedAt = new Date(now).toISOString();
    this.save();
    return "revoked";
  }

  private deletePairing(): void {
    try {
      unlinkSync(this.paths.pairingFile);
    } catch {
      // Already gone.
    }
  }
}
