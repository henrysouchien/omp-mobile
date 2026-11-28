import { z } from "zod";
import { IsoTimestamp } from "./identity";

/**
 * Transcript entries: OMP's transcript semantics, not its terminal
 * paint. Every field is display-ready text or typed data; no ANSI. Collapse/expand state is client-local.
 *
 * Ids: `m<index>` for a message's main entry (user prompt, assistant markdown, …), `m<index>:after:<toolCallId>`
 * for assistant prose that follows that tool call in the same message (OMP's tool timeline), `m<index>:think<k>`
 * for the k-th thinking block of assistant message `index`, `m<index>:img<k>` for its images, `tool:<toolCallId>`
 * for a tool call merged with its result (and `tool:<toolCallId>:img<k>` for result images). A split message
 * carries `stopReason`/`errorText` on its last piece only. A `transcript-append` whose id is already known
 * replaces that entry.
 */

const NonNegativeInt = z.number().int().nonnegative();

// ── Tool calls ───────────────────────────────────────────────────────────────

/**
 * Card phase: `pending` = call seen, not yet started; `running` = executing, no output yet; `partial` =
 * executing with streamed output; `success` / `warning` / `error` = settled.
 */
export const ToolPhase = z.enum(["pending", "running", "partial", "success", "warning", "error"]);
export type ToolPhase = z.infer<typeof ToolPhase>;

/** A tool parked as a background job (`details.async`). */
export const ToolAsync = z.strictObject({
  state: z.enum(["running", "completed", "failed"]),
  jobId: z.string(),
  type: z.string(),
});
export type ToolAsync = z.infer<typeof ToolAsync>;

const ToolCallBase = z.strictObject({
  toolCallId: z.string().min(1),
  /** OMP's tool name as called (e.g. `apply_patch`, `mcp__github__search`). */
  toolName: z.string().min(1),
  /** Call arguments; long string values are truncated by the producer. */
  args: z.unknown(),
  phase: ToolPhase,
  isError: z.boolean().optional(),
  /** Model-facing result text, truncated by the producer. Omitted when a typed field carries the same text. */
  contentText: z.string().optional(),
  async: ToolAsync.optional(),
});

const toolView = <V extends string, S extends z.core.$ZodLooseShape>(view: V, shape: S) =>
  ToolCallBase.extend({ view: z.literal(view), ...shape });

export const BashToolView = toolView("bash", {
  toolName: z.literal("bash"),
  command: z.string(),
  cwd: z.string().optional(),
  exitCode: z.number().int().optional(),
  timedOut: z.boolean().optional(),
  wallTimeMs: z.number().nonnegative().optional(),
  /** Newest output (≤ 4 KB); `outputTruncated` when older output was cut. */
  outputTail: z.string(),
  outputTruncated: z.boolean(),
});

export const ReadTarget = z.strictObject({
  path: z.string(),
  /** `:selector` suffix as called (`1-50`, `raw`, `conflicts`, …). */
  selector: z.string().optional(),
  isDirectory: z.boolean().optional(),
  conflictCount: NonNegativeInt.optional(),
  contentType: z.string().optional(),
  /** Leading lines of what was read (display text, no line-number gutter). */
  previewText: z.string().optional(),
  /** Line number of `previewText`'s first line. */
  startLine: z.number().int().positive().optional(),
  totalLines: NonNegativeInt.optional(),
});
export type ReadTarget = z.infer<typeof ReadTarget>;

export const ReadToolView = toolView("read", {
  toolName: z.literal("read"),
  targets: z.array(ReadTarget),
});

export const WriteToolView = toolView("write", {
  toolName: z.literal("write"),
  path: z.string(),
  lineCount: NonNegativeInt.optional(),
  previewText: z.string().optional(),
  madeExecutable: z.boolean().optional(),
  /** `xd://` device the write was dispatched to. */
  xdev: z.string().optional(),
});

export const EditedFile = z.strictObject({
  path: z.string(),
  /** Original path when the edit moved the file. */
  sourcePath: z.string().optional(),
  /** Standard unified diff (`@@ -a,b +c,d @@` hunks, no file headers); empty for a pure move/delete. */
  diff: z.string(),
  op: z.string().optional(),
  additions: NonNegativeInt.optional(),
  deletions: NonNegativeInt.optional(),
  error: z.string().optional(),
});
export type EditedFile = z.infer<typeof EditedFile>;

