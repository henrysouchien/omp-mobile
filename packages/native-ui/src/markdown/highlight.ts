import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";
import {
  createHighlighterCore,
  type GrammarState,
  type HighlighterCore,
  type LanguageRegistration,
} from "shiki/core";
import githubDarkDefault from "shiki/themes/github-dark-default.mjs";
import githubLightDefault from "shiki/themes/github-light-default.mjs";

import { installMatchAllGroupsFix } from "./matchAllGroups";

// Before any grammar is converted: Hermes' matchAll drops `groups`, which the Oniguruma converter relies on.
installMatchAllGroupsFix();

/**
 * Shiki (JS regex engine, no native module) with T3's github-light/dark-default themes.
 * Pure JS, no React Native imports. Work is serialized, deferred to idle time, and yields between
 * line batches so a large file never blocks a frame for long; grammar state carries across batches so
 * multi-line constructs keep their colors. Results are cached by scheme+lang+code.
 */

export type HighlightScheme = "light" | "dark";

export interface HighlightToken {
  readonly content: string;
  /** Hex foreground; `null` means the block's default text color. */
  readonly color: string | null;
  /** Shiki FontStyle bits: 1 italic, 2 bold, 4 underline, 8 strikethrough. */
  readonly fontStyle: number;
}

/** One array of tokens per source line. */
export type HighlightedCode = readonly (readonly HighlightToken[])[];

type LanguageModule = { readonly default: LanguageRegistration[] };

