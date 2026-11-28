import { isAskCancelled, type ToolCallView } from "@omp-mobile/contracts";
import { diffWordsWithSpace } from "diff";

/**
 * Pure models behind the diff and changed-files surfaces. Unified hunks are what the contract carries
 * (`EditedFile.diff`: `@@ -a,b +c,d @@` hunks, no file headers); headers are tolerated and skipped.
 */

/**
 * First line a `read` selector opens at: `50`, `50-200`, `50+150`, `5-16,960-973` → the leading number.
 * Tail (`-60`), `raw` and `conflicts` selectors name no line.
 */
export function readSelectorLine(selector: string | undefined): number | undefined {
  const match = selector ? /^(\d+)(?=$|[-+,])/.exec(selector) : null;
  const line = match ? Number(match[1]) : 0;
  return line >= 1 ? line : undefined;
}

export interface DiffRange {
  readonly start: number;
  readonly end: number;
}

export type DiffChange = "add" | "del" | "context";

export type DiffRow =
  | {
      readonly kind: "file";
      readonly key: string;
      readonly path: string;
      readonly sourcePath?: string;
      readonly additions: number;
      readonly deletions: number;
    }
  | { readonly kind: "hunk"; readonly key: string; readonly header: string }
  | {
      readonly kind: "line";
      readonly key: string;
      readonly change: DiffChange;
      readonly oldLine?: number;
      readonly newLine?: number;
      readonly text: string;
      /** Word-level changed spans (T3 `computeWordAltDiffRanges`), only on paired add/del lines. */
      readonly ranges: readonly DiffRange[];
    }
  | { readonly kind: "note"; readonly key: string; readonly text: string };

export interface DiffViewFile {
  readonly path: string;
  readonly sourcePath?: string;
  /** Unified hunks, oldest first (one per edit of the file). */
  readonly diffs: readonly string[];
  /** Header counts; counted from the hunks when omitted. */
  readonly additions?: number;
  readonly deletions?: number;
}

/** `+`/`-` line counts of parsed rows. */
export function countChanges(rows: readonly DiffRow[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const row of rows) {
    if (row.kind !== "line") continue;
    if (row.change === "add") additions += 1;
    else if (row.change === "del") deletions += 1;
  }
  return { additions, deletions };
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;
const FILE_HEADER = /^(?:diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |similarity index |rename (?:from|to) )/;
/** T3 skips word diffs on very long lines; the cost is quadratic. */
const MAX_WORD_DIFF_LINE = 1000;

/** Rows for one file's hunks; `keyPrefix` keeps keys unique across files and edits. */
export function parseUnifiedDiff(diff: string, keyPrefix = ""): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let index = 0;
  const lines = diff.replace(/\n$/, "").split("\n");
  for (const raw of lines) {
    const key = `${keyPrefix}${index}`;
    index += 1;
    const hunk = HUNK_HEADER.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "hunk", key, header: raw });
      continue;
    }
    if (FILE_HEADER.test(raw)) continue;
    if (raw.startsWith("\\")) {
      rows.push({ kind: "note", key, text: raw.slice(1).trim() });
      continue;
    }
    const marker = raw[0];
    const text = raw.slice(1);
    if (marker === "+") {
      rows.push({ kind: "line", key, change: "add", newLine, text, ranges: [] });
      newLine += 1;
    } else if (marker === "-") {
      rows.push({ kind: "line", key, change: "del", oldLine, text, ranges: [] });
      oldLine += 1;
    } else {
      // A context line (or a stray line without a marker, e.g. an empty trailing line).
      rows.push({ kind: "line", key, change: "context", oldLine, newLine, text: marker === " " ? text : raw, ranges: [] });
      oldLine += 1;
      newLine += 1;
    }
  }
  return withWordRanges(rows);
}

/** Pairs each change block's i-th deletion with its i-th addition and marks the words that differ. */
function withWordRanges(rows: DiffRow[]): DiffRow[] {
  let index = 0;
  while (index < rows.length) {
    const row = rows[index]!;
    if (row.kind !== "line" || row.change !== "del") {
      index += 1;
      continue;
    }
    const delStart = index;
    while (index < rows.length && isChange(rows[index]!, "del")) index += 1;
    const addStart = index;
    while (index < rows.length && isChange(rows[index]!, "add")) index += 1;
    const pairs = Math.min(addStart - delStart, index - addStart);
    for (let pair = 0; pair < pairs; pair += 1) {
      const del = rows[delStart + pair] as Extract<DiffRow, { kind: "line" }>;
      const add = rows[addStart + pair] as Extract<DiffRow, { kind: "line" }>;
      const ranges = wordDiffRanges(del.text, add.text);
      rows[delStart + pair] = { ...del, ranges: ranges.deletion };
      rows[addStart + pair] = { ...add, ranges: ranges.addition };
    }
  }
  return rows;
}