export const EditToolView = toolView("edit", {
  toolName: z.enum(["edit", "apply_patch"]),
  files: z.array(EditedFile),
});

export const GrepToolView = toolView("grep", {
  toolName: z.literal("grep"),
  pattern: z.string(),
  matchCount: NonNegativeInt.optional(),
  fileCount: NonNegativeInt.optional(),
  /** OMP's preformatted match listing (file headers, `│` gutter, `*` on match lines). */
  displayText: z.string().optional(),
  missingPaths: z.array(z.string()).optional(),
});

export const GlobToolView = toolView("glob", {
  toolName: z.literal("glob"),
  pattern: z.string().optional(),
  paths: z.array(z.string()),
  truncated: z.boolean().optional(),
});

export const FindToolView = toolView("find", {
  toolName: z.literal("find"),
  query: z.string(),
  hits: z.array(z.string()),
});

export const SubagentStatus = z.enum(["pending", "running", "completed", "failed", "aborted"]);
export type SubagentStatus = z.infer<typeof SubagentStatus>;

/** One subagent's live state (OMP `AgentProgress`). */
export const SubagentProgress = z.strictObject({
  /** Child agent id (joins `agent://<id>` and the roster). */
  id: z.string().min(1),
  index: NonNegativeInt,
  /** Agent type (`task`, `sonic`, …). */
  agent: z.string(),
  /** Spawn label, when the call named it. */
  name: z.string().optional(),
  agentSource: z.enum(["bundled", "user", "project"]).optional(),
  status: SubagentStatus,
  task: z.string(),
  sessionFile: z.string().optional(),
  parentToolCallId: z.string().optional(),
  currentTool: z.string().optional(),
  currentToolArgs: z.string().optional(),
  lastIntent: z.string().optional(),
  /** Oldest-first (chronological), ≤ 8 lines; the producer reverses OMP's newest-first window. */
  recentOutput: z.array(z.string()).max(8).optional(),
  toolCount: NonNegativeInt,
  requests: NonNegativeInt,
  tokens: z.number().nonnegative(),
  contextTokens: z.number().nonnegative().optional(),
  contextWindow: z.number().nonnegative().optional(),
  cost: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  resolvedModel: z.string().optional(),
  retryState: z
    .strictObject({
      attempt: NonNegativeInt,
      maxAttempts: NonNegativeInt,
      delayMs: z.number().nonnegative(),
      errorMessage: z.string(),
    })
    .optional(),
  retryFailure: z.strictObject({ attempt: NonNegativeInt, errorMessage: z.string() }).optional(),
});
export type SubagentProgress = z.infer<typeof SubagentProgress>;

/** One settled subagent (OMP `SingleResult`). */
export const SubagentResult = z.strictObject({
  id: z.string().min(1),
  index: NonNegativeInt,
  agent: z.string(),
  name: z.string().optional(),
  status: z.enum(["completed", "failed", "aborted"]),
  exitCode: z.number().int(),
  /** Final output, truncated by the producer (`outputTruncated`). */
  output: z.string(),
  outputTruncated: z.boolean(),
  error: z.string().optional(),
  durationMs: z.number().nonnegative(),
  tokens: z.number().nonnegative().optional(),
  resolvedModel: z.string().optional(),
  outputPath: z.string().optional(),
});
export type SubagentResult = z.infer<typeof SubagentResult>;

export const TaskToolView = toolView("task", {
  toolName: z.literal("task"),
  /** Agent type of a single spawn (batch spawns carry theirs per progress row). */
  agent: z.string().optional(),
  name: z.string().optional(),
  /** Assignment of a single spawn, or the shared context of a batch. */
  task: z.string().optional(),
  progress: z.array(SubagentProgress),
  results: z.array(SubagentResult).optional(),
});

export const WebSource = z.strictObject({
  title: z.string(),
  url: z.string(),
  snippet: z.string().optional(),
});