/** Curated grammars (Metro bundles every `import()` target, so this list is the bundle cost). */
const LANGUAGE_LOADERS: Readonly<Record<string, () => Promise<LanguageModule>>> = {
  bash: () => import("shiki/langs/bash.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  console: "bash",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  h: "c",
  cs: "csharp",
  "c#": "csharp",
  dockerfile: "docker",
  patch: "diff",
  gql: "graphql",
  htm: "html",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json5: "jsonc",
  kt: "kotlin",
  kts: "kotlin",
  md: "markdown",
  py: "python",
  python3: "python",
  rb: "ruby",
  rs: "rust",
  golang: "go",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  svg: "xml",
  yml: "yaml",
};

const THEME_BY_SCHEME = { light: "github-light-default", dark: "github-dark-default" } as const;

/** Default size limit: beyond this a fence renders plain (tokenizing it would stall the JS thread for long). */
const MAX_HIGHLIGHT_CHARS = 100_000;
/** Longer lines come back as one uncolored token (minified bundles, data blobs). */
const MAX_TOKENIZE_LINE_LENGTH = 1_000;
/** Lines per synchronous tokenize call before yielding to the host. */
const LINE_BATCH = 120;
const CACHE_LIMIT = 256;
/** A fence opener's info-string language: up to 3 spaces, 3+ backticks or tildes, then the first word. */
const MARKDOWN_FENCE_LANGUAGE = /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*([^\s`{]+)/gm;

export interface HighlightOptions {
  /** Sources longer than this settle as plain (default 100,000 chars; a file reader passes more). */
  readonly maxChars?: number;
}

/** Receives every line tokenized so far, top-down; a new array per delivery. */
export type HighlightProgressListener = (lines: HighlightedCode) => void;

export interface HighlightProgress {
  /** Settles with the whole result, or `null` when the source renders plain (or the job was cancelled). */
  readonly done: Promise<HighlightedCode | null>;
  /** Stops deliveries; the job itself stops too once no caller still needs it. */
  readonly cancel: () => void;
}

/** Canonical grammar id for a fence language, or `null` when we don't ship a grammar for it. */
export function resolveHighlightLanguage(language: string | null | undefined): string | null {
  const normalized = language?.trim().toLowerCase();
  if (!normalized) return null;
  const id = LANGUAGE_ALIASES[normalized] ?? normalized;
  return id in LANGUAGE_LOADERS ? id : null;
}

interface HighlightJob {
  readonly promise: Promise<HighlightedCode | null>;
  /** Lines tokenized so far. */
  readonly lines: HighlightToken[][];
  readonly listeners: Set<HighlightProgressListener>;
  /** A `highlightCode` caller awaits the result, so cancelling listeners must not stop the job. */
  pinned: boolean;
  cancelled: boolean;
}

// `null` is a settled "render plain" result (unsupported, too large, or tokenizer failure).
const cache = new Map<string, HighlightedCode | null>();
const inFlight = new Map<string, HighlightJob>();
const loadedLanguages = new Set<string>();
let highlighterPromise: Promise<HighlighterCore> | null = null;
let queueTail: Promise<unknown> = Promise.resolve();

function cacheKey(code: string, language: string, scheme: HighlightScheme): string {
  return `${scheme}\u0000${language}\u0000${code}`;
}

/**
 * Synchronous cache read: tokens if already highlighted, `null` if settled as plain,
 * `undefined` if not highlighted yet (call `highlightCode`).
 */
export function peekHighlightedCode(
  code: string,
  language: string | null | undefined,
  scheme: HighlightScheme,
  options?: HighlightOptions,
): HighlightedCode | null | undefined {
  const id = resolveHighlightLanguage(language);
  if (!id || code.length > (options?.maxChars ?? MAX_HIGHLIGHT_CHARS)) return null;
  const key = cacheKey(code, id, scheme);
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

/** Tokenizes `code`; resolves `null` when it should render plain. Concurrent calls share one job. */
export function highlightCode(
  code: string,
  language: string | null | undefined,
  scheme: HighlightScheme,
  options?: HighlightOptions,
): Promise<HighlightedCode | null> {
  const cached = peekHighlightedCode(code, language, scheme, options);
  if (cached !== undefined) return Promise.resolve(cached);
  const job = startJob(code, resolveHighlightLanguage(language)!, scheme);
  job.pinned = true;
  return job.promise;
}

/**
 * `highlightCode` with per-batch delivery, so a long file colors top-down instead of all at once.
 * A cached result is delivered synchronously; a job already running replays the lines it has.
 */
export function highlightCodeProgressive(
  code: string,
  language: string | null | undefined,
  scheme: HighlightScheme,
  onLines: HighlightProgressListener,
  options?: HighlightOptions,
): HighlightProgress {
  const cached = peekHighlightedCode(code, language, scheme, options);
  if (cached !== undefined) {
    if (cached) onLines(cached);
    return { done: Promise.resolve(cached), cancel: () => undefined };
  }
  const job = startJob(code, resolveHighlightLanguage(language)!, scheme);
  if (job.lines.length > 0) onLines(job.lines.slice());
  job.listeners.add(onLines);
  return {
    done: job.promise,
    cancel: () => {
      job.listeners.delete(onLines);
      if (job.listeners.size === 0 && !job.pinned) job.cancelled = true;
    },
  };
}

/** The running job for this source, or a new one queued behind the others. A cancelled job is replaced. */
function startJob(code: string, language: string, scheme: HighlightScheme): HighlightJob {
  const key = cacheKey(code, language, scheme);
  const running = inFlight.get(key);
  if (running && !running.cancelled) return running;

  const lines: HighlightToken[][] = [];
  const listeners = new Set<HighlightProgressListener>();
  const promise = queueTail.then(async () => {
    let result: HighlightedCode | null = null;
    if (!job.cancelled) {
      await whenIdle();
      try {
        await tokenize(code, language, THEME_BY_SCHEME[scheme], job);
        result = job.cancelled ? null : lines;
      } catch {
        result = null;
      }
    }
    if (!job.cancelled) {
      cache.set(key, result);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    if (inFlight.get(key) === job) inFlight.delete(key);
    listeners.clear();
    return result;
  });
  const job: HighlightJob = { promise, lines, listeners, pinned: false, cancelled: false };
  inFlight.set(key, job);
  queueTail = promise;
  return job;
}

/** Appends each batch's lines to `job.lines` and notifies its listeners; stops early once cancelled. */
async function tokenize(code: string, language: string, theme: string, job: HighlightJob): Promise<void> {
  const highlighter = await getHighlighter();
  // Markdown includes fence grammars lazily (Shiki `embeddedLangsLazy`): an unloaded one leaves the fence plain, and
  // that plain result would be cached. Load every bundled fence language the source names first.
  const needed = new Set([language]);
  if (language === "markdown") {
    for (const [, info] of code.matchAll(MARKDOWN_FENCE_LANGUAGE)) {
      const fence = resolveHighlightLanguage(info);
      if (fence) needed.add(fence);
    }
  }
  for (const id of needed) {
    if (loadedLanguages.has(id)) continue;
    const grammar = await LANGUAGE_LOADERS[id]!();
    await highlighter.loadLanguage(...grammar.default);
    loadedLanguages.add(id);
  }
  const lines = code.split("\n");
  let grammarState: GrammarState | undefined;
  for (let start = 0; start < lines.length; start += LINE_BATCH) {
    if (start > 0) await yieldToHost();
    if (job.cancelled) return;
    const batch = highlighter.codeToTokensBase(lines.slice(start, start + LINE_BATCH).join("\n"), {
      lang: language,
      theme,
      tokenizeMaxLineLength: MAX_TOKENIZE_LINE_LENGTH,
      grammarState,
    });
    grammarState = highlighter.getLastGrammarState(batch);
    for (const line of batch) {
      const merged: HighlightToken[] = [];
      for (const token of line) {
        const color = token.color ?? null;
        const fontStyle = token.fontStyle && token.fontStyle > 0 ? token.fontStyle : 0;
        const last = merged[merged.length - 1];
        if (last && last.color === color && last.fontStyle === fontStyle) {
          merged[merged.length - 1] = { content: last.content + token.content, color, fontStyle };
        } else {
          merged.push({ content: token.content, color, fontStyle });
        }
      }
      job.lines.push(merged);
    }
    if (job.listeners.size > 0) {
      const snapshot = job.lines.slice();
      for (const listener of job.listeners) listener(snapshot);
    }
  }
}

function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= createHighlighterCore({
    themes: [githubLightDefault, githubDarkDefault],
    langs: [],
    // Forgiving: a pattern the JS engine cannot emulate is skipped instead of leaving the whole fence plain.
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  });
  return highlighterPromise;
}

type IdleScheduler = (callback: () => void, options: { timeout: number }) => unknown;

// RN and browsers expose `requestIdleCallback`; bun/Node don't, and the lib typings here have no DOM.
const idleGlobal: unknown = Reflect.get(globalThis, "requestIdleCallback");
const requestIdle = typeof idleGlobal === "function" ? (idleGlobal as IdleScheduler) : null;

// Executor-form promises: Hermes and the ES2022 lib here don't guarantee `Promise.withResolvers`.
/** Defers work until the host is idle, capped so it can't starve. */
function whenIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (requestIdle) requestIdle(resolve, { timeout: 250 });
    else setTimeout(resolve, 0);
  });
}

function yieldToHost(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