function isChange(row: DiffRow, change: DiffChange): boolean {
  return row.kind === "line" && row.change === change;
}

/** Word-level spans that differ between a deleted and an added line (merged when ≤ 1 char apart). */
export function wordDiffRanges(
  deletionLine: string,
  additionLine: string,
): { readonly deletion: readonly DiffRange[]; readonly addition: readonly DiffRange[] } {
  if (
    (deletionLine.length === 0 && additionLine.length === 0) ||
    deletionLine.length > MAX_WORD_DIFF_LINE ||
    additionLine.length > MAX_WORD_DIFF_LINE
  ) {
    return { deletion: [], addition: [] };
  }
  const deletion: DiffRange[] = [];
  const addition: DiffRange[] = [];
  let delOffset = 0;
  let addOffset = 0;
  for (const part of diffWordsWithSpace(deletionLine, additionLine)) {
    const length = part.value.length;
    if (part.removed) {
      pushRange(deletion, delOffset, delOffset + length);
      delOffset += length;
    } else if (part.added) {
      pushRange(addition, addOffset, addOffset + length);
      addOffset += length;
    } else {
      delOffset += length;
      addOffset += length;
    }
  }
  // Whole-line rewrites highlight nothing extra: the row tint already says it all.
  return {
    deletion: coversAll(deletion, deletionLine) ? [] : deletion,
    addition: coversAll(addition, additionLine) ? [] : addition,
  };
}

function pushRange(ranges: DiffRange[], start: number, end: number): void {
  if (end <= start) return;
  const previous = ranges.at(-1);
  if (previous && start - previous.end <= 1) {
    ranges[ranges.length - 1] = { start: previous.start, end };
    return;
  }
  ranges.push({ start, end });
}

function coversAll(ranges: readonly DiffRange[], line: string): boolean {
  return ranges.length === 1 && ranges[0]!.start === 0 && ranges[0]!.end >= line.trimEnd().length;
}

/** Splits `text` into plain and highlighted segments by `ranges` (sorted, non-overlapping). */
export function splitByRanges(text: string, ranges: readonly DiffRange[]): { text: string; changed: boolean }[] {
  if (ranges.length === 0) return [{ text, changed: false }];
  const segments: { text: string; changed: boolean }[] = [];
  let offset = 0;
  for (const range of ranges) {
    if (range.start > offset) segments.push({ text: text.slice(offset, range.start), changed: false });
    segments.push({ text: text.slice(range.start, range.end), changed: true });
    offset = range.end;
  }
  if (offset < text.length) segments.push({ text: text.slice(offset), changed: false });
  return segments;
}

/** Flat rows for a multi-file diff screen: a header per file, then its hunks. */
export function buildDiffRows(files: readonly DiffViewFile[]): DiffRow[] {
  const rows: DiffRow[] = [];
  files.forEach((file, fileIndex) => {
    const body = file.diffs.flatMap((diff, diffIndex) => parseUnifiedDiff(diff, `${fileIndex}:${diffIndex}:`));
    const counted = file.additions === undefined || file.deletions === undefined ? countChanges(body) : null;
    rows.push({
      kind: "file",
      key: `file:${fileIndex}:${file.path}`,
      path: file.path,
      ...(file.sourcePath ? { sourcePath: file.sourcePath } : {}),
      additions: file.additions ?? counted!.additions,
      deletions: file.deletions ?? counted!.deletions,
    });
    if (body.length === 0) {
      rows.push({
        kind: "note",
        key: `${fileIndex}:empty`,
        text: file.sourcePath ? "Moved without content changes" : "No textual changes",
      });
    }
    rows.push(...body);
  });
  return rows;
}

// ── Changed-files tree ──────────────────────────────────────────────────────

export interface FileStat {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export type FileTreeNode =
  | {
      readonly type: "dir";
      /** Display name; single-child directory chains are compressed (`src/components`). */
      readonly name: string;
      readonly path: string;
      readonly additions: number;
      readonly deletions: number;
      readonly children: readonly FileTreeNode[];
    }
  | { readonly type: "file"; readonly name: string; readonly path: string; readonly additions: number; readonly deletions: number };

interface MutableDir {
  readonly dirs: Map<string, MutableDir>;
  readonly files: FileStat[];
}

/** T3 web `buildTurnDiffTree`: directories first, compressed chains, stats rolled up. */
export function buildFileTree(files: readonly FileStat[]): FileTreeNode[] {
  const root: MutableDir = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/").filter((part) => part.length > 0);
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let next = dir.dirs.get(part);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.push(file);
  }
  return toNodes(root, "");
}

