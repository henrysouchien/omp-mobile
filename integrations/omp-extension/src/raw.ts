import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { RAW_STRING_MAX } from "@omp-mobile/contracts";
import { isRecord } from "./guards";
import packageJson from "../package.json";

/** Characters kept on each side of an elided string. */
const RAW_STRING_KEEP = RAW_STRING_MAX / 2;
const RAW_DEPTH_MAX = 64;

/**
 * JSON-safe deep clone of an OMP payload for the raw wire (contracts ipc-raw.ts): strings longer than
 * {@link RAW_STRING_MAX} keep their first and last 32 KiB around a `\n…[N chars elided]…\n` marker, image blocks
 * (`type: "image"` with string `data`) lose their bytes (`size` = `data.length`), functions/symbols/undefined are
 * dropped (`null` inside arrays, as JSON does), bigints become strings, Dates ISO strings, non-finite numbers
 * `null`; cycles and anything nested deeper than 64 levels are dropped. Returns `undefined` only for a
 * top-level value JSON cannot carry.
 */
export function rawClone(value: unknown): unknown {
  return cloneValue(value, 0, new Set());
}

function cloneValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  switch (typeof value) {
    case "string":
      return value.length > RAW_STRING_MAX ? elide(value) : value;
    case "number":
      return Number.isFinite(value) ? value : null;
    case "boolean":
      return value;
    case "bigint":
      return value.toString();
    case "object":
      break;
    default:
      return undefined;
  }
  if (!isRecord(value)) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth >= RAW_DEPTH_MAX || ancestors.has(value)) return undefined;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const cloned = cloneValue(item, depth + 1, ancestors);
        return cloned === undefined ? null : cloned;
      });
    }
    if ("toJSON" in value && typeof value.toJSON === "function") return cloneValue(value.toJSON(), depth + 1, ancestors);
    const imageBytes = value.type === "image" && typeof value.data === "string" ? value.data.length : undefined;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (imageBytes !== undefined && key === "data") continue;
      let field: unknown;
      try {
        field = value[key];
      } catch {
        continue; // a throwing getter
      }
      const cloned = cloneValue(field, depth + 1, ancestors);
      if (cloned !== undefined) out[key] = cloned;
    }
    if (imageBytes !== undefined) out.size = imageBytes;
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Head and tail of an over-long string; a surrogate pair cut at either edge is dropped whole. */
function elide(text: string): string {
  let head = text.slice(0, RAW_STRING_KEEP);
  let tail = text.slice(text.length - RAW_STRING_KEEP);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  return `${head}\n…[${text.length - head.length - tail.length} chars elided]…\n${tail}`;
}

/**
 * Latest-wins rate limiter per key: an item goes out at once when its key's last send is at least
 * `1000 / ratePerSecond` ms ago, otherwise it waits (replaced by any newer item for that key) until the window
 * ends. {@link flush} sends every waiting item now, in the order their latest item arrived.
 */
export class Coalescer<T> {
  readonly #interval: number;
  readonly #emit: (item: T) => void;
  readonly #lastEmit = new Map<string, number>();
  readonly #pending = new Map<string, { item: T; timer: Timer }>();

  constructor(ratePerSecond: number, emit: (item: T) => void) {
    this.#interval = 1000 / ratePerSecond;
    this.#emit = emit;
  }

  push(key: string, item: T): void {
    const pending = this.#pending.get(key);
    if (pending) {
      this.#pending.delete(key);
      pending.item = item;
      this.#pending.set(key, pending);
      return;
    }
    const now = Date.now();
    const last = this.#lastEmit.get(key);
    const wait = last === undefined ? 0 : last + this.#interval - now;
    if (wait <= 0) {
      this.#send(key, item, now);
      return;
    }
    const timer = setTimeout(() => this.#fire(key), wait);
    timer.unref?.();
    this.#pending.set(key, { item, timer });
  }

  flush(): void {
    if (this.#pending.size === 0) return;
    const now = Date.now();
    for (const [key, pending] of [...this.#pending]) {
      clearTimeout(pending.timer);
      this.#pending.delete(key);
      this.#send(key, pending.item, now);
    }
  }

  /** Drops waiting items and rate history (host teardown). */
  clear(): void {
    for (const pending of this.#pending.values()) clearTimeout(pending.timer);
    this.#pending.clear();
    this.#lastEmit.clear();
  }

  #fire(key: string): void {
    const pending = this.#pending.get(key);
    if (!pending) return;
    this.#pending.delete(key);
    this.#send(key, pending.item, Date.now());
  }

  #send(key: string, item: T, now: number): void {
    this.#lastEmit.set(key, now);
    if (this.#lastEmit.size > 1024) {
      for (const [other, at] of this.#lastEmit) if (now - at >= this.#interval) this.#lastEmit.delete(other);
    }
    this.#emit(item);
  }
}

/**
 * `<package version>+<first 8 hex of sha256(bundle)>`, hashed once when OMP imports this module, so a bridge
 * installed later never changes what a running bridge reports; the hash is left out when the file cannot be read.
 */
export const BRIDGE_VERSION = ((): string => {
  try {
    return `${packageJson.version}+${createHash("sha256").update(readFileSync(import.meta.path)).digest("hex").slice(0, 8)}`;
  } catch {
    // Unreadable bundle: version only.
    return packageJson.version;
  }
})();
