import type {
  EditedFile,
  ReadTarget,
  SubagentProgress,
  SubagentResult,
  ToolAsync,
  ToolCallView,
  ToolPhase,
  TranscriptEntry,
  WaitJob,
} from "@omp-mobile/contracts";
import { HTML_FORM_OTHER_LABEL, parseHtmlForm, type HtmlFormField } from "@omp-mobile/contracts";
import { isRecord, type OmpMessage } from "./raw";
import type { BranchMessage, SessionDisplay } from "./archive";

/**
 * Pure projection of OMP `session.messages` into contract `TranscriptEntry`s: OMP's transcript semantics
 * as typed data, never terminal paint.
 *
 * Ids are positional within the current logical session: `m<index>` for a message's main entry (the prompt,
 * the assistant's Markdown before its first tool call, a custom card, …), `m<index>:after:<toolCallId>` for
 * assistant Markdown drawn after that tool call, `m<index>:think<k>` / `m<index>:img<k>` for an assistant message's
 * thinking blocks and images, `m<index>:retry` for a recovered retry's note, `m<index>:status<k>` for further
 * status lines of one message (one per supervised process), `tool:<toolCallId>` for a tool call merged with its
 * result (`tool:<id>:img<k>` for result images). The host projector adds `live:<n>` for lines OMP paints from
 * session events. OMP messages carry no ids of their own, and the streaming assistant message is appended at
 * `messages.length` on `message_end` (packages/agent/src/agent.ts:1817-1826), so partial and final entries
 * share ids. A history rewrite (compaction, tree navigation, session switch) invalidates positions; the
 * bridge then tells clients to resnapshot.
 */

/** Model-facing result text a tool entry carries (`contentText`). */
export const TOOL_RESULT_MAX = 4096;
/** Newest characters of shell output a bash/`!` entry carries. */
export const TOOL_PARTIAL_TAIL_MAX = 4096;
/** Preserve the largest accepted phone prompt; larger terminal-origin user turns remain bounded. */
export const USER_TEXT_MAX = 100_000;
/** Cap for other free-form bodies (Markdown, thinking, summaries). */
export const TEXT_MAX = 64 * 1024;
/** Cap for previews (read/write content, grep listing, eval cells, subagent output). */
export const PREVIEW_MAX = 8 * 1024;
/** Long string values inside forwarded tool arguments are cut to this many characters. */
export const ARG_STRING_MAX = 2048;
/** Tool `details` / custom `details` forwarded verbatim only when their JSON fits this budget. */
export const DETAILS_JSON_MAX = 8 * 1024;
/** Newest transcript entries a snapshot carries; older ones are counted in `truncatedBefore`. */
export const SNAPSHOT_TRANSCRIPT_MAX = 200;
/** List caps (glob paths, web sources, eval cells, subagent rows). */
const LIST_MAX = 200;

export function messageEntryId(index: number): string {
  return `m${index}`;
}

export function toolEntryId(toolCallId: string): string {
  return `tool:${toolCallId}`;
}

export interface ToolCallBlock {
  id: string;
  name: string;
  arguments: unknown;
}

/** A tool's (partial or final) `AgentToolResult` / `ToolResultMessage` payload. */
export interface ToolOutcome {
  content: unknown;
  details: unknown;
  isError: boolean;
}

/**
 * Where a tool call is in its life: `pending` (call seen), `running` (`tool_execution_start`), `partial`
 * (`tool_execution_update`), `final` (the tool result).
 */
export type ToolStage = { stage: "pending" | "running" } | { stage: "partial" | "final"; outcome: ToolOutcome };

// ── Small readers ────────────────────────────────────────────────────────────

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNeg(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function count(value: unknown): number | undefined {
  const n = nonNeg(value);
  return n === undefined ? undefined : Math.floor(n);
}

function int(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && Number.isInteger(n) ? n : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value) ? value : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
  return list(value).flatMap((item) => (typeof item === "string" ? [item] : []));
}

/** Drops `undefined` values so strict schemas and `toEqual` see only present keys. */
function compact<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  return value;
}

/** Truncates to `max` characters, marking the cut. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `… [${text.length - max} more chars]`;
  if (max <= marker.length) return text.slice(0, max);
  return text.slice(0, max - marker.length) + marker;
}

/** The newest `max` characters of `text`, and whether older ones were cut. */
function tail(text: string, max: number): { text: string; cut: boolean } {
  return text.length <= max ? { text, cut: false } : { text: text.slice(text.length - max), cut: true };
}

/** Text of a `string | (TextContent | ImageContent)[]` content field; images become `[image]`. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of list(content)) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (block.type === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

/** `{ mimeType }` of each image block in `content`. */
function imageBlocks(content: unknown): string[] {
  return list(content).flatMap((block) =>
    isRecord(block) && block.type === "image" ? [str(block.mimeType) ?? "application/octet-stream"] : [],
  );
}

/** JSON-safe `value` when its serialization fits {@link DETAILS_JSON_MAX}; undefined otherwise. */
function boundedJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    return json !== undefined && json.length <= DETAILS_JSON_MAX ? JSON.parse(json) : undefined;
  } catch {
    return undefined;
  }
}

/** Tool arguments for the wire: JSON-safe, long strings cut, streaming internals (`__partialJson`) dropped. */
export function wireArgs(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return truncate(value, ARG_STRING_MAX);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 6) return undefined;
  if (Array.isArray(value)) return value.slice(0, LIST_MAX).map((item) => wireArgs(item, depth + 1) ?? null);
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "__partialJson") continue;
    const projected = wireArgs(item, depth + 1);
    if (projected !== undefined) out[key] = projected;
  }
  return out;
}

// ── Thinking and assistant Markdown ──────────────────────────────────────────