export const WebSearchToolView = toolView("web_search", {
  toolName: z.literal("web_search"),
  query: z.string().optional(),
  provider: z.string().optional(),
  answer: z.string().optional(),
  sources: z.array(WebSource),
  error: z.string().optional(),
});

export const EvalLanguage = z.enum(["python", "js"]);

export const EvalCell = z.strictObject({
  index: NonNegativeInt,
  language: EvalLanguage.optional(),
  code: z.string(),
  output: z.string(),
  /** OMP cell status: `pending` | `running` | `complete` | `error` (unknown values pass through). */
  status: z.string(),
  exitCode: z.number().int().optional(),
});

export const EvalToolView = toolView("eval", {
  toolName: z.literal("eval"),
  language: EvalLanguage.optional(),
  cells: z.array(EvalCell),
});

export const TodoToolView = toolView("todo", {
  toolName: z.literal("todo"),
  op: z.string().optional(),
  phases: z.array(
    z.strictObject({
      name: z.string(),
      tasks: z.array(
        z.strictObject({
          content: z.string(),
          /** `pending` | `in_progress` | `completed` | `abandoned` | `blocked` (unknown values pass through). */
          status: z.string(),
          blocker: z.string().optional(),
        }),
      ),
    }),
  ),
});

export const AskQuestion = z.strictObject({
  id: z.string().optional(),
  question: z.string(),
  options: z.array(z.string()),
  multi: z.boolean().optional(),
  selected: z.array(z.string()).optional(),
  customInput: z.string().optional(),
  note: z.string().optional(),
  timedOut: z.boolean().optional(),
});

export const AskToolView = toolView("ask", {
  toolName: z.literal("ask"),
  questions: z.array(AskQuestion),
  chatRedirect: z.boolean().optional(),
});

/** An MCP server tool (`mcp__<server>__<tool>`): OMP's `server/tool` card over args and the result. */
export const McpToolView = toolView("mcp", {
  server: z.string().min(1),
  tool: z.string().min(1),
  details: z.unknown().optional(),
});

/** A background-job row of a `wait` result (OMP `JobSnapshot`, tui/src/tools/wait.ts). */
export const WaitJob = z.strictObject({
  id: z.string(),
  /** `bash` | `task` | `eval` (unknown values pass through). */
  type: z.string(),
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  label: z.string(),
  durationMs: z.number().nonnegative(),
  exitCode: z.number().int().optional(),
  /** Result preview (a task's `<task-result>` envelope reduced to its body), truncated by the producer. */
  resultText: z.string().optional(),
  /** Error preview, truncated by the producer. */
  errorText: z.string().optional(),
});
export type WaitJob = z.infer<typeof WaitJob>;

/** A running subagent with no job row (OMP `AgentActivitySnapshot`); `live: false` has no turn in flight. */
export const WaitAgent = z.strictObject({
  id: z.string(),
  parentId: z.string().optional(),
  activity: z.string().optional(),
  ageMs: z.number().nonnegative(),
  live: z.boolean(),
});
export type WaitAgent = z.infer<typeof WaitAgent>;

/**
 * OMP's `wait` poll card (tui/src/tools/wait.ts `waitToolRenderer`): the job snapshot (`details.jobs`), running
 * agents without a job, the peer message the wait consumed, or an interrupted wait.
 */
export const WaitToolView = toolView("wait", {
  toolName: z.literal("wait"),
  jobs: z.array(WaitJob),
  agents: z.array(WaitAgent),
  /** The peer message that ended the wait. */
  waited: z.strictObject({ from: z.string(), body: z.string(), reply: z.boolean().optional() }).optional(),
  /** Cut short by steering, a peer message or a completion notice. */
  interrupted: z.boolean().optional(),
});

/** Extension and built-in tools without a typed view: generic card over `args`/`contentText`/`details`. */
export const GenericToolView = toolView("generic", {
  details: z.unknown().optional(),
});

/**
 * One tool call merged with its result. `view` selects the typed rendering; `toolName` stays OMP's own name
 * (`edit` and `apply_patch` share `view: "edit"`; anything without a typed view is `generic`).
 */
