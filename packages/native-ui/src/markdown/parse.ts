import { Lexer, type Token, type Tokens, type TokensList } from "marked";

import type {
  MarkdownBlock,
  MarkdownBlockBody,
  MarkdownInline,
  MarkdownListItem,
  MarkdownTopBlock,
  TableAlign,
} from "./model";

/** A parsed markdown source. Pass it back to `parseMarkdown` on the next streaming tick. */
export interface MarkdownDocument {
  /** Source with CRLF / CR normalized to LF; block offsets index into this. */
  readonly source: string;
  readonly blocks: readonly MarkdownTopBlock[];
  /** Link reference definitions seen so far (`[label]: url`). */
  readonly links: TokensList["links"];
}

const LEXER_OPTIONS = { gfm: true, breaks: false } as const;

/**
 * GFM markdown → block model (marked lexer; pure JS).
 *
 * When `previous` is the document for a prefix of `source` (a streaming append), only the last block
 * is re-lexed: an append can extend or reinterpret the trailing block (open fence, setext underline,
 * table delimiter row, lazy list continuation) but not the blocks before it. Blocks whose source span
 * is unchanged are returned as the same objects, so memoized block views don't re-render.
 */
export function parseMarkdown(source: string, previous?: MarkdownDocument): MarkdownDocument {
  const normalized = source.replace(/\r\n?/g, "\n");
  if (previous && normalized === previous.source) return previous;

  const incremental = previous !== undefined && previous.blocks.length > 0 && normalized.startsWith(previous.source);
  if (incremental) {
    const kept = previous.blocks.slice(0, -1);
    const tailStart = previous.blocks[previous.blocks.length - 1]!.offset;
    const lexer = new Lexer(LEXER_OPTIONS);
    const seededLinks = previous.links;
    Object.assign(lexer.tokens.links, seededLinks);
    const tokens = lexer.lex(normalized.slice(tailStart));
    // A new reference definition can resolve `[text][ref]` in an earlier, already-kept block.
    const newDefinition = Object.keys(tokens.links).some((label) => !(label in seededLinks));
    if (!newDefinition) {
      const blocks = kept.concat(topBlocks(tokens, tailStart));
      return { source: normalized, blocks: reuseUnchanged(blocks, normalized, previous), links: tokens.links };
    }
  }

  const tokens = new Lexer(LEXER_OPTIONS).lex(normalized);
  const blocks = topBlocks(tokens, 0);
  // Identical source spans only render identically under the same reference definitions.
  const priorLabels = previous ? Object.keys(previous.links) : [];
  const sameLinks =
    priorLabels.length === Object.keys(tokens.links).length && priorLabels.every((label) => label in tokens.links);
  return {
    source: normalized,
    blocks: previous && sameLinks ? reuseUnchanged(blocks, normalized, previous) : blocks,
    links: tokens.links,
  };
}

/** Source lines per chunk before `parseMarkdownChunked` looks for its next split point. */
const CHUNK_LINES = 80;
const FENCE_OPEN_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LIST_MARKER = /^(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/;
const DEFINITION_LINE = /^ {0,3}\[(?:[^\]\\]|\\.)+\]:/;
/** HTML blocks that may contain blank lines (CommonMark types 1 and 2): `<pre>`/`<script>`/… and comments. */
const RAW_HTML_OPEN = /^ {0,3}(?:<!--|<(pre|script|style|textarea)(?=[\s>]|$))/i;

export interface ParseMarkdownChunkedOptions {
  /** Minimum lines per chunk (default 80). */
  readonly chunkLines?: number;
}

/**
 * Whole-document parse for long files. `marked.lexer` time grows superlinearly with input size, so the
 * source is cut at blank lines outside fences, raw HTML blocks, indented continuations and list runs
 * (where no block can span the cut) and each chunk is lexed alone with the document's reference
 * definitions seeded. Blocks keep document offsets, so the result matches `parseMarkdown`.
 */
