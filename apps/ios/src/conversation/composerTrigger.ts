import type { FileListEntry } from "@omp-mobile/contracts";
import type { ComposerSelection, MentionPopoverItem } from "@omp-mobile/native-ui";

/**
 * What the composer's cursor is typing, as T3's shared `detectComposerTrigger` (`packages/shared/src/composerTrigger.ts`)
 * reads it: the token that ends at a collapsed cursor. `command` is a `/name` that opens the draft (OMP runs a slash
 * command only at the start of a message); `path` is an `@` mention anywhere (OMP expands `@path` on send). `query` is
 * the text between the trigger and the cursor; `rangeStart`/`rangeEnd` span the whole token (through the rest of the
 * word after the cursor), which a pick replaces.
 */
export interface ComposerTrigger {
  readonly kind: "command" | "path";
  readonly query: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
}

const WHITESPACE = /\s/;
/** A mention's quote: OMP's `"` or the `“`/`”` iOS smart quotes type for it. */
const QUOTE = /["“”]/;

/** The trigger under a collapsed selection, else null (a ranged selection, or a token that is neither). */
export function detectComposerTrigger(value: string, selection: ComposerSelection): ComposerTrigger | null {
  if (selection.start !== selection.end) return null;
  const cursor = Math.max(0, Math.min(selection.end, value.length));
  const before = value.slice(0, cursor);
  const quoted = quotedMention(value, before);
  if (quoted) return quoted;
  let start = cursor;
  while (start > 0 && !WHITESPACE.test(value[start - 1]!)) start -= 1;
  let end = cursor;
  while (end < value.length && !WHITESPACE.test(value[end]!)) end += 1;
  const token = value.slice(start, cursor);
  if (start === 0 && token.startsWith("/")) return { kind: "command", query: token.slice(1), rangeStart: 0, rangeEnd: end };
  if (token.startsWith("@")) return { kind: "path", query: token.slice(1), rangeStart: start, rangeEnd: end };
  return null;
}

/**
 * OMP's `@"path with spaces"` form while its quote is still open before the cursor (OMP's TUI `extractQuotedPrefix`):
 * the token then runs across spaces from `@"` to the cursor, and on through the closing quote when one follows. iOS
 * smart quotes (`“`, `”`) count as `"`; a pick rewrites the whole token with ASCII quotes.
 */
function quotedMention(value: string, before: string): ComposerTrigger | null {
  let quoteStart = -1;
  let open = false;
  for (let i = 0; i < before.length; i += 1) {
    if (!QUOTE.test(before[i]!)) continue;
    open = !open;
    if (open) quoteStart = i;
  }
  if (!open) return null;
  const at = quoteStart - 1;
  if (at < 0 || before[at] !== "@" || (at > 0 && !WHITESPACE.test(before[at - 1]!))) return null;
  const query = before.slice(quoteStart + 1);
  if (query.includes("\n")) return null;
  let close = before.length;
  while (close < value.length && !QUOTE.test(value[close]!) && value[close] !== "\n") close += 1;
  let end: number;
  if (close < value.length && value[close] !== "\n") {
    end = close + 1;
  } else {
    end = before.length;
    while (end < value.length && !WHITESPACE.test(value[end]!)) end += 1;
  }
  return { kind: "path", query, rangeStart: at, rangeEnd: end };
}

/** OMP's mention for a picked entry: `@path`, quoted when it holds a space; a directory ends in `/`, its quote open. */
export function mentionText(path: string, kind: "file" | "dir"): string {
  const value = kind === "dir" && !path.endsWith("/") ? `${path}/` : path;
  if (!value.includes(" ")) return `@${value}`;
  return kind === "dir" ? `@"${value}` : `@"${value}"`;
}

/** A listed entry as OMP's TUI shows it: the name (a folder's with `/`), its parent folder muted after it. */
export function mentionItem(entry: FileListEntry): MentionPopoverItem {
  const slash = entry.path.lastIndexOf("/");
  const name = entry.path.slice(slash + 1);
  return {
    key: entry.path,
    label: entry.kind === "dir" ? `${name}/` : name,
    detail: slash === -1 ? undefined : entry.path.slice(0, slash),
    kind: entry.kind,
    accessibilityLabel: `${entry.kind === "dir" ? "Folder" : "File"} ${entry.path}`,
  };
}

/**
 * `text` with the iOS smart quotes (`“`, `”`) of each `@"…"` mention written as OMP's ASCII `"`, which is all OMP
 * expands; quotes in prose are left alone.
 */
export function normalizeMentionQuotes(text: string): string {
  if (!/[“”]/.test(text)) return text;
  return text.replace(
    /(^|\s)@["“”]([^"“”\n]*)(["“”]?)/g,
    (_match, lead: string, path: string, close: string) => `${lead}@"${path}${close ? '"' : ""}`,
  );
}

/**
 * The draft with the trigger's token replaced by `text`, and where the cursor lands. With `trailingSpace` (a file, a
 * command) the cursor ends past one space, reusing a space that already follows the token; a directory keeps the cursor
 * right after it, so typing continues into the folder (OMP's TUI adds no space after a directory either).
 */
export function replaceTrigger(
  value: string,
  trigger: ComposerTrigger,
  text: string,
  trailingSpace: boolean,
): { readonly value: string; readonly cursor: number } {
  const after = value.slice(trigger.rangeEnd);
  const inserted = trailingSpace && !/^\s/.test(after) ? `${text} ` : text;
  const cursor = trigger.rangeStart + inserted.length + (trailingSpace && inserted === text ? 1 : 0);
  return { value: value.slice(0, trigger.rangeStart) + inserted + after, cursor };
}