export const ToolCallView = z.discriminatedUnion("view", [
  BashToolView,
  ReadToolView,
  WriteToolView,
  EditToolView,
  GrepToolView,
  GlobToolView,
  FindToolView,
  TaskToolView,
  WebSearchToolView,
  EvalToolView,
  TodoToolView,
  AskToolView,
  McpToolView,
  WaitToolView,
  GenericToolView,
]);
export type ToolCallView = z.infer<typeof ToolCallView>;
export type ToolView = ToolCallView["view"];

const ASK_CANCEL = /\b(?:cancell?ed|aborted)\b/i;

/**
 * OMP's user cancel of an `ask` (Esc in its dialog, or the phone's Cancel): the call fails with a ToolAbortError,
 * "Ask tool was cancelled by the user" / "Ask input was cancelled" (tools/ask.ts). A cancel, not a failure.
 */
export function isAskCancelled(call: ToolCallView): boolean {
  return call.view === "ask" && (call.phase === "error" || call.isError === true) && ASK_CANCEL.test(call.contentText ?? "");
}

export type WaitToolCall = Extract<ToolCallView, { view: "wait" }>;

/** What OMP's `wait` poll card shows: its status line (`title` + `meta`), then the job and agent rows. */
export interface WaitStatus {
  readonly title: string;
  readonly meta: readonly string[];
  /** Job rows in OMP's order: running, failed, cancelled, completed; longest first within a status. */
  readonly jobs: readonly WaitJob[];
  readonly agents: readonly WaitAgent[];
}

const WAIT_JOB_ORDER: Readonly<Record<WaitJob["status"], number>> = { running: 0, failed: 1, cancelled: 2, completed: 3 };

function jobCount(count: number, what = "job"): string {
  return `${count} ${what}${count === 1 ? "" : "s"}`;
}

/**
 * OMP's `waitToolRenderer` / `jobsRenderResult` (tui/src/tools/wait.ts) status line: an interrupted wait, the peer
 * message it consumed (`IRC ← from`), a bare `Wait` when nothing was watched, else `waiting on N jobs` /
 * `waiting on R of N jobs` / `N jobs settled` with done/failed/cancelled counts. A settled wait with no agents
 * drops the jobs still running (OMP's displaceable poll frame); when that leaves none, they stay, as still running.
 */
export function waitStatus(call: WaitToolCall): WaitStatus {
  if (call.interrupted && !call.isError) return { title: "Wait", meta: ["interrupted by message"], jobs: [], agents: [] };
  if (call.waited) return { title: `IRC ← ${call.waited.from}`, meta: call.waited.reply ? ["reply"] : [], jobs: [], agents: [] };
  const agents = call.agents;
  if (call.jobs.length === 0 && agents.length === 0) return { title: "Wait", meta: [], jobs: [], agents: [] };
  const settled = call.phase !== "pending" && call.phase !== "running" && call.phase !== "partial";
  const shown = settled && agents.length === 0 ? call.jobs.filter((job) => job.status !== "running") : call.jobs;
  const jobs = [...(shown.length > 0 ? shown : call.jobs)].sort(
    (a, b) => WAIT_JOB_ORDER[a.status] - WAIT_JOB_ORDER[b.status] || b.durationMs - a.durationMs,
  );
  if (shown.length === 0 && jobs.length > 0) return { title: `${jobCount(jobs.length)} still running`, meta: [], jobs, agents };
  const counts = { running: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const job of jobs) counts[job.status] += 1;
  const meta = [
    counts.completed > 0 ? `${counts.completed} done` : "",
    counts.failed > 0 ? `${counts.failed} failed` : "",
    counts.cancelled > 0 ? `${counts.cancelled} cancelled` : "",
    agents.length > 0 && jobs.length > 0 ? jobCount(agents.length, "agent") : "",
  ].filter((part) => part !== "");
  const title =
    jobs.length === 0
      ? `${jobCount(agents.length, "running agent")} — no jobs`
      : counts.running === 0
        ? `${jobCount(jobs.length)} settled`
        : counts.running === jobs.length
          ? `waiting on ${jobCount(jobs.length)}`
          : `waiting on ${counts.running} of ${jobCount(jobs.length)}`;
  return { title, meta, jobs, agents };
}

// ── Entries ──────────────────────────────────────────────────────────────────