function toNodes(dir: MutableDir, prefix: string): FileTreeNode[] {
  const dirs = [...dir.dirs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, child]): FileTreeNode => {
      let displayName = name;
      let current = child;
      let path = `${prefix}${name}`;
      // Compress `a/b/c` while each level holds exactly one directory and no files.
      while (current.files.length === 0 && current.dirs.size === 1) {
        const [nextName, next] = [...current.dirs.entries()][0]!;
        displayName = `${displayName}/${nextName}`;
        path = `${path}/${nextName}`;
        current = next;
      }
      const children = toNodes(current, `${path}/`);
      return {
        type: "dir",
        name: displayName,
        path,
        additions: children.reduce((sum, node) => sum + node.additions, 0),
        deletions: children.reduce((sum, node) => sum + node.deletions, 0),
        children,
      };
    });
  const files = [...dir.files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((file): FileTreeNode => ({
      type: "file",
      name: file.path.split("/").at(-1) ?? file.path,
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
    }));
  return [...dirs, ...files];
}

// ── Text helpers for tool detail panes ──────────────────────────────────────

/** Last `count` lines of `text` (trailing newline ignored) and how many were cut. */
export function tailLines(text: string, count: number): { text: string; hidden: number } {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length <= count) return { text: lines.join("\n"), hidden: 0 };
  return { text: lines.slice(-count).join("\n"), hidden: lines.length - count };
}

/** First `count` lines of `text` and how many were cut. */
export function headLines(text: string, count: number): { text: string; hidden: number } {
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length <= count) return { text: lines.join("\n"), hidden: 0 };
  return { text: lines.slice(0, count).join("\n"), hidden: lines.length - count };
}

/** `https://www.example.com/a/b` → `example.com`. */
export function hostOf(url: string): string {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(url);
  return (match?.[1] ?? url).replace(/^www\./, "");
}

// ── ask ─────────────────────────────────────────────────────────────────────

export interface AskDetailQuestion {
  readonly key: string;
  /** OMP's `header` chip from the call's arguments (Database, Deploy, …), when the model gave one. */
  readonly header?: string;
  readonly question: string;
  /** Picks and custom text, `a, b` (T3 `getQuestionAnswerText`); absent when unanswered. */
  readonly answer?: string;
  readonly note?: string;
  readonly timedOut: boolean;
  /** The options, only while OMP still waits for an answer; a settled call shows the answer instead. */
  readonly options?: readonly string[];
  /** Checkbox (multi-select) rather than radio glyphs for `options`. */
  readonly multi: boolean;
}

export interface AskDetailView {
  readonly chatRedirect: boolean;
  readonly questions: readonly AskDetailQuestion[];
  /** OMP's result text for a cancel (muted: "Ask tool was cancelled by the user") or a real failure (danger). */
  readonly outcome?: { readonly tone: "muted" | "danger"; readonly text: string };
}

/** T3 `QuestionAnswerHistory`: each question, then its answer; OMP's cancel or error text after them. */
export function askDetail(call: Extract<ToolCallView, { view: "ask" }>): AskDetailView {
  const args = call.args as { questions?: unknown } | null | undefined;
  const asked = (Array.isArray(args?.questions) ? args.questions : []).filter(
    (raw): raw is Record<string, unknown> => typeof raw === "object" && raw !== null,
  );
  const pending = call.phase === "pending" || call.phase === "running" || call.phase === "partial";
  const questions = call.questions.map((question, index): AskDetailQuestion => {
    const raw = (question.id !== undefined ? asked.find((candidate) => candidate.id === question.id) : undefined) ?? asked[index];
    const header = typeof raw?.header === "string" ? raw.header.trim() : "";
    const answer = [...(question.selected ?? []), question.customInput ?? ""].filter((part) => part.trim() !== "").join(", ");
    return {
      key: question.id ?? String(index),
      ...(header ? { header } : {}),
      question: question.question,
      ...(answer ? { answer } : {}),
      ...(question.note ? { note: question.note } : {}),
      timedOut: question.timedOut === true,
      ...(pending && !answer ? { options: question.options } : {}),
      multi: question.multi === true,
    };
  });
  const text = call.contentText?.trim();
  const failed = call.phase === "error" || call.isError === true;
  return {
    chatRedirect: call.chatRedirect === true,
    questions,
    ...(failed && text ? { outcome: { tone: isAskCancelled(call) ? "muted" : "danger", text } } : {}),
  };
}
