import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { FILE_LIST_LIMIT, FILE_LIST_QUERY_MAX, type FileListEntry, type FileListResponse } from "@omp-mobile/contracts";
import { canonicalPath } from "./config";
import { FileReadError, isWithin, sensitivePaths, type SensitivePaths } from "./files";

/** Entries one walk collects before it stops (`truncated`). */
const WALK_MAX_ENTRIES = 25_000;
/** Longest one walk runs before it stops (`truncated`). */
const WALK_BUDGET_MS = 2_000;
/** How long a root's walk is reused. */
const WALK_TTL_MS = 30_000;

/** One compiled `.gitignore` line, matched against paths relative to the directory holding that `.gitignore`. */
interface IgnoreRule {
  regex: RegExp;
  negate: boolean;
  dirOnly: boolean;
  /** POSIX directory of the `.gitignore` relative to the walk root; `""` at the root. */
  base: string;
}

/** A glob from a `.gitignore` line as a regex body (`*`, `?`, `[…]`, `**`, backslash escapes). */
function globSource(glob: string): string {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] !== "*") {
        source += "[^/]*";
        continue;
      }
      const leading = i === 0 || glob[i - 1] === "/";
      if (leading && i + 2 === glob.length) {
        source += ".*";
      } else if (leading && glob[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
        continue;
      } else {
        source += "[^/]*";
      }
      i += 1;
    } else if (c === "?") {
      source += "[^/]";
    } else if (c === "[") {
      const close = glob.indexOf("]", i + 2);
      if (close < 0) {
        source += "\\[";
        continue;
      }
      let body = glob.slice(i + 1, close).replace(/\\/g, "\\\\");
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      source += `[${body}]`;
      i = close;
    } else if (c === "\\" && i + 1 < glob.length) {
      source += glob[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    } else {
      source += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  return source;
}

/** Git's `.gitignore` rules (gitignore(5)): comments, `!` negation, trailing-`/` directories, anchoring on an inner `/`. */
function parseGitignore(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    while (line.endsWith(" ") && !line.endsWith("\\ ")) line = line.slice(0, -1);
    if (line === "" || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1);
    else if (line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    const source = globSource(line);
    rules.push({ regex: new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`), negate, dirOnly, base });
  }
  return rules;
}

/** Git's verdict for `rel` (POSIX, relative to the walk root): the last matching rule wins. */
function isIgnored(rules: readonly IgnoreRule[], rel: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (rule.base !== "" && !rel.startsWith(`${rule.base}/`)) continue;
    if (rule.regex.test(rule.base === "" ? rel : rel.slice(rule.base.length + 1))) ignored = !rule.negate;
  }
  return ignored;
}

interface Walk {
  entries: { path: string; kind: FileListEntry["kind"] }[];
  /** The walk stopped at its entry or time cap. */
  truncated: boolean;
}

export interface WorkspaceIndexOptions {
  maxEntries?: number;
  budgetMs?: number;
  ttlMs?: number;
  /** Clock for the walk budget and the cache TTL (tests). */
  now?: () => number;
}

/**
 * Walks of workspace roots, reused for `ttlMs` per root and home (concurrent requests share one walk). A walk is
 * breadth-first so a capped walk keeps the shallow entries, follows `.gitignore` files (each applies below its own
 * directory), never enters `.git` or `node_modules`, and leaves out credential locations (`sensitivePaths`). Symlinks
 * are listed, never followed, and only when their target is neither sensitive nor outside home and the root.
 */
export class WorkspaceIndex {
  private readonly cache = new Map<string, { at: number; walk: Promise<Walk> }>();
  private readonly maxEntries: number;
  private readonly budgetMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: WorkspaceIndexOptions = {}) {
    this.maxEntries = options.maxEntries ?? WALK_MAX_ENTRIES;
    this.budgetMs = options.budgetMs ?? WALK_BUDGET_MS;
    this.ttlMs = options.ttlMs ?? WALK_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  /** `root` and `home` are canonical. `cached` is true when a walk within the TTL (done or still running) is reused. */
  walk(root: string, home: string): { walk: Promise<Walk>; cached: boolean } {
    const now = this.now();
    for (const [key, cached] of this.cache) if (now - cached.at >= this.ttlMs) this.cache.delete(key);
    const key = `${root}\0${home}`;
    const cached = this.cache.get(key);
    if (cached) return { walk: cached.walk, cached: true };
    const walk = this.run(root, home);
    this.cache.set(key, { at: now, walk });
    walk.catch(() => this.cache.delete(key));
    return { walk, cached: false };
  }

  private async run(root: string, home: string): Promise<Walk> {
    const started = this.now();
    const sensitive = await sensitivePaths(home);
    const entries: Walk["entries"] = [];
    const queue: { abs: string; rel: string; rules: readonly IgnoreRule[] }[] = [{ abs: root, rel: "", rules: [] }];
    for (let next = 0; next < queue.length; next++) {
      if (this.now() - started >= this.budgetMs) return { entries, truncated: true };
      const dir = queue[next]!;
      let names;
      try {
        names = await readdir(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      let rules = dir.rules;
      if (names.some((d) => d.name === ".gitignore" && d.isFile())) {
        const text = await readFile(join(dir.abs, ".gitignore"), "utf8").catch(() => "");
        rules = [...rules, ...parseGitignore(text, dir.rel)];
      }
      names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const d of names) {
        // Never entered or listed, ignored or not.
        if (d.name === ".git" || d.name === "node_modules") continue;
        const abs = join(dir.abs, d.name);
        const rel = dir.rel ? `${dir.rel}/${d.name}` : d.name;
        let kind: FileListEntry["kind"];
        if (d.isDirectory()) kind = "dir";
        else if (d.isFile()) kind = "file";
        else if (d.isSymbolicLink()) {
          const target = await symlinkKind(abs, root, home, sensitive);
          if (!target) continue;
          kind = target;
        } else continue;
        if (isIgnored(rules, rel, kind === "dir") || sensitive.matches(abs)) continue;
        entries.push({ path: rel, kind });
        if (entries.length >= this.maxEntries) return { entries, truncated: true };
        if (d.isDirectory() && !sensitive.coversTree(abs)) queue.push({ abs, rel, rules });
      }
    }
    return { entries, truncated: false };
  }
}

/** A symlink's target kind, or null when it dangles, is sensitive, or leaves home and the root. */
async function symlinkKind(abs: string, root: string, home: string, sensitive: SensitivePaths): Promise<FileListEntry["kind"] | null> {
  try {
    const real = canonicalPath(await realpath(abs));
    if (sensitive.matches(real) || !(isWithin(home, real) || isWithin(root, real))) return null;
    const info = await stat(real);
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

/** Word starts: after a separator, or a lower→upper camelCase step. */
const SEPARATOR = /[/\\\-_. ]/;

/**
 * Fuzzy subsequence score of lowercase `query` in `text` (`lower` is `text` lowercased), or null when `query` is not a
 * subsequence. Each matched character earns 1, more when it continues a run, starts the text or a word; skipped
 * characters cost a little. Every start position of the first character is tried, the rest matched greedily.
 */
function subsequenceScore(text: string, lower: string, query: string): number | null {
  let best: number | null = null;
  for (let start = lower.indexOf(query[0]!); start >= 0; start = lower.indexOf(query[0]!, start + 1)) {
    let score = 0;
    let at = start;
    let prev = -2;
    for (let q = 0; q < query.length; q++) {
      const index = q === 0 ? start : lower.indexOf(query[q]!, at);
      if (index < 0) {
        score = -Infinity;
        break;
      }
      score += 1;
      if (index === prev + 1) score += 5;
      if (index === 0) score += 6;
      else if (SEPARATOR.test(lower[index - 1]!)) score += 4;
      else if (text[index] !== lower[index] && text[index - 1] === lower[index - 1]) score += 3;
      score -= Math.min(index - at, 12) * 0.2;
      prev = index;
      at = index + 1;
    }
    if (score !== -Infinity && (best === null || score > best)) best = score;
  }
  return best;
}

/**
 * Whether a short query (≤ `SHORT_QUERY_MAX` characters) hits `lower` strongly enough to list: its first two characters
 * (the whole query when shorter) side by side at a word start. Otherwise `pl` fills the list with scattered
 * subsequences (`apply.ts`, `deploy.sh`, `api/client.ts`).
 */
function strongShortMatch(text: string, lower: string, query: string): boolean {
  const head = query.slice(0, 2);
  for (let index = lower.indexOf(head); index >= 0; index = lower.indexOf(head, index + 1)) {
    if (index === 0 || SEPARATOR.test(lower[index - 1]!)) return true;
    if (text[index] !== lower[index] && text[index - 1] === lower[index - 1]) return true;
  }
  return false;
}

/** Queries this short must hit at a word start (`strongShortMatch`). */
const SHORT_QUERY_MAX = 3;

/**
 * How well `path` (a `kind` entry) matches lowercase `query`, or null for no match. A query without `/` is scored on
 * the basename first (doubled, plus prefix and exact bonuses; a file whose name without its extension equals the
 * query counts as exact, and a file's prefix or exact name edges out a folder's), falling back to the whole path; one
 * with `/` on the whole path. A short query lists only word-start hits. Deeper and longer paths rank slightly lower.
 */
function fuzzyPathScore(path: string, kind: FileListEntry["kind"], query: string): number | null {
  const short = query.length <= SHORT_QUERY_MAX;
  const name = basename(path);
  const lowerName = name.toLowerCase();
  let nameScore = query.includes("/") ? null : subsequenceScore(name, lowerName, query);
  if (nameScore !== null && short && !strongShortMatch(name, lowerName, query)) nameScore = null;
  let score: number;
  if (nameScore !== null) {
    score = nameScore * 2 + 10;
    const dot = lowerName.lastIndexOf(".");
    const stem = kind === "file" && dot > 0 ? lowerName.slice(0, dot) : null;
    const exact = lowerName === query || stem === query;
    const prefix = exact || lowerName.startsWith(query);
    if (exact) score += 50;
    else if (prefix) score += 20;
    if (prefix && kind === "file") score += 1;
  } else {
    const lowerPath = path.toLowerCase();
    const pathScore = subsequenceScore(path, lowerPath, query);
    if (pathScore === null || (short && !strongShortMatch(path, lowerPath, query))) return null;
    score = pathScore;
    if (lowerPath.startsWith(query)) score += 10;
  }
  const depth = path.split("/").length - 1;
  return Math.round((score - depth * 0.5 - path.length * 0.01) * 100) / 100;
}

export interface ListWorkspaceEntriesOptions {
  /** Workspace roots a request may name as `root` (configured projects and live host cwds). */
  roots: readonly string[];
  /** The root to list; must be one of `roots`. */
  root: string;
  query: string;
  /** The home directory: its credential locations are left out. */
  home: string;
  limit?: number;
  /** Shared walk cache; defaults to a process-wide one. */
  index?: WorkspaceIndex;
  /** Told whether the root's walk ran for this request (`cold`) or a cached one was reused; not called without a walk. */
  onWalk?: (walk: "cold" | "cached") => void;
}

const sharedIndex = new WorkspaceIndex();

/**
 * Fuzzy file and directory matches under one allowed workspace root, best first, at most `limit`
 * (`FILE_LIST_LIMIT`). An empty (or blank) query lists nothing without walking.
 */
export async function listWorkspaceEntries(opts: ListWorkspaceEntriesOptions): Promise<FileListResponse> {
  if (!opts.root.startsWith("/")) throw new FileReadError("invalid-request", "root must be an absolute path");
  if (opts.query.length > FILE_LIST_QUERY_MAX) throw new FileReadError("invalid-request", `query is longer than ${FILE_LIST_QUERY_MAX} characters`);
  const requestRoot = canonicalPath(opts.root);
  const matched = opts.roots.find((root) => canonicalPath(root) === requestRoot);
  if (matched === undefined) throw new FileReadError("forbidden", "root is not a configured project or a live host's directory", "unknown-root");

  const query = opts.query.trim().toLowerCase();
  if (query === "") return { root: matched, query: opts.query, entries: [], truncated: false };
  const limit = Math.min(opts.limit ?? FILE_LIST_LIMIT, FILE_LIST_LIMIT);
  const { walk: pending, cached } = (opts.index ?? sharedIndex).walk(requestRoot, canonicalPath(opts.home));
  opts.onWalk?.(cached ? "cached" : "cold");
  const walk = await pending;
  const scored: (FileListEntry & { score: number })[] = [];
  for (const entry of walk.entries) {
    const score = fuzzyPathScore(entry.path, entry.kind, query);
    if (score !== null) scored.push({ ...entry, score });
  }
  // Equal scores: files before folders, then shorter paths, then by path.
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.kind === b.kind ? 0 : a.kind === "file" ? -1 : 1) ||
      a.path.length - b.path.length ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  return { root: matched, query: opts.query, entries: scored.slice(0, limit), truncated: walk.truncated || scored.length > limit };
}
