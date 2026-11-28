import type { TerminalKeyCode } from "@omp-mobile/native-ui";

/** Bytes for KeyRow chips that send a fixed sequence; `ctrl` (modifier latch) and `paste` are handled by the screen. */
export const KEY_BYTES: Record<Exclude<TerminalKeyCode, "ctrl" | "paste">, string> = {
  esc: "\x1b",
  tab: "\t",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  "ctrl-c": "\x03",
  "ctrl-d": "\x04",
  "ctrl-z": "\x1a",
  "ctrl-l": "\x0c",
};

/**
 * Applies a latched Ctrl to the first typed character: letters and `@[\]^_` map to their C0 code
 * (char code & 0x1f), `?` to DEL, space to NUL. Other input passes through unchanged.
 */
export function withCtrl(data: string): string {
  const first = data[0];
  if (first === undefined) return data;
  const rest = data.slice(1);
  if (first === "?") return `\x7f${rest}`;
  if (first === " ") return `\x00${rest}`;
  const upper = first.toUpperCase();
  const code = upper.charCodeAt(0);
  if (upper.length === 1 && code >= 0x40 && code <= 0x5f) return String.fromCharCode(code & 0x1f) + rest;
  return data;
}