export function parseMarkdownChunked(source: string, options?: ParseMarkdownChunkedOptions): MarkdownDocument {
  const normalized = source.replace(/\r\n?/g, "\n");
  const chunkLines = Math.max(1, options?.chunkLines ?? CHUNK_LINES);
  const lines = normalized.split("\n");
  const starts = [0];
  const definitions: string[] = [];
  let fence: { readonly char: string; readonly length: number } | null = null;
  let rawHtmlClose: RegExp | null = null;
  let offset = 0;
  let linesInChunk = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    offset += line.length + 1;
    linesInChunk += 1;
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (rawHtmlClose) {
      if (rawHtmlClose.test(line)) rawHtmlClose = null;
      continue;
    }
    const open = FENCE_OPEN_LINE.exec(line);
    // A backtick fence's info string cannot contain a backtick (that line is inline code instead).
    if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      fence = { char: open[1]![0]!, length: open[1]!.length };
      continue;
    }
    const html = RAW_HTML_OPEN.exec(line);
    if (html) {
      const close = html[1] ? new RegExp(`</${html[1]}>`, "i") : /-->/;
      if (!close.test(line.slice(html[0].length))) rawHtmlClose = close;
      continue;
    }
    if (DEFINITION_LINE.test(line)) definitions.push(line);
    // A blank line may end a chunk when the next line starts a fresh top-level block that no list continues.
    const next = lines[index + 1];
    if (
      linesInChunk >= chunkLines &&
      line.trim() === "" &&
      next !== undefined &&
      next.trim() !== "" &&
      !/^[ \t]/.test(next) &&
      !LIST_MARKER.test(next)
    ) {
      starts.push(offset);
      linesInChunk = 0;
    }
  }
  if (starts.length === 1) return parseMarkdown(normalized);

  const links = new Lexer(LEXER_OPTIONS).lex(definitions.join("\n\n")).links;
  const blocks: MarkdownTopBlock[] = [];
  starts.forEach((start, index) => {
    const lexer = new Lexer(LEXER_OPTIONS);
    Object.assign(lexer.tokens.links, links);
    const tokens = lexer.lex(normalized.slice(start, starts[index + 1] ?? normalized.length));
    for (const block of topBlocks(tokens, start)) blocks.push(block);
  });
  return { source: normalized, blocks, links };
}