const EntryBase = z.strictObject({
  id: z.string().min(1),
  /** Still streaming / running: a later `transcript-append` with the same id replaces it. */
  partial: z.boolean(),
  /** When OMP recorded the message (host clock). Omitted for untimed messages. */
  timestamp: IsoTimestamp.optional(),
});

const entry = <K extends string, S extends z.core.$ZodLooseShape>(kind: K, shape: S) =>
  EntryBase.extend({ kind: z.literal(kind), ...shape });

/** A prompt. `synthetic` marks harness-injected turns (developer messages, synthetic user turns). */
export const UserEntry = entry("user", {
  text: z.string(),
  synthetic: z.boolean().optional(),
  liveSteered: z.boolean().optional(),
});

/** Assistant prose as raw Markdown (text blocks joined by a blank line). */
export const AssistantEntry = entry("assistant", {
  markdown: z.string(),
  stopReason: z.enum(["stop", "length", "toolUse", "error", "aborted"]).optional(),
  errorText: z.string().optional(),
});

/**
 * A reasoning block as Markdown. `text` is display-ready: with `proseOnly`, the producer already elided fenced
 * code to `...` (OMP's default thinking display). `hidden` mirrors OMP's hide-thinking setting.
 */
export const ThinkingEntry = entry("thinking", {
  text: z.string(),
  proseOnly: z.boolean(),
  hidden: z.boolean(),
});

/** An image block (bytes are not on the wire). */
export const ImageEntry = entry("image", {
  mimeType: z.string(),
  source: z.enum(["assistant", "tool"]),
  toolCallId: z.string().optional(),
});

/** A user `!` shell command run outside the model's tool loop. */
export const BashExecutionEntry = entry("bashExecution", {
  command: z.string(),
  output: z.string(),
  exitCode: z.number().int().optional(),
  cancelled: z.boolean(),
  excludeFromContext: z.boolean().optional(),
});

/** A user `$` python cell run outside the model's tool loop. */
export const PythonExecutionEntry = entry("pythonExecution", {
  code: z.string(),
  output: z.string(),
  exitCode: z.number().int().optional(),
  cancelled: z.boolean(),
  excludeFromContext: z.boolean().optional(),
});

/** Divider: the LLM context was compacted (history above stays visible). */
export const CompactionEntry = entry("compaction", {
  method: z.string().optional(),
  summary: z.string(),
  shortSummary: z.string().optional(),
  tokensBefore: z.number().nonnegative(),
  tokensAfter: z.number().nonnegative().optional(),
  warning: z.string().optional(),
  imageCount: NonNegativeInt.optional(),
});

/** Divider: the session branched; `summary` describes the abandoned branch. */
export const BranchSummaryEntry = entry("branchSummary", {
  summary: z.string(),
  fromId: z.string(),
});

/** Divider: the session was handed off; `document` is the `<handoff-context>` body. */
export const HandoffEntry = entry("handoff", {
  document: z.string(),
});

/**
 * A displayed extension/custom message (`display: true`) with no designed card; hidden ones never reach the wire.
 * `accent` is OMP's headerless accent frame (`live-delegation`); otherwise a framed card labeled `customType`.
 */
export const CustomEntry = entry("custom", {
  customType: z.string(),
  text: z.string(),
  details: z.unknown().optional(),
  presentation: z.enum(["framed", "accent"]).optional(),
});

/** Advisor notes injected into the session (OMP `AdvisorMessageDetails`); never the model-facing `<advisory>` XML. */
export const AdvisorEntry = entry("advisor", {
  notes: z.array(
    z.strictObject({
      note: z.string(),
      severity: z.enum(["nit", "concern", "blocker"]).optional(),
      /** Named advisor; omitted for the implicit `default` one. */
      advisor: z.string().optional(),
    }),
  ),
  blockerCount: NonNegativeInt,
});

/**
 * One of OMP's transcript status lines: `Tangent dispatched [task] <jobId> — work`, `✓ Supervised process
 * completed <name> (exit 0) (4s)` (one entry per daemon). The model-facing `<system-notice>` is never carried.
 */
