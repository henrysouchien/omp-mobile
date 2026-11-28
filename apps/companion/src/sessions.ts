import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { IsoTimestamp, type SavedSessionSummary } from "@omp-mobile/contracts";
import { realpathOrResolved } from "./config";
import type { RecapLookup, RecapResult } from "./recaps";

/** OMP reads this much of each file to list it (session-listing.ts); enough for the title slot and the header. */
const HEADER_BYTES = 4096;
/** `turns` is counted only for files below this size; larger ones report null. */
const TURN_SCAN_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_LISTED_SESSIONS = 50;

/** OMP's default sessions root: `$XDG_DATA_HOME/omp/sessions` when `$XDG_DATA_HOME/omp` exists, else `~/.omp/agent/sessions`. */
export function defaultSessionsDir(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  const xdg = env.XDG_DATA_HOME;
  if (xdg && existsSync(join(xdg, "omp"))) return join(xdg, "omp", "sessions");
  return join(home, ".omp", "agent", "sessions");
}

function within(root: string, path: string): string | null {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)) ? rel : null;
}

/**
 * OMP 18.3.5's session bucket name for a cwd (coding-agent/src/session/session-paths.ts): paths are canonicalized
 * with realpath; under `$HOME` → `-<rel>`, under `os.tmpdir()` → `-tmp-<rel>`, otherwise `--<abs without leading />--`,
 * with `/`, `\` and `:` replaced by `-`. On macOS `/tmp/x` is `/private/tmp/x` (not under `$TMPDIR`), so it is `--private-tmp-x--`.
 */
export function encodeSessionDirName(cwd: string, home = homedir(), tempRoot = tmpdir()): string {
  const canonical = realpathOrResolved(cwd);
  const encode = (s: string) => s.replace(/[/\\:]/g, "-");
  const underHome = within(realpathOrResolved(home), canonical);
  if (underHome !== null) return underHome === "" ? "-" : `-${encode(underHome)}`;
  const underTemp = within(realpathOrResolved(tempRoot), canonical);
  if (underTemp !== null) return underTemp === "" ? "-tmp" : `-tmp-${encode(underTemp)}`;
  return `--${encode(canonical.replace(/^[/\\]/, ""))}--`;
}

/**
 * Whether `sessionFile` is a file directly inside `cwd`'s session bucket, with symlinks followed on both sides (a file
 * that does not exist yet is resolved through its parent directory). Client-supplied session paths must pass this
 * before OMP is told to open them.
 */
export function isInSessionBucket(sessionsDir: string, cwd: string, sessionFile: string, home = homedir(), tempRoot = tmpdir()): boolean {
  const bucket = realpathOrResolved(join(sessionsDir, encodeSessionDirName(cwd, home, tempRoot)));
  const resolved = resolve(sessionFile);
  let file: string;
  try {
    file = realpathSync(resolved);
  } catch {
    file = join(realpathOrResolved(dirname(resolved)), basename(resolved));
  }
  return dirname(file) === bucket;
}

interface ParsedHeader {
  id: string;
  cwd: string;
  title: string | null;
}

function readHead(file: string): string {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const read = readSync(fd, buffer, 0, HEADER_BYTES, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Title slot (line 1, `type:"title"`) + the first `type:"session"` header line; null when there is no header. */
function parseHeader(head: string): ParsedHeader | null {
  let slotTitle: string | null = null;
  // The last line may be cut at HEADER_BYTES; a truncated line fails JSON.parse and is ignored.
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; title?: unknown; id?: unknown; cwd?: unknown };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "title") {
      if (typeof entry.title === "string" && entry.title.trim()) slotTitle = entry.title;
      continue;
    }
    if (entry.type === "session") {
      if (typeof entry.id !== "string" || !entry.id || typeof entry.cwd !== "string" || !entry.cwd) return null;
      const headerTitle = typeof entry.title === "string" && entry.title.trim() ? entry.title : null;
      return { id: entry.id, cwd: entry.cwd, title: slotTitle ?? headerTitle };
    }
  }
  return null;
}

/** `firstMessage` is cut to this many characters (one line; the phone shows it as a row title). */
const FIRST_MESSAGE_MAX_CHARS = 200;

const USER_MESSAGE_PREFIX = '{"type":"message"';
const USER_ROLE = '"message":{"role":"user"';

