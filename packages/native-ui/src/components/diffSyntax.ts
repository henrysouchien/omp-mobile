import { resolveHighlightLanguage, type HighlightToken } from "../markdown/highlight";
import type { DiffRange, DiffRow } from "./ToolDetail/model";

/**
 * Pure syntax plumbing for the diff surfaces: which grammar a file path uses, which source text each diff
 * side tokenizes as one block, and how a line's tokens interleave with its word-diff ranges.
 */

/** Whole file names with a grammar but no telling extension. */
const FILE_NAME_LANGUAGES: Readonly<Record<string, string>> = {
  dockerfile: "docker",
  containerfile: "docker",
  ".bashrc": "bash",
  ".bash_profile": "bash",
  ".zshrc": "bash",
  ".zprofile": "bash",
  ".profile": "bash",
  ".editorconfig": "ini",
  ".gitconfig": "ini",
  ".npmrc": "ini",
};

/** Extensions that aren't already fence aliases in `highlight.ts`. */
const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  markdown: "markdown",
  mdx: "markdown",
  bash: "bash",
  zsh: "bash",
  jsonl: "json",
  pyi: "python",
  hh: "cpp",
  hxx: "cpp",
  cfg: "ini",
};

/** Grammar id for a repo-relative path from its file name or extension; `null` renders plain. */
export function languageForPath(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (Object.hasOwn(FILE_NAME_LANGUAGES, name)) return FILE_NAME_LANGUAGES[name]!;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  const extension = name.slice(dot + 1);
  return resolveHighlightLanguage(
    Object.hasOwn(EXTENSION_LANGUAGES, extension) ? EXTENSION_LANGUAGES[extension] : extension,
  );
}

/** Whether a path names a Markdown document (`.md`, `.markdown`, `.mdx`), which a reader can render. */
export function isMarkdownPath(path: string): boolean {
  return languageForPath(path) === "markdown";
}

/** One side of one file's hunks, tokenized as a single block so multi-line constructs color correctly. */
export interface DiffSyntaxBlock {
  readonly path: string;
  readonly language: string;
  readonly code: string;
}

export interface DiffSyntaxPlan {
  readonly blocks: readonly DiffSyntaxBlock[];
  /** Line row key → the block and line whose tokens paint it. */
  readonly lines: ReadonlyMap<string, { readonly block: number; readonly line: number }>;
}

interface DiffSide {
  readonly text: string[];
  /** Row key and its line index in `text`. */
  readonly refs: [key: string, line: number][];
}

/**
 * Splits each file's line rows into an old side (context + deletions) and a new side (context + additions).
 * Context rows land on both sides so each tokenizes as contiguous source, but paint from the new side;
 * deleted rows paint from the old side, added rows from the new. `path` names the file for rows without
 * file headers (a single-file diff); files without a grammar get no blocks.
 */
export function planDiffSyntax(rows: readonly DiffRow[], path?: string): DiffSyntaxPlan {
  const blocks: DiffSyntaxBlock[] = [];
  const lines = new Map<string, { block: number; line: number }>();
  let file = path ?? "";
  let language = path ? languageForPath(path) : null;
  let oldSide: DiffSide = { text: [], refs: [] };
  let newSide: DiffSide = { text: [], refs: [] };

  const flush = () => {
    for (const side of [oldSide, newSide]) {
      if (!language || side.refs.length === 0) continue;
      const block = blocks.push({ path: file, language, code: side.text.join("\n") }) - 1;
      for (const [key, line] of side.refs) lines.set(key, { block, line });
    }
    oldSide = { text: [], refs: [] };
    newSide = { text: [], refs: [] };
  };

  for (const row of rows) {
    if (row.kind === "file") {
      flush();
      file = row.path;
      language = languageForPath(row.path);
      continue;
    }
    if (row.kind !== "line" || !language) continue;
    if (row.change === "del") {
      oldSide.refs.push([row.key, oldSide.text.length]);
      oldSide.text.push(row.text);
      continue;
    }
    if (row.change === "context") oldSide.text.push(row.text);
    newSide.refs.push([row.key, newSide.text.length]);
    newSide.text.push(row.text);
  }
  flush();
  return { blocks, lines };
}

export interface DiffSegment {
  readonly text: string;
  /** Syntax foreground; `null` is the surface's code color. */
  readonly color: string | null;
  /** Shiki FontStyle bits (1 italic, 2 bold). */
  readonly fontStyle: number;
  /** Inside a word-diff range. */
  readonly changed: boolean;
}

/**
 * A line's runs: syntax tokens cut at word-diff range edges, so the word highlight sits on top of the colors.
 * Tokens that don't spell `text` (stale or truncated) are ignored and the line renders plain.
 */
export function diffLineSegments(
  text: string,
  ranges: readonly DiffRange[],
  tokens?: readonly HighlightToken[],
): DiffSegment[] {
  let tokenLength = 0;
  for (const token of tokens ?? []) tokenLength += token.content.length;
  const runs: readonly HighlightToken[] =
    tokens && tokens.length > 0 && tokenLength === text.length ? tokens : [{ content: text, color: null, fontStyle: 0 }];

  const segments: DiffSegment[] = [];
  let offset = 0;
  let rangeIndex = 0;
  for (const run of runs) {
    const runEnd = offset + run.content.length;
    let cursor = offset;
    while (cursor < runEnd) {
      while (rangeIndex < ranges.length && ranges[rangeIndex]!.end <= cursor) rangeIndex += 1;
      const range = ranges[rangeIndex];
      const changed = range !== undefined && range.start <= cursor;
      const end = Math.min(runEnd, range === undefined ? runEnd : changed ? range.end : range.start);
      segments.push({
        text: run.content.slice(cursor - offset, end - offset),
        color: run.color,
        fontStyle: run.fontStyle,
        changed,
      });
      cursor = end;
    }
    offset = runEnd;
  }
  return segments;
}