export const StatusEntry = entry("status", {
  label: z.string(),
  tone: z.enum(["success", "failure", "neutral"]),
  /** Bracketed kind after the label, e.g. `[task]`. */
  tag: z.string().optional(),
  /** Job id or process name the line is about. */
  jobId: z.string().optional(),
  /** Work preview. */
  detail: z.string().optional(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().nonnegative().optional(),
});

/**
 * An OMP error/warning/status line (`notice` session events, a failed auto-retry, a recovered retry). Ephemeral:
 * live only, never part of a rebuilt transcript.
 */
export const NoticeEntry = entry("notice", {
  level: z.enum(["info", "warning", "error"]),
  text: z.string(),
  source: z.string().optional(),
});

/** OMP's todo reminder: the agent stopped with incomplete todos (`todo_reminder`). */
export const TodoReminderEntry = entry("todoReminder", {
  todos: z.array(z.strictObject({ content: z.string(), status: z.string() })),
  attempt: NonNegativeInt,
  maxAttempts: NonNegativeInt,
});

/** IRC traffic between agents (`irc:incoming|autoreply|relay|workpool`); `body` is the peer's message only. */
export const IrcEntry = entry("irc", {
  direction: z.enum(["incoming", "autoreply", "relay", "workpool"]),
  from: z.string().optional(),
  to: z.string().optional(),
  pool: z.string().optional(),
  /** Workpool delivery mode. */
  mode: z.string().optional(),
  body: z.string(),
  /** Answers an earlier message. */
  reply: z.boolean().optional(),
});

/** LSP diagnostics that arrived after an edit returned (`lsp-late-diagnostic`). */
export const DiagnosticsEntry = entry("diagnostics", {
  title: z.string(),
  files: z.array(
    z.strictObject({
      path: z.string(),
      summary: z.string().optional(),
      errored: z.boolean().optional(),
      messages: z.array(z.string()).optional(),
    }),
  ),
});

/** Files the harness attached for `@path` mentions in a prompt (`fileMention`). */
export const FileMentionEntry = entry("fileMention", {
  files: z.array(
    z.strictObject({
      path: z.string(),
      lineCount: NonNegativeInt.optional(),
      /** `binary` / `tooLarge`: OMP did not inline the file. */
      skippedReason: z.string().optional(),
      byteSize: NonNegativeInt.optional(),
      image: z.boolean().optional(),
    }),
  ),
});

/** A prompt another collab participant wrote (`collab-prompt`), drawn as a user bubble under `«from» ›`. */
export const CollabPromptEntry = entry("collabPrompt", {
  from: z.string(),
  text: z.string(),
});

/**
 * A skill invocation (`skill-prompt`): a user bubble with the `/skill:name` chip. `attribution: "user"` means the
 * user typed it, so it starts a turn like a prompt; `agent` ones were loaded mid-run.
 */
export const SkillPromptEntry = entry("skillPrompt", {
  name: z.string(),
  /** SKILL.md path. */
  path: z.string().optional(),
  /** Text after the `/skill:name` token. */
  args: z.string().optional(),
  /** The draft as submitted, when OMP recorded it. */
  prompt: z.string().optional(),
  /** Lines of the loaded skill prompt. */
  lineCount: NonNegativeInt.optional(),
  /** The loaded skill prompt (model-facing; shown only when expanded). */
  text: z.string(),
  attribution: z.enum(["user", "agent"]),
});

export const ToolEntry = entry("tool", {
  call: ToolCallView,
});

export const TranscriptEntry = z.discriminatedUnion("kind", [
  UserEntry,
  AssistantEntry,
  ThinkingEntry,
  ImageEntry,
  BashExecutionEntry,
  PythonExecutionEntry,
  CompactionEntry,
  BranchSummaryEntry,
  HandoffEntry,
  CustomEntry,
  AdvisorEntry,
  StatusEntry,
  NoticeEntry,
  TodoReminderEntry,
  IrcEntry,
  DiagnosticsEntry,
  FileMentionEntry,
  CollabPromptEntry,
  SkillPromptEntry,
  ToolEntry,
]);
export type TranscriptEntry = z.infer<typeof TranscriptEntry>;
export type TranscriptEntryKind = TranscriptEntry["kind"];