/** OMP's listing `firstMessage` (session-listing.ts `textContent(content, " ")`): text blocks joined, one line, capped. */
function userMessageText(line: string): string | null {
  let entry: { message?: { content?: unknown } };
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  const content = entry.message?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((block: { type?: unknown; text?: unknown }) =>
              block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
            )
            .join(" ")
        : "";
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine ? oneLine.slice(0, FIRST_MESSAGE_MAX_CHARS) : null;
}

/**
 * User turns (`type:"message"` entries whose role is `user`; substring checks, no per-line JSON parse) and the first
 * one's text. `turns` is null when `countTurns` is false: only the first message is looked for in `text`.
 */
function scanUserMessages(text: string, countTurns: boolean): { turns: number | null; firstMessage: string | null } {
  let turns = 0;
  let firstMessage: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.startsWith(USER_MESSAGE_PREFIX) || !line.includes(USER_ROLE)) continue;
    turns++;
    firstMessage ??= userMessageText(line);
    if (!countTurns && firstMessage !== null) break;
  }
  return { turns: countTurns ? turns : null, firstMessage };
}

/** Metadata only: a missing/unreadable session is not an activity update. */
export function sampleSessionUpdatedAt(file: string): string | undefined {
  try {
    const stat = statSync(file);
    const date = new Date(stat.mtimeMs);
    if (!stat.isFile() || !Number.isFinite(date.getTime())) return undefined;
    const timestamp = IsoTimestamp.safeParse(date.toISOString());
    return timestamp.success ? timestamp.data : undefined;
  } catch {
    return undefined;
  }
}

export interface ListSessionsOptions {
  sessionsDir: string;
  cwd: string;
  /** `sessionFile`s of live hosts; both sides are compared after realpath (a symlinked sessions root still matches). */
  liveSessionFiles: ReadonlySet<string>;
  home?: string;
  tempRoot?: string;
  limit?: number;
  recaps?: RecapLookup;
}

/**
 * Read-only listing of `<sessionsDir>/<encoded cwd>/*.jsonl`, newest (last modified) first. `timestamp` is the
 * file's last-modified time. Files without a parsable session header, hidden files (`.…lock…`), `.bak` files and
 * artifact subdirectories are skipped.
 */
export function listSavedSessions(opts: ListSessionsOptions): SavedSessionSummary[] {
  const dir = join(opts.sessionsDir, encodeSessionDirName(opts.cwd, opts.home, opts.tempRoot));
  const liveFiles = new Set([...opts.liveSessionFiles].map((file) => realpathOrResolved(file)));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const candidates: { file: string; mtimeMs: number; size: number }[] = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl") || name.startsWith(".") || name.includes(".bak")) continue;
    const file = join(dir, name);
    try {
      const stat = statSync(file);
      if (stat.isFile()) candidates.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      // Removed while listing.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = opts.limit ?? MAX_LISTED_SESSIONS;
  const out: SavedSessionSummary[] = [];
  for (const candidate of candidates) {
    if (out.length >= limit) break;
    let header: ParsedHeader | null;
    let scan: { turns: number | null; firstMessage: string | null } = { turns: null, firstMessage: null };
    try {
      const head = readHead(candidate.file);
      header = parseHeader(head);
      // Large files are not read whole: their first message is found only if it sits in the header bytes.
      if (header) {
        scan =
          candidate.size < TURN_SCAN_MAX_BYTES
            ? scanUserMessages(readFileSync(candidate.file, "utf8"), true)
            : scanUserMessages(head, false);
      }
    } catch {
      continue;
    }
    // Only headers belonging to this already-authorized project may be enriched/listed.
    if (!header || realpathOrResolved(header.cwd) !== realpathOrResolved(opts.cwd)) continue;
    out.push({
      sessionFile: candidate.file,
      id: header.id,
      title: header.title,
      firstMessage: scan.firstMessage,
      timestamp: new Date(candidate.mtimeMs).toISOString(),
      cwd: header.cwd,
      turns: scan.turns,
      live: liveFiles.has(realpathOrResolved(candidate.file)),
    });
  }
  if (opts.recaps) {
    const values = new Map<string, RecapResult>();
    for (const session of out) {
      const key = JSON.stringify([session.id, realpathOrResolved(session.cwd)]);
      if (!values.has(key)) values.set(key, opts.recaps.latest(session.id, session.cwd));
      const recap = values.get(key);
      if (recap !== undefined) session.latestRecap = recap;
    }
  }
  return out;
}