const FENCE_RE = /^( {0,3})([`~]{3,})/;
const EMPTY_COMMENT_RE = /^<!--\s*-->$/;

/**
 * OMP's prose-only thinking display (`formatThinkingForDisplay(text, true)`, tui/src/chat/thinking-display.ts):
 * empty `<!-- -->` sentinel lines are dropped and each fenced code block collapses to a `...` on the line before.
 */
export function proseOnlyThinking(text: string): string {
  const out: string[] = [];
  let fence: { char: string; len: number } | undefined;
  const ellipsis = () => {
    for (let i = out.length - 1; i >= 0; i--) {
      const line = out[i]!.trimEnd();
      if (line === "") continue;
      out[i] = line.endsWith("...") ? line : line.endsWith(".") ? `${line.slice(0, -1)}...` : `${line}...`;
      return;
    }
    out.push("...");
  };
  for (const line of text.split("\n")) {
    const opener = FENCE_RE.exec(line);
    if (fence) {
      if (opener && opener[2]![0] === fence.char && opener[2]!.length >= fence.len && line.trim() === opener[0].trim()) fence = undefined;
      continue;
    }
    if (opener) {
      fence = { char: opener[2]![0]!, len: opener[2]!.length };
      ellipsis();
      continue;
    }
    if (EMPTY_COMMENT_RE.test(line.trim())) continue;
    out.push(line);
  }
  return out.join("\n");
}

const STOP_REASONS = new Set(["stop", "length", "toolUse", "error", "aborted"]);

type Entry<K extends TranscriptEntry["kind"]> = Extract<TranscriptEntry, { kind: K }>;

function toolCalls(message: OmpMessage): ToolCallBlock[] {
  return list(message.content).flatMap((block) =>
    isRecord(block) && block.type === "toolCall" && typeof block.id === "string"
      ? [{ id: block.id, name: str(block.name) ?? "tool", arguments: block.arguments }]
      : [],
  );
}

/** OMP `AIError.Flag` bits on `AssistantMessage.errorId` (packages/ai/src/error/flags.ts). */
const SILENT_ABORT_FLAG = 0x0200_0000;
const USER_INTERRUPT_FLAG = 0x0400_0000;
const ABORT_FLAG = 0x0800_0000;

function hasFlag(message: OmpMessage, flag: number): boolean {
  const id = message.errorId;
  return typeof id === "number" && (id & flag) !== 0;
}

/** OMP `shouldRenderAbortReason`: silent aborts (plan-mode transitions) and Esc interrupts draw no error line. */
function shouldRenderAbortReason(message: OmpMessage): boolean {
  if (hasFlag(message, SILENT_ABORT_FLAG) || message.errorMessage === "__omp.silent_abort__") return false;
  return !(hasFlag(message, USER_INTERRUPT_FLAG) || message.errorMessage === "Interrupted by user");
}

/**
 * OMP's turn-ending error presentation (`resolveAssistantErrorPresentation`, tui transcript-render-helpers.ts):
 * `superseded` retry attempts and quiet aborts show nothing, a `recovered` attempt a dim note, else the error
 * (a generic abort reads "Operation aborted").
 */
function errorPresentation(message: OmpMessage): { kind: "none" } | { kind: "error"; text: string } | { kind: "recovered"; text: string } {
  const recovery = record(message.retryRecovery);
  if (recovery.status === "superseded") return { kind: "none" };
  if (recovery.status === "recovered") {
    const note = (str(recovery.note) ?? "").replace(/\s+/g, " ").trim();
    return { kind: "recovered", text: truncate(note || "retried", 400) };
  }
  const errorMessage = nonEmpty(message.errorMessage);
  if (message.stopReason === "aborted") {
    if (!shouldRenderAbortReason(message)) return { kind: "none" };
    const generic = hasFlag(message, ABORT_FLAG) || !errorMessage || errorMessage === "Request was aborted";
    return { kind: "error", text: generic ? "Operation aborted" : errorMessage };
  }
  if (message.stopReason === "error") return { kind: "error", text: errorMessage ?? "Error" };
  if (errorMessage && shouldRenderAbortReason(message)) return { kind: "error", text: errorMessage };
  return { kind: "none" };
}

/**
 * Assistant entries in OMP's tool timeline (`splitAssistantMessageToolTimeline`): thinking, images and the
 * Markdown before the first tool call (`m<i>`), then each tool call followed by the content OMP draws right after
 * it (Markdown `m<i>:after:<toolCallId>`). The last Markdown piece carries `stopReason`/`errorText`; a quiet
 * abort or superseded retry carries neither, and a recovered retry adds an info notice `m<i>:retry`.
 */
function assistantEntries(message: OmpMessage, index: number, partial: boolean): TranscriptEntry[] {
  const id = messageEntryId(index);
  const entries: TranscriptEntry[] = [];
  let thinking = 0;
  let images = 0;
  let texts: string[] = [];
  let segment = id;
  const flush = () => {
    if (texts.length > 0) entries.push({ id: segment, kind: "assistant", markdown: truncate(texts.join("\n\n"), TEXT_MAX), partial });
    texts = [];
  };
  for (const block of list(message.content)) {
    if (!isRecord(block)) continue;
    if (block.type === "thinking" && typeof block.thinking === "string") {
      const k = thinking++;
      const text = proseOnlyThinking(block.thinking);
      if (text.replace(/[.\s…]/g, "") === "") continue; // OMP skips empty/placeholder traces
      entries.push({ id: `${id}:think${k}`, kind: "thinking", text: truncate(text, TEXT_MAX), proseOnly: true, hidden: false, partial });
    } else if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      texts.push(block.text);
    } else if (block.type === "image") {
      const mimeType = str(block.mimeType) ?? "application/octet-stream";
      entries.push({ id: `${id}:img${images++}`, kind: "image", mimeType, source: "assistant", partial: false });
    } else if (block.type === "toolCall" && typeof block.id === "string") {
      flush();
      entries.push(toolEntry({ id: block.id, name: str(block.name) ?? "tool", arguments: block.arguments }, { stage: "pending" }));
      segment = `${id}:after:${block.id}`;
    }
  }
  flush();
  if (partial) return entries;

  const stopReason = typeof message.stopReason === "string" && STOP_REASONS.has(message.stopReason) ? (message.stopReason as NonNullable<Entry<"assistant">["stopReason"]>) : undefined;
  const presentation = errorPresentation(message);
  const failed = stopReason === "error" || stopReason === "aborted";
  // A user interrupt keeps `aborted` (the turn stopped) without an error line; a silent abort or a retried
  // attempt did not end the turn at all.
  const recovery = record(message.retryRecovery).status;
  const dropStop = failed && (recovery === "superseded" || recovery === "recovered" || hasFlag(message, SILENT_ABORT_FLAG) || message.errorMessage === "__omp.silent_abort__");
  const stop = dropStop ? undefined : stopReason;
  if (stop !== undefined || presentation.kind === "error") {
    // The stop belongs after everything the message drew: a trailing tool call gets an empty closing piece.
    const last = entries.at(-1);
    let tail: TranscriptEntry | undefined;
    if (last?.kind === "tool" && stop !== "toolUse") {
      tail = { id: `${id}:after:${last.call.toolCallId}`, kind: "assistant", markdown: "", partial: false };
      entries.push(tail);
    } else {
      for (let i = entries.length - 1; i >= 0 && !tail; i--) if (entries[i]!.kind === "assistant") tail = entries[i];
      if (!tail && (failed || presentation.kind === "error")) {
        tail = { id, kind: "assistant", markdown: "", partial: false };
        entries.push(tail);
      }
    }
    if (tail?.kind === "assistant") {
      if (stop) tail.stopReason = stop;
      if (presentation.kind === "error") tail.errorText = truncate(presentation.text, TOOL_RESULT_MAX);
    }
  }
  if (presentation.kind === "recovered") entries.push({ id: `${id}:retry`, kind: "notice", level: "info", text: presentation.text, partial: false });
  return entries;
}

// ── Tool views ───────────────────────────────────────────────────────────────

/** OMP's bash notices (`formatWallTimeNotice` / `formatExitCodeNotice`) the TUI strips from the output pane. */
const BASH_NOTICE_RE = /^(?:Wall time: [\d.]+ seconds|Command exited with code -?\d+)$/;

function stripBashNotices(output: string): { output: string; exitCode?: number } {
  const lines = output.split("\n");
  let exitCode: number | undefined;
  while (lines.length > 0) {
    const last = lines.at(-1)!.trim();
    if (last === "") {
      lines.pop();
      continue;
    }
    if (!BASH_NOTICE_RE.test(last)) break;
    const code = /code (-?\d+)$/.exec(last)?.[1];
    if (code !== undefined) exitCode = Number(code);
    lines.pop();
  }
  return { output: lines.join("\n"), exitCode };
}

const READ_SELECTOR_RE = /:(raw|conflicts|img|-?\d+(?:[-+]\d*)?(?:,\d+(?:[-+]\d*)?)*)(?::raw)?$/;

/** `path` / `path:selector` as the model called read; URLs keep their colons. */
function splitReadPath(raw: string): { path: string; selector?: string } {
  const match = READ_SELECTOR_RE.exec(raw);
  if (!match || match.index === 0) return { path: raw };
  return { path: raw.slice(0, match.index), selector: raw.slice(match.index + 1) };
}

function firstLines(text: string, lines: number): string {
  return truncate(text.split("\n").slice(0, lines).join("\n"), PREVIEW_MAX);
}

/**
 * Standard unified hunks from OMP's numbered edit diff (`crates/pi-edit/src/diff_string.rs`): rows
 * `<+|-| ><line>|<text>` where context and removed rows carry old line numbers, added rows new ones, and an
 * empty row (or `...`) marks a gap. Hunks also split where line numbers jump.
 */
export function numberedDiffToUnified(diff: string): { diff: string; additions: number; deletions: number } {
  const out: string[] = [];
  let additions = 0;
  let deletions = 0;
  let delta = 0; // new - old line offset before the current hunk
  let hunk: { oldStart: number; newStart: number; oldCount: number; newCount: number; rows: string[]; nextOld: number; nextNew: number } | undefined;
  const close = () => {
    if (!hunk) return;
    const oldStart = hunk.oldCount === 0 ? hunk.oldStart - 1 : hunk.oldStart;
    const newStart = hunk.newCount === 0 ? hunk.newStart - 1 : hunk.newStart;
    out.push(`@@ -${oldStart},${hunk.oldCount} +${newStart},${hunk.newCount} @@`, ...hunk.rows);
    delta += hunk.newCount - hunk.oldCount;
    hunk = undefined;
  };
  for (const row of diff.split("\n")) {
    const match = /^([+\- ])(\d+)\|(.*)$/s.exec(row);
    if (!match) {
      close();
      continue;
    }
    const [, sign, digits, text] = match;
    const line = Number(digits);
    if (sign === "+") {
      if (hunk && line !== hunk.nextNew) close();
      hunk ??= { oldStart: line - delta, newStart: line, oldCount: 0, newCount: 0, rows: [], nextOld: line - delta, nextNew: line };
      hunk.rows.push(`+${text}`);
      hunk.newCount++;
      hunk.nextNew++;
      additions++;
    } else {
      if (hunk && line !== hunk.nextOld) close();
      hunk ??= { oldStart: line, newStart: line + delta, oldCount: 0, newCount: 0, rows: [], nextOld: line, nextNew: line + delta };
      hunk.rows.push(`${sign}${text}`);
      hunk.oldCount++;
      hunk.nextOld++;
      if (sign === " ") {
        hunk.newCount++;
        hunk.nextNew++;
      } else {
        deletions++;
      }
    }
  }
  close();
  return { diff: out.join("\n"), additions, deletions };
}

/** Counts of a diff that is already unified (or anything else): `+`/`-` rows outside headers. */
function unifiedStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++") || row.startsWith("---")) continue;
    if (row.startsWith("+")) additions++;
    else if (row.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function editedFile(path: string, rawDiff: string, extra: Partial<EditedFile>): EditedFile {
  const numbered = /^[+\- ]\d+\|/m.test(rawDiff);
  const converted = numbered ? numberedDiffToUnified(rawDiff) : { diff: rawDiff, ...unifiedStats(rawDiff) };
  return compact({
    path,
    ...extra,
    diff: truncate(converted.diff, TEXT_MAX),
    additions: rawDiff ? converted.additions : undefined,
    deletions: rawDiff ? converted.deletions : undefined,
  });
}

function editFiles(args: Record<string, unknown>, details: Record<string, unknown>, errorText: string | undefined): EditedFile[] {
  const perFile = list(details.perFileResults).filter(isRecord);
  if (perFile.length > 0) {
    return perFile.map((file) =>
      editedFile(str(file.path) ?? "", str(file.diff) ?? "", {
        sourcePath: str(file.sourcePath),
        op: str(file.op),
        error: nonEmpty(file.displayErrorText),
      }),
    );
  }
  const argPath = str(args.path) ?? str(args.file_path);
  if (typeof details.diff === "string" || typeof details.path === "string") {
    return [
      editedFile(argPath ?? str(details.path) ?? "", str(details.diff) ?? "", {
        sourcePath: str(details.sourcePath),
        op: str(details.op),
        error: errorText,
      }),
    ];
  }
  // Not settled yet (or failed before producing details): the files the call names.
  const paths = argPath !== undefined ? [argPath] : [...(str(args.input) ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1]!.trim());
  return paths.map((path) => compact({ path, diff: "", error: errorText }));
}

function subagentStatus(value: unknown): SubagentProgress["status"] {
  return value === "pending" || value === "running" || value === "completed" || value === "failed" || value === "aborted" ? value : "running";
}

function subagentProgress(raw: Record<string, unknown>, names: (string | undefined)[]): SubagentProgress {
  const index = count(raw.index) ?? 0;
  const retry = record(raw.retryState);
  const failure = record(raw.retryFailure);
  const source = raw.agentSource;
  return compact({
    id: nonEmpty(raw.id) ?? `agent-${index}`,
    index,
    agent: str(raw.agent) ?? "task",
    name: names[index],
    agentSource: source === "bundled" || source === "user" || source === "project" ? source : undefined,
    status: subagentStatus(raw.status),
    task: truncate(str(raw.assignment) ?? str(raw.task) ?? "", PREVIEW_MAX),
    sessionFile: str(raw.sessionFile),
    parentToolCallId: str(raw.parentToolCallId),
    currentTool: str(raw.currentTool),
    currentToolArgs: raw.currentToolArgs === undefined ? undefined : truncate(str(raw.currentToolArgs) ?? "", 240),
    lastIntent: str(raw.lastIntent),
    recentOutput: Array.isArray(raw.recentOutput) ? strings(raw.recentOutput).slice(0, 8).reverse().map((line) => truncate(line, 400)) : undefined,
    toolCount: count(raw.toolCount) ?? 0,
    requests: count(raw.requests) ?? 0,
    tokens: nonNeg(raw.tokens) ?? 0,
    contextTokens: nonNeg(raw.contextTokens),
    contextWindow: nonNeg(raw.contextWindow),
    cost: nonNeg(raw.cost) ?? 0,
    durationMs: nonNeg(raw.durationMs) ?? 0,
    resolvedModel: str(raw.resolvedModel),
    retryState:
      Object.keys(retry).length > 0
        ? {
            attempt: count(retry.attempt) ?? 0,
            maxAttempts: count(retry.maxAttempts) ?? 0,
            delayMs: nonNeg(retry.delayMs) ?? 0,
            errorMessage: truncate(str(retry.errorMessage) ?? "", 400),
          }
        : undefined,
    retryFailure:
      Object.keys(failure).length > 0 ? { attempt: count(failure.attempt) ?? 0, errorMessage: truncate(str(failure.errorMessage) ?? "", 400) } : undefined,
  });
}

function subagentResult(raw: Record<string, unknown>, names: (string | undefined)[]): SubagentResult {
  const index = count(raw.index) ?? 0;
  const exitCode = int(raw.exitCode) ?? 0;
  const error = nonEmpty(raw.error);
  const output = tail(str(raw.output) ?? "", PREVIEW_MAX);
  return compact({
    id: nonEmpty(raw.id) ?? `agent-${index}`,
    index,
    agent: str(raw.agent) ?? "task",
    name: names[index],
    status: raw.aborted === true ? "aborted" : exitCode === 0 && !error ? "completed" : "failed",
    exitCode,
    output: output.text,
    outputTruncated: output.cut || raw.truncated === true,
    error: error === undefined ? undefined : truncate(error, TOOL_RESULT_MAX),
    durationMs: nonNeg(raw.durationMs) ?? 0,
    tokens: nonNeg(raw.tokens),
    resolvedModel: str(raw.resolvedModel),
    outputPath: str(raw.outputPath),
  });
}

function askQuestions(args: Record<string, unknown>, details: Record<string, unknown>): Extract<ToolCallView, { view: "ask" }>["questions"] {
  const optionLabels = (value: unknown) => list(value).flatMap((o) => (typeof o === "string" ? [o] : isRecord(o) && typeof o.label === "string" ? [o.label] : []));
  const results = list(details.results).filter(isRecord);
  if (results.length > 0) {
    return results.map((r) =>
      compact({
        id: str(r.id),
        question: str(r.question) ?? "",
        options: strings(r.options),
        multi: bool(r.multi),
        selected: strings(r.selectedOptions),
        customInput: str(r.customInput),
        note: str(r.note),
        timedOut: bool(r.timedOut),
      }),
    );
  }
  const answers = list(details.answers).filter(isRecord);
  if (answers.length > 0) {
    const parsedFields = new Map<string, HtmlFormField>();
    if (typeof args.html === "string") {
      for (const field of parseHtmlForm(args.html).fields) {
        if (field.name && !parsedFields.has(field.name)) parsedFields.set(field.name, field);
      }
    }
    const notesByKey = new Map<string, string[]>();
    for (const note of list(details.notes).filter(isRecord)) {
      const name = str(note.name) ?? "";
      const question = str(note.question) ?? "";
      const text = str(note.text);
      if (!text) continue;
      const key = `${name}\0${question}`;
      const bucket = notesByKey.get(key) ?? [];
      const option = str(note.option);
      bucket.push(option ? `${option}: ${text}` : text);
      notesByKey.set(key, bucket);
    }
    const otherPrefix = `${HTML_FORM_OTHER_LABEL}: `;
    return answers.map((item) => {
      const name = str(item.name);
      const question = str(item.question) ?? name ?? "";
      const answerText = str(item.answer) ?? "";
      const field = name ? parsedFields.get(name) : undefined;
      const options =
        field?.kind === "choice"
          ? field.options.filter((o) => !o.disabled).map((o) => o.label.replace(/\s+/g, " ").trim() || o.value)
          : [];
      const multi = field?.kind === "choice" ? field.multi : undefined;
      let selected: string[] | undefined;
      let customInput: string | undefined;
      if (answerText) {
        if (field?.kind === "choice") {
          if (answerText.startsWith(otherPrefix)) {
            customInput = answerText.slice(otherPrefix.length);
          } else if (options.includes(answerText)) {
            selected = [answerText];
          } else if (field.multi) {
            const parts = answerText.split(", ");
            const picked: string[] = [];
            const custom: string[] = [];
            for (const part of parts) {
              if (options.includes(part)) picked.push(part);
              else if (part.startsWith(otherPrefix)) custom.push(part.slice(otherPrefix.length));
              else custom.push(part);
            }
            if (picked.length > 0) selected = picked;
            if (custom.length > 0) customInput = custom.join(", ");
          } else {
            customInput = answerText;
          }
        } else {
          customInput = answerText;
        }
      }
      const noteLines = notesByKey.get(`${name ?? ""}\0${question}`);
      return compact({
        id: name,
        question,
        options,
        multi,
        selected,
        customInput,
        note: noteLines?.join("; "),
        timedOut: bool(details.timedOut),
      });
    });
  }
  if (typeof details.question === "string") {
    return [
      compact({
        question: details.question,
        options: details.options !== undefined ? optionLabels(details.options) : optionLabels(args.options),
        multi: bool(details.multi),
        selected: details.selectedOptions !== undefined ? strings(details.selectedOptions) : undefined,
        customInput: str(details.customInput),
        note: str(details.note),
        timedOut: bool(details.timedOut),
      }),
    ];
  }
  if (details.chatRedirect === true && Array.isArray(details.questions)) {
    return strings(details.questions).map((question) => ({ question, options: [] }));
  }
  if (typeof args.html === "string") {
    const seen = new Set<string>();
    return parseHtmlForm(args.html).fields.flatMap((field) => {
      if (!field.name || seen.has(field.name)) return [];
      seen.add(field.name);
      const options =
        field.kind === "choice"
          ? field.options.filter((o) => !o.disabled).map((o) => o.label.replace(/\s+/g, " ").trim() || o.value)
          : [];
      return [
        compact({
          id: field.name,
          question: field.question || field.name,
          options,
          multi: field.kind === "choice" ? field.multi : undefined,
        }),
      ];
    });
  }
  const asked = list(args.questions).filter(isRecord);
  if (asked.length > 0) {
    return asked.map((q) => compact({ id: str(q.id), question: str(q.question) ?? "", options: optionLabels(q.options), multi: bool(q.multi) }));
  }
  return typeof args.question === "string" ? [compact({ question: args.question, options: optionLabels(args.options), multi: bool(args.multi) })] : [];
}

/** Characters of a wait job's result/error text carried (OMP's poll card previews at most four 80-column lines). */
const WAIT_JOB_TEXT_MAX = 1024;

/** OMP's `stripTaskResultEnvelope` (tui/src/tools/wait.ts): a `<task-result>` envelope previews as its body. */
function stripTaskResultEnvelope(text: string): string {
  if (!text.startsWith("<task-result")) return text;
  return /<(output|preview)(?:\s[^>]*)?>\n?([\s\S]*?)\n?<\/\1>/.exec(text)?.[2]?.trim() || text;
}

function waitJobText(value: unknown): string | undefined {
  const text = nonEmpty(value)?.trim();
  return text === undefined ? undefined : truncate(stripTaskResultEnvelope(text), WAIT_JOB_TEXT_MAX);
}

type ToolBase = Pick<ToolCallView, "toolCallId" | "args" | "isError" | "contentText" | "async">;

/** The `wait` poll card from OMP's `CoordinationDetails` (`{op:"wait", jobs, agents?, waited?, interrupted?}`). */
function waitView(base: ToolBase, lifecycle: ToolPhase, details: Record<string, unknown>): Extract<ToolCallView, { view: "wait" }> {
  const jobs = list(details.jobs)
    .filter(isRecord)
    .slice(0, LIST_MAX)
    .map((job) => {
      const status: WaitJob["status"] = job.status === "completed" || job.status === "failed" || job.status === "cancelled" ? job.status : "running";
      return compact({
        id: str(job.id) ?? "",
        type: str(job.type) ?? "job",
        status,
        label: str(job.label) ?? "",
        durationMs: nonNeg(job.durationMs) ?? 0,
        exitCode: int(job.exitCode),
        resultText: waitJobText(job.resultText),
        errorText: waitJobText(job.errorText),
      });
    });
  const agents = list(details.agents)
    .filter(isRecord)
    .slice(0, LIST_MAX)
    .map((agent) =>
      compact({ id: str(agent.id) ?? "", parentId: str(agent.parentId), activity: str(agent.activity), ageMs: nonNeg(agent.ageMs) ?? 0, live: agent.live === true }),
    );
  const waited = record(details.waited);
  const message =
    typeof waited.from === "string" && typeof waited.body === "string"
      ? compact({ from: waited.from, body: truncate(waited.body, PREVIEW_MAX), reply: typeof waited.replyTo === "string" ? true : undefined })
      : undefined;
  const interrupted = details.interrupted === true ? true : undefined;
  // OMP paints the status line ⚠ when a wait watched nothing, or when a job failed.
  const empty = jobs.length === 0 && agents.length === 0 && !message && !interrupted;
  const phase = lifecycle === "success" && (empty || jobs.some((job) => job.status === "failed")) ? "warning" : lifecycle;
  return { ...base, phase, view: "wait", toolName: "wait", jobs, agents, waited: message, interrupted };
}

/** Base phase before tool-specific warnings: from the lifecycle stage, `isError` and a parked job's state. */
function lifecyclePhase(stage: ToolStage, asyncState: ToolAsync["state"] | undefined): ToolPhase {
  if (!("outcome" in stage)) return stage.stage;
  if (asyncState === "running") return stage.stage === "partial" ? "partial" : "running";
  if (asyncState === "failed") return "error";
  if (asyncState === undefined && stage.stage === "partial") return "partial";
  return stage.outcome.isError ? "error" : "success";
}

/** A tool call's typed view at `stage`. */
export function toolCallView(call: ToolCallBlock, stage: ToolStage): ToolCallView {
  const outcome = "outcome" in stage ? stage.outcome : undefined;
  const args = record(call.arguments);
  const details = record(outcome?.details);
  const text = outcome ? contentText(outcome.content) : "";
  const asyncRaw = record(details.async);
  const asyncState: ToolAsync["state"] | undefined =
    asyncRaw.state === "running" || asyncRaw.state === "completed" || asyncRaw.state === "failed" ? asyncRaw.state : undefined;
  let phase = lifecyclePhase(stage, asyncState);
  const isError = outcome && stage.stage === "final" ? outcome.isError : undefined;
  const errorText = outcome?.isError ? nonEmpty(truncate(text, TOOL_RESULT_MAX)) : undefined;
  const base = {
    toolCallId: call.id,
    toolName: call.name,
    args: wireArgs(call.arguments) ?? {},
    isError,
    contentText: outcome && text ? truncate(text, TOOL_RESULT_MAX) : undefined,
    async: asyncState ? { state: asyncState, jobId: str(asyncRaw.jobId) ?? "", type: str(asyncRaw.type) ?? call.name } : undefined,
  };
  const settled = phase === "success";
  const view = ((): ToolCallView => {
    switch (call.name) {
      case "bash": {
        const stripped = stripBashNotices(text);
        const out = tail(stripped.output, TOOL_PARTIAL_TAIL_MAX);
        const exitCode = int(details.exitCode) ?? stripped.exitCode;
        const timedOut = bool(details.timedOut);
        if (exitCode !== undefined && exitCode !== 0 && phase !== "partial" && phase !== "running") phase = "error";
        else if (timedOut && settled) phase = "warning";
        return {
          ...base,
          contentText: undefined,
          phase,
          view: "bash",
          toolName: "bash",
          command: str(args.command) ?? "",
          cwd: str(args.cwd),
          exitCode,
          timedOut,
          wallTimeMs: nonNeg(details.wallTimeMs),
          outputTail: out.text,
          outputTruncated: out.cut,
        };
      }
      case "read": {
        const raw = str(args.path) ?? str(args.file_path) ?? "";
        const display = record(details.displayContent);
        const previewText = str(display.text);
        const conflictCount = count(details.conflictCount);
        if (conflictCount && settled) phase = "warning";
        const target: ReadTarget = compact({
          ...splitReadPath(raw),
          isDirectory: bool(details.isDirectory),
          conflictCount,
          contentType: str(details.contentType),
          previewText: previewText === undefined ? undefined : firstLines(previewText, 40),
          startLine: previewText === undefined ? undefined : (count(display.startLine) || undefined),
          totalLines: count(details.totalLines),
        });
        return { ...base, contentText: errorText, phase, view: "read", toolName: "read", targets: [target] };
      }
      case "write": {
        const path = str(args.path) ?? str(args.file_path) ?? "";
        const content = str(args.content);
        const xdev = typeof details.xdev === "string" ? details.xdev : path.startsWith("xd://") ? path.slice(5).split("/")[0] : undefined;
        return {
          ...base,
          phase,
          view: "write",
          toolName: "write",
          path,
          lineCount: content === undefined ? undefined : content === "" ? 0 : content.replace(/\n$/, "").split("\n").length,
          previewText: content === undefined ? undefined : firstLines(content, 40),
          madeExecutable: bool(details.madeExecutable),
          xdev,
        };
      }
      case "edit":
      case "apply_patch": {
        const files = editFiles(args, details, errorText);
        if (settled && files.some((f) => f.error)) phase = "warning";
        return { ...base, contentText: errorText, phase, view: "edit", toolName: call.name, files };
      }
      case "grep": {
        const missingPaths = Array.isArray(details.missingPaths) ? strings(details.missingPaths) : undefined;
        if (settled && missingPaths && missingPaths.length > 0) phase = "warning";
        const displayContent = str(details.displayContent);
        return {
          ...base,
          contentText: errorText,
          phase,
          view: "grep",
          toolName: "grep",
          pattern: str(args.pattern) ?? "",
          matchCount: count(details.matchCount),
          fileCount: count(details.fileCount),
          displayText: displayContent === undefined ? undefined : truncate(displayContent, PREVIEW_MAX),
          missingPaths,
        };
      }
      case "glob": {
        const files = Array.isArray(details.files) ? strings(details.files) : text.split("\n").filter((line) => line.trim() !== "");
        return {
          ...base,
          phase,
          view: "glob",
          toolName: "glob",
          pattern: str(args.pattern) ?? str(args.path),
          paths: outcome && !outcome.isError ? files.slice(0, LIST_MAX) : [],
          truncated: bool(details.truncated) ?? (details.resultLimitReached !== undefined ? true : undefined) ?? (files.length > LIST_MAX || undefined),
        };
      }
      case "find":
        return {
          ...base,
          phase,
          view: "find",
          toolName: "find",
          query: str(args.query) ?? str(details.query) ?? "",
          hits: list(details.hits)
            .flatMap((hit) => (isRecord(hit) && typeof hit.rel === "string" ? [hit.rel] : []))
            .slice(0, LIST_MAX),
        };
      case "task": {
        const items = list(args.tasks).filter(isRecord);
        const names = items.length > 0 ? items.map((item) => str(item.name)) : [str(args.name)];
        const single = items.length === 1 ? items[0]! : items.length === 0 ? args : undefined;
        const progress = list(details.progress).filter(isRecord).slice(0, LIST_MAX).map((p) => subagentProgress(p, names));
        const results = Array.isArray(details.results) ? details.results.filter(isRecord).slice(0, LIST_MAX).map((r) => subagentResult(r, names)) : undefined;
        if (settled && results?.some((r) => r.status !== "completed")) phase = "warning";
        return {
          ...base,
          phase,
          view: "task",
          toolName: "task",
          agent: str(single?.agent) ?? str(args.agent),
          name: single ? str(single.name) : undefined,
          task: single ? str(single.task) : str(args.context),
          progress,
          results,
        };
      }
      case "web_search": {
        const response = record(details.response);
        const error = nonEmpty(details.error);
        return {
          ...base,
          phase,
          view: "web_search",
          toolName: "web_search",
          query: str(args.query),
          provider: str(response.provider),
          answer: str(response.answer) === undefined ? undefined : truncate(str(response.answer)!, PREVIEW_MAX),
          sources: list(response.sources)
            .filter(isRecord)
            .slice(0, 50)
            .map((s) => compact({ title: str(s.title) ?? str(s.url) ?? "", url: str(s.url) ?? "", snippet: str(s.snippet) === undefined ? undefined : truncate(str(s.snippet)!, 600) })),
          error,
        };
      }
      case "eval": {
        const language = (value: unknown) => (value === "python" || value === "js" ? value : undefined);
        return {
          ...base,
          phase,
          view: "eval",
          toolName: "eval",
          language: language(details.language),
          cells: list(details.cells)
            .filter(isRecord)
            .slice(0, 50)
            .map((cell, i) =>
              compact({
                index: count(cell.index) ?? i,
                language: language(cell.language),
                code: truncate(str(cell.code) ?? "", PREVIEW_MAX),
                output: tail(str(cell.output) ?? "", PREVIEW_MAX).text,
                status: str(cell.status) ?? "complete",
                exitCode: int(cell.exitCode),
              }),
            ),
        };
      }
      case "todo":
        return {
          ...base,
          phase,
          view: "todo",
          toolName: "todo",
          op: str(details.op) ?? str(args.op),
          phases: list(details.phases)
            .filter(isRecord)
            .map((p) => ({
              name: str(p.name) ?? "",
              tasks: list(p.tasks)
                .filter(isRecord)
                .map((t) => compact({ content: str(t.content) ?? "", status: str(t.status) ?? "pending", blocker: str(t.blocker) })),
            })),
        };
      case "ask": {
        const questions = askQuestions(args, details);
        const chatRedirect = bool(details.chatRedirect);
        if (settled && (chatRedirect || questions.some((q) => q.timedOut))) phase = "warning";
        return { ...base, phase, view: "ask", toolName: "ask", questions, chatRedirect };
      }
      case "wait":
        return waitView(base, phase, details);
      default: {
        if (!call.name.startsWith("mcp__")) return { ...base, phase, view: "generic", details: boundedJson(outcome?.details) };
        // OMP mints `mcp__<server>_<tool>` (mcp/tool-bridge.ts); the result's details name both exactly.
        const rest = call.name.slice("mcp__".length);
        const cut = rest.includes("__") ? rest.indexOf("__") : rest.indexOf("_");
        const { rawContent: _raw, serverName, mcpToolName, ...extra } = details;
        return {
          ...base,
          phase,
          view: "mcp",
          server: nonEmpty(serverName) ?? (cut > 0 ? rest.slice(0, cut) : rest || "mcp"),
          tool: nonEmpty(mcpToolName) ?? (cut > 0 ? rest.slice(cut).replace(/^_+/, "") || rest : rest || call.name),
          details: Object.keys(extra).length > 0 ? boundedJson(extra) : undefined,
        };
      }
    }
  })();
  return compact(view);
}

/** The `tool:<id>` entry for `call` at `stage`; partial until settled (a parked job stays partial while it runs). */
export function toolEntry(call: ToolCallBlock, stage: ToolStage): Entry<"tool"> {
  const view = toolCallView(call, stage);
  const settled = view.phase === "success" || view.phase === "warning" || view.phase === "error";
  return { id: toolEntryId(call.id), kind: "tool", partial: !settled, call: view };
}

// ── Messages ─────────────────────────────────────────────────────────────────

/** ISO form of an OMP message's `timestamp` (epoch ms, set when the message is created); undefined when absent. */
export function messageTime(message: OmpMessage): string | undefined {
  const at = message.timestamp;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return undefined;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function stamped(entries: TranscriptEntry[], message: OmpMessage): TranscriptEntry[] {
  const timestamp = messageTime(message);
  return timestamp === undefined ? entries : entries.map((entry) => ({ ...entry, timestamp }));
}

/**
 * Entries owned by one non-toolResult message (tool results are merged into their call's entry), stamped
 * with the message's time. `partial` marks the still-streaming assistant message.
 */
export function projectOwnEntries(message: OmpMessage, index: number, partial = false): TranscriptEntry[] {
  return stamped(unstampedEntries(message, index, partial), message);
}

function execEntry(message: OmpMessage): { output: string; exitCode?: number; cancelled: boolean; excludeFromContext?: boolean } {
  return compact({
    output: tail(str(message.output) ?? "", TOOL_PARTIAL_TAIL_MAX).text,
    exitCode: int(message.exitCode),
    cancelled: message.cancelled === true,
    excludeFromContext: bool(message.excludeFromContext),
  });
}

function unstampedEntries(message: OmpMessage, index: number, partial: boolean): TranscriptEntry[] {
  const id = messageEntryId(index);
  switch (message.role) {
    case "user": {
      // A synthetic user turn (harness-injected, e.g. advisor session updates) draws collapsed in the TUI.
      const entry: Entry<"user"> = { id, kind: "user", text: truncate(contentText(message.content), USER_TEXT_MAX), partial: false };
      if (message.synthetic === true) entry.synthetic = true;
      if (message.liveSteered === true) entry.liveSteered = true;
      return entry.text ? [entry] : [];
    }
    case "developer":
      // Model-facing reminders and continuations: OMP's transcript draws nothing for them (ui-helpers.ts and
      // chat-transcript-builder.ts take no text from a `developer` message).
      return [];
    case "assistant":
      return assistantEntries(message, index, partial);
    case "custom":
    case "hookMessage":
      return customEntries(message, id);
    case "bashExecution":
      return [{ id, kind: "bashExecution", command: str(message.command) ?? "", ...execEntry(message), partial: false }];
    case "pythonExecution":
      return [{ id, kind: "pythonExecution", code: truncate(str(message.code) ?? "", TEXT_MAX), ...execEntry(message), partial: false }];
    case "compactionSummary":
      return [
        compact({
          id,
          kind: "compaction",
          method: str(message.method),
          summary: truncate(str(message.summary) ?? "", TEXT_MAX),
          shortSummary: str(message.shortSummary),
          tokensBefore: nonNeg(message.tokensBefore) ?? 0,
          tokensAfter: nonNeg(message.tokensAfter),
          warning: nonEmpty(message.warning),
          imageCount: Array.isArray(message.images) && message.images.length > 0 ? message.images.length : undefined,
          partial: false,
        }),
      ];
    case "branchSummary":
      return [{ id, kind: "branchSummary", summary: truncate(str(message.summary) ?? "", TEXT_MAX), fromId: str(message.fromId) ?? "root", partial: false }];
    case "fileMention":
      return [
        {
          id,
          kind: "fileMention",
          files: list(message.files)
            .filter(isRecord)
            .filter((file) => typeof file.path === "string")
            .slice(0, LIST_MAX)
            .map((file) =>
              compact({
                path: file.path as string,
                lineCount: count(file.lineCount),
                skippedReason: nonEmpty(file.skippedReason),
                byteSize: count(file.byteSize),
                image: isRecord(file.image) ? true : undefined,
              }),
            ),
          partial: false,
        },
      ];
    default: {
      // Roles OMP's builder does not draw; keep any text as a framed card, drop empty ones.
      const text = contentText(message.content);
      if (text.trim() === "") return [];
      return [{ id, kind: "custom", customType: `role:${message.role}`, text: truncate(text, TEXT_MAX), presentation: "framed", partial: false }];
    }
  }
}

/** OMP's `<advisory advisor="…" severity="…">note</advisory>` elements (advise-tool.ts `formatAdvisorBatchContent`). */
const ADVISORY_RE = /<advisory\b([^>]*)>\n?([\s\S]*?)\n?<\/advisory>/g;

function unescapeXml(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name]!);
}

function advisorNotes(details: Record<string, unknown>, raw: string): Entry<"advisor">["notes"] {
  const severity = (value: unknown) => (value === "nit" || value === "concern" || value === "blocker" ? value : undefined);
  const notes = list(details.notes).filter(isRecord);
  if (notes.length > 0) {
    return notes
      .filter((n) => typeof n.note === "string")
      .slice(0, LIST_MAX)
      .map((n) => compact({ note: truncate(n.note as string, PREVIEW_MAX), severity: severity(n.severity), advisor: nonEmpty(n.advisor) }));
  }
  // Sessions without `details`: read the notes back out of the model-facing XML, never show the XML itself.
  return [...raw.matchAll(ADVISORY_RE)].slice(0, LIST_MAX).map(([, attrs, body]) => {
    const attr = (name: string) => {
      const value = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs!)?.[1];
      return value === undefined ? undefined : unescapeXml(value);
    };
    return compact({ note: truncate(unescapeXml(body!.trim()), PREVIEW_MAX), severity: severity(attr("severity")), advisor: nonEmpty(attr("advisor")) });
  });
}

/** OMP's `/tan` work preview (background-tan-message.ts `previewWork`): one line, 56 characters. */
function previewWork(work: string): string {
  const line = work.replace(/\t/g, "   ").trim().replace(/\s+/g, " ");
  return line.length <= 56 ? line : `${line.slice(0, 55)}…`;
}

/** `launch-completion` rows (transcript-render-helpers.ts `buildLaunchCompletionBlock`): one per daemon. */
function launchCompletionEntries(id: string, details: Record<string, unknown>, raw: string): TranscriptEntry[] {
  const daemons = list(details.daemons).filter(isRecord);
  if (daemons.length === 0) return raw.trim() ? [{ id, kind: "status", label: truncate(raw.trim(), PREVIEW_MAX), tone: "success", partial: false }] : [];
  return daemons.slice(0, LIST_MAX).map((daemon, k) => {
    const exitCode = int(daemon.exitCode);
    const failed = daemon.state === "failed" || (exitCode !== undefined && exitCode !== 0);
    const startedAt = num(daemon.startedAt);
    const exitedAt = num(daemon.exitedAt);
    return compact({
      id: k === 0 ? id : `${id}:status${k}`,
      kind: "status" as const,
      label: failed ? "Supervised process failed" : "Supervised process completed",
      tone: failed ? ("failure" as const) : ("success" as const),
      jobId: str(daemon.name) ?? "process",
      exitCode,
      durationMs: startedAt !== undefined && exitedAt !== undefined && exitedAt >= startedAt ? exitedAt - startedAt : undefined,
      partial: false,
    });
  });
}

const IRC_DIRECTIONS: Record<string, Entry<"irc">["direction"]> = {
  "irc:incoming": "incoming",
  "irc:autoreply": "autoreply",
  "irc:relay": "relay",
  "irc:workpool": "workpool",
};

/**
 * A `display: true` custom/hook message as OMP's transcript dispatch draws it (chat-transcript-builder.ts
 * `#appendCustomMessage`): designed cards become typed entries built from `details` (never the model-facing
 * `content`), anything else a framed card. `display: false` messages are model context only; the TUI omits them.
 * Also used for IRC relay observations, which reach the phone only as `irc_message` session events.
 */
export function customEntries(message: OmpMessage, id: string): TranscriptEntry[] {
  if (message.display !== true) return [];
  const customType = str(message.customType) ?? message.role;
  const details = record(message.details);
  const raw = contentText(message.content);
  const direction = IRC_DIRECTIONS[customType];
  if (direction) {
    // Relay/workpool content is `[IRC a → b]\n\n<body>`; incoming content is a model-facing notice.
    const body = str(direction === "incoming" ? details.message : details.body) ?? (direction === "incoming" ? "" : raw.replace(/^\[[^\n]*\]\n\n/, ""));
    return [
      compact({
        id,
        kind: "irc" as const,
        direction,
        from: nonEmpty(details.from),
        to: nonEmpty(details.to),
        pool: nonEmpty(details.pool),
        mode: nonEmpty(details.mode),
        body: truncate(body, TEXT_MAX),
        reply: nonEmpty(details.replyTo) ? true : undefined,
        partial: false,
      }),
    ];
  }
  switch (customType) {
    case "advisor": {
      const notes = advisorNotes(details, raw);
      if (notes.length === 0) return [];
      return [{ id, kind: "advisor", notes, blockerCount: notes.filter((n) => n.severity === "blocker").length, partial: false }];
    }
    case "background-tan-dispatch": {
      const work = nonEmpty(details.work);
      return [
        compact({
          id,
          kind: "status" as const,
          label: "Tangent dispatched",
          tone: "neutral" as const,
          tag: "task",
          jobId: str(details.jobId) ?? "unknown",
          detail: work === undefined ? undefined : previewWork(work),
          partial: false,
        }),
      ];
    }
    case "launch-completion":
      return launchCompletionEntries(id, details, raw);
    case "lsp-late-diagnostic": {
      const files = list(details.files)
        .filter(isRecord)
        .slice(0, LIST_MAX)
        .map((file) =>
          compact({
            path: str(file.path) ?? "",
            summary: nonEmpty(file.summary),
            errored: bool(file.errored),
            messages: Array.isArray(file.messages) ? strings(file.messages).slice(0, LIST_MAX).map((m) => truncate(m, 2000)) : undefined,
          }),
        );
      return files.length === 0 ? [] : [{ id, kind: "diagnostics", title: "Late diagnostics", files, partial: false }];
    }
    case "collab-prompt":
      return [{ id, kind: "collabPrompt", from: nonEmpty(details.from)?.trim() ?? "guest", text: truncate(raw, TEXT_MAX), partial: false }];
    case "skill-prompt": {
      const name = nonEmpty(details.name);
      if (name === undefined) break;
      return [
        compact({
          id,
          kind: "skillPrompt" as const,
          name,
          path: nonEmpty(details.path),
          args: nonEmpty(details.args),
          prompt: str(details.prompt) === undefined ? undefined : truncate(str(details.prompt)!, TEXT_MAX),
          lineCount: count(details.lineCount),
          text: truncate(raw, TEXT_MAX),
          attribution: message.attribution === "user" ? ("user" as const) : ("agent" as const),
          partial: false,
        }),
      ];
    }
    case "handoff": {
      // OMP `extractHandoffDocument`: the body of `<handoff-context>`, without the tags.
      const open = raw.indexOf("<handoff-context>");
      const start = open + "<handoff-context>".length;
      const close = open < 0 ? -1 : raw.indexOf("</handoff-context>", start);
      const document = open < 0 ? raw : raw.slice(start, close < 0 ? undefined : close);
      return [{ id, kind: "handoff", document: truncate(document.trim(), TEXT_MAX), partial: false }];
    }
    case "collab-entry-too-large":
      return raw.trim() ? [{ id, kind: "notice", level: "warning", text: truncate(raw.trim(), PREVIEW_MAX), partial: false }] : [];
  }
  const text = truncate(customType === "async-result" ? asyncResultText(raw) : raw, TEXT_MAX);
  return [
    compact({
      id,
      kind: "custom" as const,
      customType,
      text,
      details: boundedJson(message.details),
      presentation: customType === "live-delegation" ? ("accent" as const) : ("framed" as const),
      partial: false,
    }),
  ];
}

/**
 * The human part of OMP's background-job delivery (prompts/tools/async-result.md): the `<system-notice>` wrapper,
 * its "Resume your work …" lead-in, each `<task-result …>` envelope (reduced to its `<output>`/`<preview>` body,
 * as OMP's own job view does in tools/hub/jobs.ts `stripTaskResultEnvelope`) and the model-facing "is now idle —
 * message it via `write agent://…`" pointer are dropped. A JSON string body (a `yield` payload) is unquoted.
 */
export function asyncResultText(raw: string): string {
  const notice = /^\s*<system-notice>([\s\S]*)<\/system-notice>\s*$/.exec(raw)?.[1] ?? raw;
  return notice
    .replace(/^\s*(?:Background job \S+ has completed|\d+ background jobs have completed)\. Resume your work using the results? below\.\s*/, "")
    .replace(/<task-result\b[^>]*>([\s\S]*?)<\/task-result>/g, (whole, inner: string) => {
      const body = /<(output|preview)(?:\s[^>]*)?>\n?([\s\S]*?)\n?<\/\1>/.exec(inner)?.[2]?.trim();
      if (body === undefined) return whole;
      if (!body.startsWith('"')) return body;
      try {
        const parsed: unknown = JSON.parse(body);
        return typeof parsed === "string" ? parsed : body;
      } catch {
        return body;
      }
    })
    .replace(/^\S+ is now idle — message it via `write agent:\/\/[^`]+` to follow up;[^\n]*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Finds the tool call `toolCallId` and its assistant message, searching back from position `before`. */
function findToolCall(
  messages: readonly OmpMessage[],
  before: number,
  toolCallId: string,
): { call: ToolCallBlock; message: OmpMessage } | undefined {
  for (let i = Math.min(before, messages.length) - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant") continue;
    const call = toolCalls(message).find((c) => c.id === toolCallId);
    if (call) return { call, message };
  }
  return undefined;
}

type SubagentStatus = SubagentProgress["status"];

/**
 * Per-agent status of OMP's `<task-result id="…" status="…">` envelopes (task/result-summary.ts): `completed`,
 * `cancelled`, `merge failed` or `failed (exit N)`.
 */
function taskResultStatuses(raw: string): Map<string, SubagentStatus> {
  const statuses = new Map<string, SubagentStatus>();
  for (const match of raw.matchAll(/<task-result\b([^>]*)>/g)) {
    const attrs = match[1] ?? "";
    const id = /\bid="([^"]*)"/.exec(attrs)?.[1];
    const status = /\bstatus="([^"]*)"/.exec(attrs)?.[1];
    if (!id || !status) continue;
    statuses.set(unescapeXml(id), status === "completed" ? "completed" : status === "cancelled" ? "aborted" : "failed");
  }
  return statuses;
}

/**
 * Background jobs OMP delivered after position `from` (`async-result` messages, session/async-job-delivery.ts:
 * `details.jobs[]`, or a single `details.jobId`), first delivery per job id. A task job's status comes from its
 * `<task-result>` envelope; without one it is `completed`, as OMP's pill reads ("Background job completed").
 */
function deliveredJobs(messages: readonly OmpMessage[], from: number): Map<string, { status: SubagentStatus; durationMs?: number }> {
  const jobs = new Map<string, { status: SubagentStatus; durationMs?: number }>();
  for (let i = from + 1; i < messages.length; i++) {
    const message = messages[i];
    if ((message?.role !== "custom" && message?.role !== "hookMessage") || message.customType !== "async-result") continue;
    const details = record(message.details);
    const statuses = taskResultStatuses(contentText(message.content));
    const rows = Array.isArray(details.jobs) && details.jobs.length > 0 ? details.jobs.filter(isRecord) : [details];
    for (const job of rows) {
      const jobId = nonEmpty(job.jobId);
      if (!jobId || jobs.has(jobId)) continue;
      jobs.set(jobId, compact({ status: statuses.get(jobId) ?? "completed", durationMs: nonNeg(job.durationMs) }));
    }
  }
  return jobs;
}

/**
 * A parked job's persisted result is its dispatch-time snapshot (`async.state: "running"`, members `pending`); OMP
 * reports the finish only in a later `async-result` delivery, which the live view saw through progress events.
 * Settles the snapshot from that delivery: a task's members by agent id (the job id of each spawn; a lone member
 * also by the primary `async.jobId`), with the job's duration, and the job once every member settled; any other
 * job by `async.jobId`. Without a delivery the details are returned as they are.
 */
function withDeliveredJobs(details: unknown, messages: readonly OmpMessage[], index: number): unknown {
  const raw = record(details);
  const asyncRaw = record(raw.async);
  if (asyncRaw.state !== "running") return details;
  const delivered = deliveredJobs(messages, index);
  if (delivered.size === 0) return details;
  const jobId = str(asyncRaw.jobId);
  const settle = (statuses: SubagentStatus[]) => ({ ...asyncRaw, state: statuses.every((s) => s === "completed") ? "completed" : "failed" });
  const rows = list(raw.progress).filter(isRecord);
  if (rows.length === 0) {
    const job = jobId === undefined ? undefined : delivered.get(jobId);
    return job ? { ...raw, async: settle([job.status]) } : details;
  }
  const terminal = (status: unknown) => status === "completed" || status === "failed" || status === "aborted";
  let changed = false;
  const progress = rows.map((row) => {
    if (terminal(row.status)) return row;
    const job = delivered.get(str(row.id) ?? "") ?? (rows.length === 1 && jobId !== undefined ? delivered.get(jobId) : undefined);
    if (!job) return row;
    changed = true;
    return { ...row, status: job.status, ...(job.durationMs === undefined ? {} : { durationMs: job.durationMs }) };
  });
  if (!changed) return details;
  const done = progress.every((row) => terminal(row.status));
  return { ...raw, progress, async: done ? settle(progress.map((row) => subagentStatus(row.status))) : asyncRaw };
}

/**
 * The merged `tool:<id>` entry (plus result images) for the tool result at `index`, stamped with the result's
 * time: the row settles when the result lands. An orphan result (call not found) still gets its entry.
 */
function toolResultEntries(messages: readonly OmpMessage[], index: number, message: OmpMessage, toolCallId: string): TranscriptEntry[] {
  const call = findToolCall(messages, index, toolCallId)?.call ?? { id: toolCallId, name: str(message.toolName) ?? "tool", arguments: undefined };
  const outcome: ToolOutcome = { content: message.content, details: withDeliveredJobs(message.details, messages, index), isError: message.isError === true };
  const images = imageBlocks(message.content).map(
    (mimeType, k): TranscriptEntry => ({ id: `${toolEntryId(toolCallId)}:img${k}`, kind: "image", mimeType, source: "tool", toolCallId, partial: false }),
  );
  return stamped([toolEntry(call, { stage: "final", outcome }), ...images], message);
}

/**
 * Entries to (re)append when the final message at `index` lands: its own entries, or for a tool result
 * the merged `tool:<id>` entry replacing the partial one emitted with the call.
 */
export function projectMessageAt(messages: readonly OmpMessage[], index: number, message = messages[index]): TranscriptEntry[] {
  if (!message) return [];
  if (message.role !== "toolResult") return projectOwnEntries(message, index);
  const toolCallId = str(message.toolCallId);
  if (!toolCallId) return [];
  return toolResultEntries(messages, index, message, toolCallId);
}

/** Partial entries (thinking, Markdown, pending tool calls) for the assistant message streaming at `index`. */
export function projectStreaming(message: OmpMessage, index: number): TranscriptEntry[] {
  if (message.role !== "assistant") return [];
  return projectOwnEntries(message, index, true);
}

/**
 * The `tool:<id>` entry while its tool runs: `tool_execution_start` (`running`) or `tool_execution_update`
 * (`partial`, typed from `partialResult.details`; a parked background job reporting `completed`/`failed`
 * settles it). Stamped like the call's own entry (its assistant message's time).
 */
export function projectToolProgress(
  messages: readonly OmpMessage[],
  update: { toolCallId: string; toolName?: unknown; args?: unknown; partialResult?: unknown },
): TranscriptEntry {
  const found = findToolCall(messages, messages.length, update.toolCallId);
  const call = found?.call ?? { id: update.toolCallId, name: str(update.toolName) ?? "tool", arguments: update.args };
  if (found && update.args !== undefined) call.arguments = update.args; // `tool_execution_start` carries the authoritative args
  const result = isRecord(update.partialResult) ? update.partialResult : undefined;
  const stage: ToolStage = result
    ? { stage: "partial", outcome: { content: result.content, details: result.details, isError: result.isError === true } }
    : { stage: "running" };
  const entry = toolEntry(call, stage);
  return found ? stamped([entry], found.message)[0]! : entry;
}

/** An entry that is not part of `session.messages` (a live notice), shown before message position `at`. */
export interface AnchoredEntry {
  at: number;
  entry: TranscriptEntry;
}

/**
 * Full transcript for a snapshot. `streaming` is `session.state.streamMessage` (not yet in `messages`);
 * it is projected as partial entries at position `messages.length`. `live` entries (ascending `at`) go before
 * the message at their position; those at or past the end go last, before the streaming message.
 */
export function projectTranscript(
  messages: readonly OmpMessage[],
  streaming?: OmpMessage | null,
  live: readonly AnchoredEntry[] = [],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const slots = new Map<string, number>();
  const put = (entry: TranscriptEntry) => {
    const slot = slots.get(entry.id);
    if (slot === undefined) {
      slots.set(entry.id, entries.length);
      entries.push(entry);
    } else if (entry.kind === "tool" && entries[slot]?.kind === "tool") {
      // A tool result replaces its call's pending entry in place; a repeated call id (provider bug) keeps the first.
      if (entries[slot]!.partial) entries[slot] = entry;
    }
  };
  let next = 0;
  messages.forEach((message, index) => {
    for (; next < live.length && live[next]!.at <= index; next++) put(live[next]!.entry);
    for (const entry of projectMessageAt(messages, index, message)) put(entry);
  });
  for (; next < live.length; next++) put(live[next]!.entry);
  if (streaming && !messages.includes(streaming)) for (const entry of projectStreaming(streaming, messages.length)) put(entry);
  return entries;
}

/**
 * Snapshot transcript: the newest `max` entries of {@link projectTranscript}. The whole history is still
 * projected so tool results merge into calls across the cut and ids stay the full-history ones that
 * `transcript-append` events use.
 */
export function projectSnapshotTranscript(
  messages: readonly OmpMessage[],
  streaming?: OmpMessage | null,
  max = SNAPSHOT_TRANSCRIPT_MAX,
  live: readonly AnchoredEntry[] = [],
): { transcript: TranscriptEntry[]; truncatedBefore: number } {
  const entries = projectTranscript(messages, streaming, live);
  const truncatedBefore = Math.max(0, entries.length - max);
  return { transcript: entries.slice(truncatedBefore), truncatedBefore };
}

/** Same persisted/mirrored message identity; neighbouring messages can share a timestamp. */
function messageIdentity(message: OmpMessage): string {
  const content = Array.isArray(message.content)
    ? message.content.map((block) => (isRecord(block) ? (block.type === "toolCall" ? `toolCall:${String(block.id)}` : String(block.type)) : ""))
    : typeof message.content;
  return JSON.stringify([message.role, message.timestamp, message.stopReason, message.errorMessage, message.customType, message.toolCallId, content]);
}

/** Shared display-only replay assembly; discarded assistant attempts must never create tool work. */
export function projectDisplayReplay(
  messages: readonly OmpMessage[],
  start: number,
  archive: readonly OmpMessage[],
  branch: readonly BranchMessage[],
): { archived: TranscriptEntry[]; replayed: AnchoredEntry[] } {
  let archived: TranscriptEntry[] = [];
  if (start === 0 && archive.length) {
    const kept = new Array<OmpMessage>(archive.length);
    const displayOnly: AnchoredEntry[] = [];
    archive.forEach((message, index) => {
      if (message.role === "assistant" && message.retryRecovery !== undefined) {
        for (const entry of projectOwnEntries(message, index)) if (entry.kind !== "tool") displayOnly.push({ at: index, entry });
      } else kept[index] = message;
    });
    archived = projectTranscript(kept, null, displayOnly).map((entry) => ({ ...entry, id: `a:${entry.id}` }));
  }
  const position = new Map<string, number>();
  messages.forEach((message, index) => position.set(messageIdentity(message), index));
  const identities = branch.map(({ message }) => messageIdentity(message));
  const firstMirrored = identities.findIndex((identity) => position.has(identity));
  const floor = start === 0 ? -1 : firstMirrored === -1 ? branch.length : firstMirrored;
  const replay: { at: number; message: OmpMessage }[] = [];
  let next = messages.length;
  for (let i = branch.length - 1; i > floor; i--) {
    const at = position.get(identities[i]!);
    if (at !== undefined) next = at;
    else if (branch[i]!.displayOnly) replay.push({ at: next, message: branch[i]!.message });
  }
  const replayed = replay.reverse().flatMap(({ at, message }, k) =>
    projectOwnEntries(message, 0).filter((entry) => entry.kind !== "tool").map((entry) => ({ at, entry: { ...entry, id: `r${k}:${entry.id}` } })),
  );
  return { archived, replayed };
}

/** A bounded saved view, without a fake host or any live/mutation state. */
export function projectSessionDisplay(
  display: SessionDisplay,
  starts: readonly { toolCallId: string; toolName?: unknown }[] = [],
): { transcript: TranscriptEntry[]; truncatedBefore: number } {
  const messages = display.branch.filter(({ displayOnly }) => !displayOnly).map(({ message }) => message);
  const { archived, replayed } = projectDisplayReplay(messages, 0, display.archived, display.branch);
  const entries = [...archived, ...projectTranscript(messages, null, replayed)];
  const byTool = new Map(starts.map((start) => [start.toolCallId, start]));
  const refined = entries.map((entry) => {
    if (entry.kind !== "tool" || !entry.partial) return entry;
    const start = byTool.get(entry.call.toolCallId);
    return start ? projectToolProgress(messages, start) : entry;
  });
  const truncatedBefore = Math.max(0, refined.length - SNAPSHOT_TRANSCRIPT_MAX);
  return { transcript: refined.slice(truncatedBefore), truncatedBefore };
}

/**
 * What a streamed partial entry becomes when its final message no longer contains it: the same entry settled
 * and emptied (the wire has no delete).
 */
export function settledEmpty(entry: TranscriptEntry): TranscriptEntry {
  switch (entry.kind) {
    case "assistant":
      return { id: entry.id, kind: "assistant", markdown: "", partial: false, ...(entry.timestamp ? { timestamp: entry.timestamp } : {}) };
    case "thinking":
      return { ...entry, text: "", partial: false };
    default:
      return { ...entry, partial: false };
  }
}