/** Index of the top-level block whose source span holds 1-based `line` (the block before it in a gap). */
export function markdownBlockIndexAtLine(document: MarkdownDocument, line: number): number {
  const { blocks, source } = document;
  if (blocks.length === 0) return -1;
  let lineStart = 0;
  for (let current = 1; current < line; current += 1) {
    const newline = source.indexOf("\n", lineStart);
    if (newline < 0) break;
    lineStart = newline + 1;
  }
  let low = 0;
  let high = blocks.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (blocks[middle]!.offset <= lineStart) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** GitHub heading anchor: lowercased, punctuation dropped, spaces to hyphens. */
export function markdownHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Index of the heading an in-document `#anchor` names (repeats take `-1`, `-2`, … as on GitHub), or -1. */
export function markdownBlockIndexForAnchor(document: MarkdownDocument, anchor: string): number {
  let wanted = anchor.replace(/^#/, "");
  try {
    wanted = decodeURIComponent(wanted);
  } catch {
    // Keep the authored anchor.
  }
  wanted = wanted.toLowerCase();
  const seen = new Map<string, number>();
  for (let index = 0; index < document.blocks.length; index += 1) {
    const block = document.blocks[index]!;
    if (block.kind !== "heading") continue;
    const base = markdownHeadingSlug(inlinePlainText(block.inlines));
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    if ((count === 0 ? base : `${base}-${count}`) === wanted) return index;
  }
  return -1;
}

function topBlocks(tokens: readonly Token[], base: number): MarkdownTopBlock[] {
  const blocks: MarkdownTopBlock[] = [];
  let offset = base;
  for (const token of tokens) {
    const start = offset;
    offset += token.raw.length;
    const body = blockBody(token);
    if (body) blocks.push({ ...body, key: `${body.kind}@${start}`, offset: start, end: offset });
  }
  return blocks;
}

function reuseUnchanged(
  blocks: readonly MarkdownTopBlock[],
  source: string,
  previous: MarkdownDocument,
): MarkdownTopBlock[] {
  const byKey = new Map(previous.blocks.map((block) => [block.key, block]));
  return blocks.map((block) => {
    const prior = byKey.get(block.key);
    if (
      prior &&
      prior !== block &&
      prior.end === block.end &&
      previous.source.slice(prior.offset, prior.end) === source.slice(block.offset, block.end)
    ) {
      return prior;
    }
    return block;
  });
}

function nestedBlocks(tokens: readonly Token[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  for (const token of tokens) {
    const body = blockBody(token);
    if (body) blocks.push({ ...body, key: `${body.kind}:${blocks.length}` });
  }
  return blocks;
}

function blockBody(token: Token): MarkdownBlockBody | null {
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "paragraph":
      return { kind: "paragraph", inlines: inlines((token as Tokens.Paragraph).tokens) };
    case "text": {
      // Block-level text: the body of a tight list item.
      const text = token as Tokens.Text;
      return { kind: "paragraph", inlines: text.tokens ? inlines(text.tokens) : textInlines(text.text) };
    }
    case "heading": {
      const heading = token as Tokens.Heading;
      const level = Math.min(6, Math.max(1, heading.depth)) as 1 | 2 | 3 | 4 | 5 | 6;
      return { kind: "heading", level, inlines: inlines(heading.tokens) };
    }
    case "code":
      return codeBody(token as Tokens.Code);
    case "list":
      return listBody(token as Tokens.List);
    case "blockquote":
      return { kind: "blockquote", blocks: nestedBlocks((token as Tokens.Blockquote).tokens) };
    case "hr":
      return { kind: "rule" };
    case "table": {
      const table = token as Tokens.Table;
      return {
        kind: "table",
        align: table.align.map((align): TableAlign => align ?? null),
        header: table.header.map((cell) => inlines(cell.tokens)),
        rows: table.rows.map((row) => row.map((cell) => inlines(cell.tokens))),
      };
    }
    case "html":
      return { kind: "html", text: decodeEntities((token as Tokens.HTML).text.replace(/\n+$/, "")) };
    default: {
      const text = "text" in token && typeof token.text === "string" ? token.text : token.raw;
      return text.trim() ? { kind: "paragraph", inlines: textInlines(text) } : null;
    }
  }
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

function codeBody(token: Tokens.Code): MarkdownBlockBody {
  const language = token.lang?.trim().split(/\s+/)[0] || null;
  const open = FENCE_OPEN.exec(token.raw);
  if (!open || token.codeBlockStyle === "indented") {
    return { kind: "code", language: null, code: token.text, closed: true };
  }
  const fence = open[1]!;
  const lines = token.raw.replace(/\n+$/, "").split("\n");
  const last = lines[lines.length - 1] ?? "";
  const closeRun = /^ {0,3}(`+|~+)[ \t]*$/.exec(last)?.[1];
  const closed = lines.length > 1 && closeRun !== undefined && closeRun[0] === fence[0] && closeRun.length >= fence.length;
  return { kind: "code", language, code: token.text, closed };
}

function listBody(token: Tokens.List): MarkdownBlockBody {
  const start = typeof token.start === "number" ? token.start : 1;
  const items = token.items.map(
    (item, index): MarkdownListItem => ({
      key: `item:${index}`,
      checked: item.task ? Boolean(item.checked) : null,
      blocks: nestedBlocks(item.tokens.filter((child) => child.type !== "checkbox")),
    }),
  );
  return { kind: "list", ordered: token.ordered, start, items };
}

function inlines(tokens: readonly Token[] | undefined): MarkdownInline[] {
  const out: MarkdownInline[] = [];
  for (const token of tokens ?? []) pushInline(out, token);
  return out;
}

function pushInline(out: MarkdownInline[], token: Token): void {
  switch (token.type) {
    case "text": {
      const text = token as Tokens.Text;
      if (text.tokens && text.tokens.length > 0) {
        for (const child of text.tokens) pushInline(out, child);
      } else {
        out.push(...textInlines(text.text));
      }
      return;
    }
    case "escape":
      appendText(out, (token as Tokens.Escape).text);
      return;
    case "strong":
      out.push({ kind: "strong", children: inlines((token as Tokens.Strong).tokens) });
      return;
    case "em":
      out.push({ kind: "emphasis", children: inlines((token as Tokens.Em).tokens) });
      return;
    case "del":
      out.push({ kind: "strikethrough", children: inlines((token as Tokens.Del).tokens) });
      return;
    case "codespan": {
      const code = (token as Tokens.Codespan).text;
      out.push(fileReference(code, true) ?? { kind: "code", text: code });
      return;
    }
    case "br":
      out.push({ kind: "hardBreak" });
      return;
    case "link": {
      const link = token as Tokens.Link;
      out.push(
        fileReference(link.href, false) ?? {
          kind: "link",
          href: link.href,
          title: link.title ?? null,
          children: inlines(link.tokens),
        },
      );
      return;
    }
    case "image": {
      const image = token as Tokens.Image;
      out.push({ kind: "image", href: image.href, alt: decodeEntities(image.text), title: image.title ?? null });
      return;
    }
    case "html": {
      const html = (token as Tokens.Tag).text;
      // `<br>` is a line break; any other tag stays literal (`Array<string>` must not vanish).
      if (/^<br\s*\/?>$/i.test(html)) out.push({ kind: "hardBreak" });
      else appendText(out, html);
      return;
    }
    case "checkbox":
      return;
    default:
      appendText(out, "text" in token && typeof token.text === "string" ? token.text : token.raw);
  }
}

// File references, after T3 `@t3tools/client-runtime/markdown-links` (`parseMarkdownFileLink`,
// `inlineCodeFilePathCandidate`): a Markdown link whose destination is a path, or inline code that is one path.
const PATH_PREFIX = /^(?:~\/|\.{1,2}\/)/;
const RELATIVE_FILE_PATH = /^(?:[A-Za-z0-9._-]+(?: +[A-Za-z0-9._-]+)*\/)+[A-Za-z0-9._-]+(?: +[A-Za-z0-9._-]+)*$/;
const RELATIVE_FILE_NAME = /^[A-Za-z0-9._-]+(?: +[A-Za-z0-9._-]+)*\.[A-Za-z0-9_-]+$/;
const FILE_EXTENSION = /\.[A-Za-z0-9_-]+$/;
const POSITION = /:(\d+)(?::(\d+))?$/;
const HASH_POSITION = /^#L(\d+)(?:C(\d+))?$/i;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:(?!\d+(?::\d+)?$)/;
/**
 * Scheme-bearing paths kept as file chips with the URL as their path: a harness's session-scoped file URL
 * (`local://<name>`, where agent plans live). The host decides whether it can resolve one.
 */
const FILE_URL = /^local:\/\/[^/]/;
const POSIX_ROOTS = /^\/(?:Users|home|tmp|var|etc|opt|private|root|usr|workspace|workspaces|Volumes|mnt|srv)\//;
/** First path segments that name a host (`example.com/x.ts`), which inline code must not turn into a file. */
const HOSTNAME = /^(?:localhost|[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|dev|app|ai|co|edu|gov|xyz|me|tv|cc|gg|sh))$/i;

/** `destination` → a file chip when it reads as a workspace path; `code` applies T3's stricter inline-code rule. */
function fileReference(destination: string, code: boolean): MarkdownInline | null {
  let target = destination.trim();
  if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
  if (code && (/[\s`]/.test(target) || !(target.includes("/") || POSITION.test(target)))) return null;
  if (!target || target.startsWith("#") || target.startsWith("//")) return null;
  const url = FILE_URL.test(target);
  if (!url && SCHEME.test(target)) return null;
  const hashAt = target.indexOf("#");
  const hash = hashAt >= 0 ? target.slice(hashAt) : "";
  let path = (hashAt >= 0 ? target.slice(0, hashAt) : target).split("?")[0]!;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the authored text.
  }
  const position = POSITION.exec(path) ?? HASH_POSITION.exec(hash);
  const bare = POSITION.test(path) ? path.replace(POSITION, "") : path;
  const basename = bare.replace(/\/+$/, "").split("/").at(-1) ?? "";
  const explicit = url || PATH_PREFIX.test(bare) || bare.startsWith("/");
  const file =
    url || PATH_PREFIX.test(bare)
      ? true
      : bare.startsWith("/")
        ? POSIX_ROOTS.test(bare) || FILE_EXTENSION.test(basename)
        : RELATIVE_FILE_PATH.test(bare) || RELATIVE_FILE_NAME.test(bare);
  if (!file || !basename) return null;
  if (code && !explicit && (HOSTNAME.test(bare.split("/")[0] ?? "") || !FILE_EXTENSION.test(basename))) return null;
  const line = position?.[1] ? Number(position[1]) : undefined;
  const column = position?.[2] ? Number(position[2]) : undefined;
  const suffix = line === undefined ? "" : `:${line}${column === undefined ? "" : `:${column}`}`;
  return {
    kind: "file",
    path: bare,
    label: `${basename}${suffix}`,
    ...(line === undefined ? null : { line }),
    ...(column === undefined ? null : { column }),
  };
}

const CODE_SYMBOL = "chevron.left.forwardslash.chevron.right";
const CONFIG_SYMBOL = "gearshape";
const SHELL_SYMBOL = "terminal";
const IMAGE_SYMBOL = "photo";
const ARCHIVE_SYMBOL = "archivebox";
const DOCKER_SYMBOL = "shippingbox";
const GIT_SYMBOL = "arrow.triangle.branch";

/** Whole basenames whose kind the extension doesn't say (T3 `FILE_ICON_BY_NAME`, markdownLinks.ts). */
const FILE_SYMBOL_BY_NAME: Readonly<Record<string, string>> = {
  dockerfile: DOCKER_SYMBOL,
  ".dockerignore": DOCKER_SYMBOL,
  "compose.yaml": DOCKER_SYMBOL,
  "compose.yml": DOCKER_SYMBOL,
  "docker-compose.yaml": DOCKER_SYMBOL,
  "docker-compose.yml": DOCKER_SYMBOL,
  ".gitignore": GIT_SYMBOL,
  ".gitattributes": GIT_SYMBOL,
  ".gitkeep": GIT_SYMBOL,
  ".gitmodules": GIT_SYMBOL,
  ".bashrc": SHELL_SYMBOL,
  ".bash_profile": SHELL_SYMBOL,
  ".zshrc": SHELL_SYMBOL,
  ".zshenv": SHELL_SYMBOL,
  ".zprofile": SHELL_SYMBOL,
  makefile: SHELL_SYMBOL,
  gemfile: CODE_SYMBOL,
  rakefile: CODE_SYMBOL,
};

/** Extension → SF Symbol: T3's per-type chip icons (`FILE_ICON_BY_EXTENSION`) folded onto the system symbol set. */
const FILE_SYMBOL_BY_EXTENSION: Readonly<Record<string, string>> = {
  md: "doc.richtext",
  mdx: "doc.richtext",
  markdown: "doc.richtext",
  ts: CODE_SYMBOL,
  tsx: CODE_SYMBOL,
  mts: CODE_SYMBOL,
  cts: CODE_SYMBOL,
  js: CODE_SYMBOL,
  jsx: CODE_SYMBOL,
  mjs: CODE_SYMBOL,
  cjs: CODE_SYMBOL,
  py: CODE_SYMBOL,
  pyi: CODE_SYMBOL,
  rb: CODE_SYMBOL,
  go: CODE_SYMBOL,
  rs: CODE_SYMBOL,
  swift: CODE_SYMBOL,
  kt: CODE_SYMBOL,
  kts: CODE_SYMBOL,
  java: CODE_SYMBOL,
  c: CODE_SYMBOL,
  h: CODE_SYMBOL,
  cc: CODE_SYMBOL,
  cpp: CODE_SYMBOL,
  cxx: CODE_SYMBOL,
  hpp: CODE_SYMBOL,
  m: CODE_SYMBOL,
  mm: CODE_SYMBOL,
  cs: CODE_SYMBOL,
  php: CODE_SYMBOL,
  lua: CODE_SYMBOL,
  zig: CODE_SYMBOL,
  scala: CODE_SYMBOL,
  dart: CODE_SYMBOL,
  ex: CODE_SYMBOL,
  exs: CODE_SYMBOL,
  vue: CODE_SYMBOL,
  svelte: CODE_SYMBOL,
  astro: CODE_SYMBOL,
  html: CODE_SYMBOL,
  htm: CODE_SYMBOL,
  xml: CODE_SYMBOL,
  graphql: CODE_SYMBOL,
  gql: CODE_SYMBOL,
  json: "curlybraces",
  jsonc: "curlybraces",
  json5: "curlybraces",
  jsonl: "curlybraces",
  yaml: CONFIG_SYMBOL,
  yml: CONFIG_SYMBOL,
  toml: CONFIG_SYMBOL,
  ini: CONFIG_SYMBOL,
  conf: CONFIG_SYMBOL,
  cfg: CONFIG_SYMBOL,
  env: CONFIG_SYMBOL,
  plist: CONFIG_SYMBOL,
  lock: CONFIG_SYMBOL,
  tf: CONFIG_SYMBOL,
  sh: SHELL_SYMBOL,
  bash: SHELL_SYMBOL,
  zsh: SHELL_SYMBOL,
  fish: SHELL_SYMBOL,
  ps1: SHELL_SYMBOL,
  css: "paintbrush",
  scss: "paintbrush",
  sass: "paintbrush",
  less: "paintbrush",
  png: IMAGE_SYMBOL,
  jpg: IMAGE_SYMBOL,
  jpeg: IMAGE_SYMBOL,
  gif: IMAGE_SYMBOL,
  webp: IMAGE_SYMBOL,
  avif: IMAGE_SYMBOL,
  heic: IMAGE_SYMBOL,
  bmp: IMAGE_SYMBOL,
  ico: IMAGE_SYMBOL,
  icns: IMAGE_SYMBOL,
  svg: IMAGE_SYMBOL,
  mp4: "film",
  mov: "film",
  m4v: "film",
  webm: "film",
  mkv: "film",
  mp3: "waveform",
  wav: "waveform",
  m4a: "waveform",
  zip: ARCHIVE_SYMBOL,
  tar: ARCHIVE_SYMBOL,
  gz: ARCHIVE_SYMBOL,
  tgz: ARCHIVE_SYMBOL,
  bz2: ARCHIVE_SYMBOL,
  xz: ARCHIVE_SYMBOL,
  "7z": ARCHIVE_SYMBOL,
  rar: ARCHIVE_SYMBOL,
  jar: ARCHIVE_SYMBOL,
  csv: "tablecells",
  tsv: "tablecells",
  sql: "cylinder",
  db: "cylinder",
  sqlite: "cylinder",
  sqlite3: "cylinder",
  txt: "doc.plaintext",
  log: "doc.plaintext",
  ttf: "textformat",
  otf: "textformat",
  woff: "textformat",
  woff2: "textformat",
};

/** Generic document mark for a type without its own symbol. */
const FILE_CHIP_DEFAULT_SYMBOL = "doc";

/**
 * The SF Symbol a file chip shows for `path` (T3 `resolveMarkdownFileIcon`): a known basename, else the longest
 * known extension (`app.test.ts` tries `test.ts`, then `ts`), else a plain document.
 */
export function fileChipSymbol(path: string): string {
  const basename = (path.replace(/\/+$/, "").split("/").at(-1) ?? "").toLowerCase();
  const named = FILE_SYMBOL_BY_NAME[basename];
  if (named) return named;
  const segments = basename.split(".");
  for (let index = 1; index < segments.length; index += 1) {
    const symbol = FILE_SYMBOL_BY_EXTENSION[segments.slice(index).join(".")];
    if (symbol) return symbol;
  }
  return FILE_CHIP_DEFAULT_SYMBOL;
}

/** Plain text → text runs split at source newlines (soft breaks). */
function textInlines(raw: string): MarkdownInline[] {
  const out: MarkdownInline[] = [];
  const lines = decodeEntities(raw).split("\n");
  lines.forEach((line, index) => {
    if (index > 0) out.push({ kind: "softBreak" });
    if (line) appendText(out, line);
  });
  return out;
}

/** Appends literal text, merging with a preceding text run. */
function appendText(out: MarkdownInline[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last?.kind === "text") out[out.length - 1] = { kind: "text", text: last.text + text };
  else out.push({ kind: "text", text });
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

/** Marked leaves entities for HTML output; we render text, so decode the common ones. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Concatenated plain text of inline runs (accessibility labels, copy). */
export function inlinePlainText(runs: readonly MarkdownInline[], softBreak = " "): string {
  let text = "";
  for (const run of runs) {
    switch (run.kind) {
      case "text":
      case "code":
        text += run.text;
        break;
      case "softBreak":
        text += softBreak;
        break;
      case "hardBreak":
        text += "\n";
        break;
      case "image":
        text += run.alt;
        break;
      case "file":
        text += run.label;
        break;
      default:
        text += inlinePlainText(run.children, softBreak);
    }
  }
  return text;
}
