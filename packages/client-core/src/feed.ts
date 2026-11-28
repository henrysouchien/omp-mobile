import { isAskCancelled, waitStatus, type EditedFile, type SubagentProgress, type SubagentResult, type ToolCallView, type TranscriptEntry } from "@omp-mobile/contracts";

/**
 * Feed presenter: OMP transcript semantics → the rows a T3-style thread feed renders
 * (T3 `deriveThreadFeedPresentation` / `appendToolGroupRows`, apps/mobile/src/lib/threadActivity.ts).
 *
 * - A turn is everything after one user prompt up to the next.
 * - Consecutive non-error tool calls (and the thinking between them) collapse into one `work-toggle`;
 *   expanding it inserts the member rows. Errors, questions and subagent spawns break the run.
 * - The live slot (shimmering trailing toggle, or the "Thinking" row) always has id
 *   `LIVE_ACTIVITY_ROW_ID`, so a streaming tick updates one mounted row in place.
 * - Expansion state lives in the caller's sets, never on the row, so list recycling cannot lose it.
 * - Rows are memoized on entry identity: an unchanged entry yields the same row object across calls.
 */

type EntryOf<K extends TranscriptEntry["kind"]> = Extract<TranscriptEntry, { kind: K }>;
export type ToolEntry = EntryOf<"tool">;
export type ThinkingEntry = EntryOf<"thinking">;
export type MessageEntry = EntryOf<"user"> | EntryOf<"assistant">;
/** Prompts another participant or a skill wrote: drawn as user bubbles (with an author line or a skill chip). */
export type PromptEntry = EntryOf<"collabPrompt"> | EntryOf<"skillPrompt">;
/** OMP's error/warning/status lines: ephemeral, drawn at the end of their turn, never part of its flow. */
export type NoticeEntry = EntryOf<"notice">;
/** Entries the feed passes through as their own row (dividers, user commands, images, designed and custom cards). */
export type EventEntry = Exclude<TranscriptEntry, MessageEntry | ToolEntry | ThinkingEntry | PromptEntry | NoticeEntry>;
export type TaskCall = Extract<ToolCallView, { view: "task" }>;

/** Shared by the trailing tool group's live row and the "Thinking" row (T3 `LIVE_ACTIVITY_ROW_ID`). */
export const LIVE_ACTIVITY_ROW_ID = "live-activity-row";

/** Semantic icon of a work row; the view layer maps it to a glyph. */
export type WorkIconKind =
  | "command"
  | "read"
  | "directory"
  | "write"
  | "edit"
  | "search"
  | "files"
  | "web"
  | "code"
  | "todo"
  | "question"
  | "agent"
  | "tool"
  | "thought";

/** `cancelled`: the user cancelled OMP's question (Esc or the phone's Cancel); not a failure. */
export type WorkStatus = "running" | "success" | "warning" | "failure" | "cancelled";

/** One tool call as a work-log line. */
export interface WorkItem {
  readonly id: string;
  readonly entry: ToolEntry;
  readonly call: ToolCallView;
  readonly icon: WorkIconKind;
  /** Collapsed one-line label: command preview, `Read path +N more`, … */
  readonly label: string;
  /** Label while expanded (a command's body moves into the detail, so its label becomes "Command"). */
  readonly expandedLabel: string;
  /**
   * Emphasised text after the label (T3 answer preview `  a · b`): an answered question's answers. The row keeps it
   * visible and truncates the label first.
   */
  readonly preview?: string;
  readonly status: WorkStatus;
  /** Executing in the live turn: the row shimmers. */
  readonly live: boolean;
  readonly expanded: boolean;
  readonly canExpand: boolean;
  /** Long-press copy payload. */
  readonly copyText: string;
  /** Paths this call wrote (edit/apply_patch/write). */
  readonly changedFiles: readonly string[];
}

export type AgentTone = "working" | "completed" | "failed" | "stopped";

export interface AgentSpawnMember {
  readonly id: string;
  readonly title: string;
  /** Agent type (`task`, `scout`, …). */
  readonly agent: string;
  readonly status: string;
  readonly tone: AgentTone;
  /** Tools · tokens · duration · model. */
  readonly meta?: string;
  /** Most recent output lines, oldest first (≤ 6). */
  readonly recentOutput: readonly string[];
}

/** T3 `AgentSpawnSummary`: what the spawn card shows. */
export interface AgentSpawnSummary {
  /** The member's name for one agent, "N subagents" for a batch. */
  readonly title: string;
  /** Newest member activity while working, else the batch outcome. */
  readonly status: string;
  readonly tone: AgentTone;
  readonly members: readonly AgentSpawnMember[];
}

export interface ChangedFile {
  readonly path: string;
  readonly sourcePath?: string;
  readonly additions: number;
  readonly deletions: number;
  /** Unified hunks from each edit of this path in the turn, oldest first. Empty for writes. */
  readonly diffs: readonly string[];
}

interface RowBase {
  readonly id: string;
  /** Id of the turn's user prompt, or `turn:start` for entries before the first prompt. */
  readonly turnId: string;
}

export type FeedRow =
  | (RowBase & { readonly type: "message"; readonly entry: MessageEntry; readonly streaming: boolean })
  | (RowBase & { readonly type: "event"; readonly entry: EventEntry })
  | (RowBase & { readonly type: "prompt"; readonly entry: PromptEntry })
  | (RowBase & { readonly type: "notice"; readonly entry: NoticeEntry })
  | (RowBase & {
      readonly type: "reasoning";
      readonly entries: readonly ThinkingEntry[];
      /** `Thought` or `Thought (×N)`. */
      readonly label: string;
      readonly expanded: boolean;
    })
  | (RowBase & { readonly type: "thinking" })
  | (RowBase & {
      readonly type: "work-toggle";
      /** Expansion key (stable for the run; the row id changes when the live slot hands over). */
      readonly groupId: string;
      readonly summary: string;
      readonly icon: WorkIconKind;
      /** Tool calls + thoughts the toggle hides. */
      readonly hiddenCount: number;
      readonly expanded: boolean;
      readonly live: boolean;
      readonly shimmer: boolean;
    })
  | (RowBase & {
      readonly type: "work-log";
      readonly items: readonly WorkItem[];
      /** Members revealed by an expanded toggle (inset under it) vs a standalone row. */
      readonly grouped: boolean;
    })
  | (RowBase & {
      readonly type: "agent-spawn";
      readonly entry: ToolEntry;
      readonly call: TaskCall;
      readonly summary: AgentSpawnSummary;
      readonly expanded: boolean;
    })
  | (RowBase & {
      readonly type: "changed-files";
      readonly files: readonly ChangedFile[];
      readonly additions: number;
      readonly deletions: number;
    })
  | (RowBase & {
      readonly type: "turn-fold";
      /** `Worked for 1m 12s` / `You stopped after 8s`. */
      readonly label: string;
      readonly expanded: boolean;
      readonly hiddenCount: number;
    });

export type FeedRowType = FeedRow["type"];

export type MessageRow = Extract<FeedRow, { type: "message" }>;

export interface DeriveFeedOptions {
  /** Expanded work toggles (`work-toggle.groupId`), work items (`WorkItem.id`) and spawn cards (row id). */
  readonly expandedGroupIds: ReadonlySet<string>;
  /** Expanded reasoning rows (row id). */
  readonly expandedReasoningIds: ReadonlySet<string>;
  /** Opts into turn folds for settled turns; a fold is open when its `turnId` is in the set. */
  readonly expandedTurnIds?: ReadonlySet<string>;
  /** Observed run state. Omitted: the latest turn is live while any of its entries is partial. */
  readonly running?: boolean;
  /**
   * Settled turns shown unfolded with no fold row yet: the phone watched them finish, and folding them in view
   * would pull the reader's rows away. The screen releases a hold once the work it hides is out of view.
   */
  readonly heldTurnIds?: ReadonlySet<string>;
}

// ── Public entry point ──────────────────────────────────────────────────────

export function deriveFeed(transcript: readonly TranscriptEntry[], opts: DeriveFeedOptions): FeedRow[] {
  const turns = splitTurns(transcript);
  const lastTurn = turns.at(-1);
  const running = opts.running ?? (lastTurn?.entries.some((entry) => entry.partial) ?? false);
  const rows: FeedRow[] = [];
  for (const turn of turns) {
    appendTurn(rows, turn, running && turn === lastTurn, opts);
  }
  if (running && lastTurn && needsThinkingRow(rows, lastTurn)) {
    rows.push(thinkingRow(lastTurn.id));
  }
  return rows;
}

/**
 * Where each settled turn's time + copy line goes (T3 `showAssistantMeta`): keyed by the id of the row it sits under,
 * valued by the turn's last assistant message, whose text it copies and whose time it shows. The line closes the
 * turn's flow, so when work follows that message (a question the user cancelled, a tool call cut short) it sits
 * under the turn's last row instead of between the message and that work. The changed-files card and
 * OMP's notices draw after the flow, so they stay below it. The latest turn has no line while it runs, and neither
 * does a turn whose last message still streams.
 */
export function settledTurnEnds(rows: readonly FeedRow[], running: boolean): Map<string, MessageRow> {
  const answers = new Map<string, MessageRow>();
  const lastRows = new Map<string, string>();
  for (const row of rows) {
    if (row.type === "message" && row.entry.kind === "assistant") answers.set(row.turnId, row);
    if (row.type !== "changed-files" && row.type !== "notice" && row.type !== "thinking") lastRows.set(row.turnId, row.id);
  }
  const latestTurnId = rows.at(-1)?.turnId;
  const ends = new Map<string, MessageRow>();
  for (const [turnId, answer] of answers) {
    if ((turnId === latestTurnId && running) || answer.streaming) continue;
    ends.set(lastRows.get(turnId) ?? answer.id, answer);
  }
  return ends;
}

/**
 * Held turns (`DeriveFeedOptions.heldTurnIds`) whose fold may close now. `rows` is the feed as drawn (held turns
 * unfolded), `foldedIds` the row ids once every fold applies, so a held turn's rows missing from it are the work its
 * fold hides; `visibleIds` the rows on screen. A hold ends once none of that work is on screen, and only where closing
 * moves nothing the reader sees: below the last row in view, or anywhere while `pinnedToEnd` (the list re-pins its
 * newest rows). Closing above a reader who scrolled away pulls rows out from above them, and the list cannot hold
 * their place: scrolling up through a watched turn jumped to the top of the conversation.
 */
export function releasableHeldTurns(
  rows: readonly FeedRow[],
  foldedIds: ReadonlySet<string>,
  heldTurnIds: ReadonlySet<string>,
  visibleIds: ReadonlySet<string>,
  pinnedToEnd: boolean,
): string[] {
  let lastVisible = -1;
  rows.forEach((row, index) => {
    if (visibleIds.has(row.id)) lastVisible = index;
  });
  // Nothing in view is known yet (the list is laying out): no place to judge from.
  if (lastVisible < 0) return [];
  const released: string[] = [];
  for (const turnId of heldTurnIds) {
    let inView = false;
    let above = false;
    rows.forEach((row, index) => {
      if (row.turnId !== turnId || foldedIds.has(row.id)) return;
      if (visibleIds.has(row.id)) inView = true;
      else if (index < lastVisible) above = true;
    });
    if (!inView && (pinnedToEnd || !above)) released.push(turnId);
  }
  return released;
}

// ── Turns ───────────────────────────────────────────────────────────────────

interface Turn {
  readonly id: string;
  readonly user?: EntryOf<"user">;
  /**
   * What started a run with no typed prompt: a skill the user invoked, or anything OMP injects after a final
   * answer that the model then answers (background-job notice, advisor notes, a peer's IRC or collab prompt).
   */
  readonly trigger?: EntryOf<TriggerKind>;
  readonly entries: TranscriptEntry[];
}

/** Injected messages that start a run of their own when they arrive after a run's final answer. */
type TriggerKind =
  | "custom"
  | "advisor"
  | "status"
  | "irc"
  | "diagnostics"
  | "fileMention"
  | "todoReminder"
  | "collabPrompt"
  | "skillPrompt";
const TRIGGER_KINDS: Readonly<Record<TriggerKind, true>> = {
  custom: true,
  advisor: true,
  status: true,
  irc: true,
  diagnostics: true,
  fileMention: true,
  todoReminder: true,
  collabPrompt: true,
  skillPrompt: true,
};

function isTrigger(entry: TranscriptEntry): entry is EntryOf<TriggerKind> {
  return Object.hasOwn(TRIGGER_KINDS, entry.kind);
}

/**
 * One turn per model run (T3 groups a feed by provider turn, threadActivity.ts:1650-1685). A prompt starts a turn,
 * and so does a skill the user invoked (OMP draws it as the user's bubble); so does anything that follows a run's
 * final answer without a prompt, such as the background-job notice OMP delivers when a task finishes and the
 * model's reply to it. Otherwise that reply would join the earlier turn and its fold would hide the earlier final
 * answer. Prose OMP split off after a tool call belongs to its message and never starts a turn.
 */
function splitTurns(transcript: readonly TranscriptEntry[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn = { id: "turn:start", entries: [] };
  let runEnded = false;
  const start = (next: Turn) => {
    if (current.user || current.trigger || current.entries.length > 0) turns.push(current);
    current = next;
  };
  for (const entry of transcript) {
    // A harness-injected (synthetic) prompt is not the user's: it draws in the flow, like any injected message.
    if (entry.kind === "user" && !entry.synthetic) {
      start({ id: entry.id, user: entry, entries: [] });
      runEnded = false;
      continue;
    }
    if (entry.kind === "skillPrompt" && entry.attribution === "user") {
      start({ id: entry.id, trigger: entry, entries: [] });
      runEnded = false;
      continue;
    }
    if (!isVisible(entry)) {
      current.entries.push(entry);
      continue;
    }
    // Prose OMP split off after a tool call (`mN:after:<toolCallId>`) is the rest of the same message.
    if (runEnded && !(entry.kind === "assistant" && entry.id.includes(":after:"))) {
      const trigger = isTrigger(entry);
      start(trigger ? { id: entry.id, trigger: entry, entries: [] } : { id: entry.id, entries: [] });
      runEnded = false;
      if (trigger) continue;
    }
    current.entries.push(entry);
    // A settled answer other than a tool-use step ends the model's run.
    runEnded = entry.kind === "assistant" && !entry.partial && entry.stopReason !== undefined && entry.stopReason !== "toolUse";
  }
  if (current.user || current.trigger || current.entries.length > 0) turns.push(current);
  return turns;
}

/**
 * Entries outside a turn's flow never break a run: empty assistant rows and hidden thoughts draw nothing (T3
 * returns null for them), and notices draw after the turn's rows instead of in them.
 */
function isVisible(entry: TranscriptEntry): boolean {
  if (entry.kind === "thinking") return !entry.hidden && entry.text.trim().length > 0;
  if (entry.kind === "assistant") return entry.markdown.trim().length > 0 || entry.errorText !== undefined;
  return entry.kind !== "notice";
}

function appendTurn(rows: FeedRow[], turn: Turn, live: boolean, opts: DeriveFeedOptions): void {
  if (turn.user) rows.push(messageRow(turn.user, turn.id));
  if (turn.trigger) rows.push(passThroughRow(turn.trigger, turn.id));
  const visible = turn.entries.filter(isVisible);
  // Folds apply to settled turns only, so the live tail is always the last visible entry.
  const fold =
    live || !opts.expandedTurnIds || opts.heldTurnIds?.has(turn.id)
      ? null
      : turnFold(turn, visible, opts.expandedTurnIds);
  const tail = visible.at(-1);

  let run: TranscriptEntry[] = [];
  const flush = () => {
    if (run.length === 0) return;
    appendRun(rows, run, turn.id, live && run.at(-1) === tail, live, opts);
    run = [];
  };

  for (let index = 0; index < visible.length; index += 1) {
    const entry = visible[index]!;
    if (fold && entry === fold.anchor) {
      flush();
      rows.push(fold.row);
    }
    if (fold && !fold.expanded && fold.hidden.has(entry)) continue;
    if (
      entry.kind === "thinking" ||
      (entry.kind === "tool" && isGroupable(entry)) ||
      (entry.kind === "assistant" && isInterstitial(entry, run, visible[index + 1]))
    ) {
      run.push(entry);
      continue;
    }
    flush();
    if (entry.kind === "tool") {
      rows.push(
        entry.call.view === "task"
          ? spawnRow(entry, entry.call, turn.id, opts)
          : workLogRow(`work-log:${entry.id}`, [workItem(entry, live, opts)], turn.id, false),
      );
    } else if (entry.kind === "assistant" || entry.kind === "user") {
      rows.push(messageRow(entry, turn.id));
    } else if (entry.kind !== "notice") {
      rows.push(passThroughRow(entry, turn.id));
    }
  }
  flush();

  if (!live) {
    const changed = changedFilesRow(turn);
    if (changed) rows.push(changed);
  }
  // OMP commits a notice as its own line under whatever the turn drew; it is never the model's work, so no fold
  // hides it and it stays last while the turn keeps streaming.
  for (const entry of turn.entries) {
    if (entry.kind === "notice") {
      rows.push(memoEntryRow(entry, turn.id, () => ({ type: "notice", id: entry.id, turnId: turn.id, entry })));
    }
  }
}

/**
 * Prose between two calls of the same run (a tool before it, a groupable tool or thought after it) joins the run
 * instead of splitting the turn's work into several toggles; it shows inside the expanded group. A failed
 * message, or prose with no tool before it (the opening answer) or no work after it (the final answer), stays.
 */
function isInterstitial(entry: EntryOf<"assistant">, run: readonly TranscriptEntry[], next: TranscriptEntry | undefined): boolean {
  if (entry.errorText !== undefined || entry.stopReason === "error" || entry.stopReason === "aborted") return false;
  if (!run.some((member) => member.kind === "tool")) return false;
  return next !== undefined && (next.kind === "thinking" || (next.kind === "tool" && isGroupable(next)));
}

/** Tools that fold into a work toggle. Failures, questions and spawns stay visible on their own. */
function isGroupable(entry: ToolEntry): boolean {
  const view = entry.call.view;
  return view !== "task" && view !== "ask" && toolStatus(entry) !== "failure";
}

function needsThinkingRow(rows: readonly FeedRow[], lastTurn: Turn): boolean {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.turnId !== lastTurn.id) break;
    if (row.id === LIVE_ACTIVITY_ROW_ID) return false;
    // A working spawn card is the live activity; a Thinking row under it would lie.
    if (row.type === "agent-spawn" && row.summary.tone === "working") return false;
    // A pending question: OMP waits on the user, it is not thinking.
    if (row.type === "work-log" && row.items.some((item) => item.call.view === "ask" && item.status === "running")) return false;
  }
  // Streaming prose is itself the live activity.
  const tail = lastTurn.entries.filter(isVisible).at(-1);
  return !(tail?.kind === "assistant" && tail.partial);
}

// ── Runs of thinking + tools ────────────────────────────────────────────────

function appendRun(
  rows: FeedRow[],
  run: readonly TranscriptEntry[],
  turnId: string,
  activeTail: boolean,
  turnLive: boolean,
  opts: DeriveFeedOptions,
): void {
  const first = run[0]!;
  const tools = run.filter((entry): entry is ToolEntry => entry.kind === "tool");
  const thoughts = run.filter((entry): entry is ThinkingEntry => entry.kind === "thinking");
  const groupId = tools[0] ? `work-group:${tools[0].call.toolCallId}` : `thought-group:${first.id}`;
  const expanded = opts.expandedGroupIds.has(groupId);
  const state = [turnId, activeTail, turnLive, expanded, ...run.map((entry) => runMemberState(entry, opts))].join("|");
  const cached = runCache.get(first);
  if (cached && cached.state === state && sameEntries(cached.source, run)) {
    rows.push(...cached.rows);
    return;
  }

  const out: FeedRow[] = [];
  if (tools.length === 0) {
    appendThoughts(out, thoughts, turnId, activeTail, opts);
  } else if (tools.length === run.length) {
    appendToolGroup(out, tools, groupId, expanded, turnId, activeTail, turnLive, opts, true);
  } else {
    appendMixedRun(out, run, tools, groupId, expanded, turnId, activeTail, turnLive, opts);
  }
  runCache.set(first, { source: run, state, rows: out });
  rows.push(...out);
}

function runMemberState(entry: TranscriptEntry, opts: DeriveFeedOptions): string {
  if (entry.kind === "tool") return opts.expandedGroupIds.has(entry.id) ? "x" : "-";
  return opts.expandedReasoningIds.has(entry.id) ? "x" : "-";
}

/**
 * Settled thoughts become one collapsed "Thought" row; a partial one at the live tail is the Thinking slot instead.
 * A thought with anything after it is done even while OMP still streams its message, so it stays visible as a
 * "Thought" row while the answer streams (T3 threadActivity.ts:1661-1664), rather than vanishing until the fold.
 */
function appendThoughts(
  out: FeedRow[],
  thoughts: readonly ThinkingEntry[],
  turnId: string,
  activeTail: boolean,
  opts: DeriveFeedOptions,
): void {
  const settled = activeTail ? thoughts.filter((entry) => !entry.partial) : thoughts;
  if (settled.length > 0) out.push(reasoningRow(settled, turnId, opts));
}

/**
 * One run of groupable tools: the `work-toggle` over its members (the live slot while it runs). With `lone`, a
 * settled single tool is drawn as its own work row instead: a toggle over one call only reveals a member
 * repeating its label, and the result would take a second tap. Multi-tool groups always fold.
 */
function appendToolGroup(
  out: FeedRow[],
  tools: readonly ToolEntry[],
  groupId: string,
  expanded: boolean,
  turnId: string,
  activeTail: boolean,
  turnLive: boolean,
  opts: DeriveFeedOptions,
  lone = false,
): void {
  const items = tools.map((entry) => workItem(entry, turnLive, opts));
  let latestActive: WorkItem | undefined;
  for (let index = items.length - 1; turnLive && index >= 0 && !latestActive; index -= 1) {
    if (items[index]!.status === "running") latestActive = items[index];
  }
  const live = activeTail || latestActive !== undefined;
  const latest = latestActive ?? items.at(-1)!;
  // The trailing run keeps shining after its latest call succeeds; only the trailing run can hold the slot.
  const shimmer = activeTail && (latestActive !== undefined || latest.status !== "failure");
  const single = items.length === 1 ? items[0]! : null;
  if (lone && single && !live) {
    out.push(workLogRow(`work-log:${single.id}`, items, turnId, false));
    return;
  }
  const summary = live
    ? liveSummary(latest)
    : single && single.call.view !== "edit"
      ? single.label
      : summarizeWork(items.map((item) => item.call));
  out.push({
    type: "work-toggle",
    id: shimmer ? LIVE_ACTIVITY_ROW_ID : `${live ? "work-live" : "work-toggle"}:${groupId}`,
    turnId,
    groupId,
    summary,
    icon: live ? latest.icon : single ? single.icon : groupIcon(items),
    hiddenCount: items.length,
    expanded,
    live,
    shimmer,
  });
  if (expanded) out.push(workLogRow(`work-details:${groupId}`, items, turnId, true));
}

/**
 * T3 `appendMixedActivityRun`: thoughts (and interstitial prose, see `isInterstitial`) interleaved with tools fold
 * into the same toggle.
 */
function appendMixedRun(
  out: FeedRow[],
  run: readonly TranscriptEntry[],
  tools: readonly ToolEntry[],
  groupId: string,
  expanded: boolean,
  turnId: string,
  activeTail: boolean,
  turnLive: boolean,
  opts: DeriveFeedOptions,
): void {
  const last = run.at(-1)!;
  const live = activeTail;
  // While live, the summary reflects the trailing tool segment only; earlier calls are history.
  let trailingStart = run.length;
  while (trailingStart > 0 && run[trailingStart - 1]!.kind === "tool") trailingStart -= 1;
  const trailingTools = run.slice(trailingStart) as ToolEntry[];
  const summaryTools = live && trailingTools.length > 0 ? trailingTools : tools;
  const toolRows: FeedRow[] = [];
  appendToolGroup(toolRows, summaryTools, groupId, false, turnId, live && last.kind === "tool", turnLive, opts);
  const toolSummary = toolRows[0] as Extract<FeedRow, { type: "work-toggle" }>;
  const thinking = live && (last.kind === "thinking" || !toolSummary.shimmer);
  out.push({
    type: "work-toggle",
    id: live ? LIVE_ACTIVITY_ROW_ID : `work-toggle:${groupId}`,
    turnId,
    groupId,
    summary: thinking ? "Thinking" : toolSummary.summary,
    icon: thinking ? "thought" : toolSummary.icon,
    hiddenCount: run.length,
    expanded,
    live,
    shimmer: live,
  });
  if (!expanded) return;
  // History: consecutive thoughts as reasoning rows, consecutive tools as one inset work log each, prose as is.
  let index = 0;
  while (index < run.length) {
    const start = index;
    const kind = run[index]!.kind;
    while (index < run.length && run[index]!.kind === kind) index += 1;
    const segment = run.slice(start, index);
    if (kind === "thinking") {
      out.push(reasoningRow(segment as ThinkingEntry[], turnId, opts));
    } else if (kind === "assistant") {
      for (const entry of segment) out.push(messageRow(entry as EntryOf<"assistant">, turnId));
    } else {
      const items = (segment as ToolEntry[]).map((entry) => workItem(entry, turnLive, opts));
      out.push(workLogRow(`work-details:${segment[0]!.id}`, items, turnId, true));
    }
  }
}

// ── Row builders (memoized on entry identity) ───────────────────────────────

const runCache = new WeakMap<TranscriptEntry, { source: readonly TranscriptEntry[]; state: string; rows: FeedRow[] }>();
const entryRowCache = new WeakMap<TranscriptEntry, { key: string; row: FeedRow }>();
const itemCache = new WeakMap<ToolEntry, { key: string; item: WorkItem }>();
/** Rows derived from several entries, remembered per anchor entry (so a dropped transcript frees them). */
const slotCache = new WeakMap<TranscriptEntry, Map<string, FeedRow>>();
let cachedThinkingRow: FeedRow | undefined;

function slot(anchor: TranscriptEntry, id: string): FeedRow | undefined {
  return slotCache.get(anchor)?.get(id);
}

function remember(anchor: TranscriptEntry, row: FeedRow): FeedRow {
  let rows = slotCache.get(anchor);
  if (!rows) {
    rows = new Map();
    slotCache.set(anchor, rows);
  }
  rows.set(row.id, row);
  return row;
}

function sameEntries(a: readonly TranscriptEntry[], b: readonly TranscriptEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

function memoEntryRow<R extends FeedRow>(entry: TranscriptEntry, key: string, build: () => R): R {
  const hit = entryRowCache.get(entry);
  if (hit && hit.key === key) return hit.row as R;
  const row = build();
  entryRowCache.set(entry, { key, row });
  return row;
}

function messageRow(entry: MessageEntry, turnId: string): FeedRow {
  return memoEntryRow(entry, turnId, () => ({
    type: "message",
    id: entry.id,
    turnId,
    entry,
    streaming: entry.partial,
  }));
}

/** A prompt someone other than the typist wrote becomes a bubble; everything else passes through as an event. */
function passThroughRow(entry: EventEntry | PromptEntry, turnId: string): FeedRow {
  return memoEntryRow(entry, turnId, () =>
    entry.kind === "collabPrompt" || entry.kind === "skillPrompt"
      ? { type: "prompt", id: entry.id, turnId, entry }
      : { type: "event", id: entry.id, turnId, entry },
  );
}

function thinkingRow(turnId: string): FeedRow {
  if (cachedThinkingRow?.turnId !== turnId) {
    cachedThinkingRow = { type: "thinking", id: LIVE_ACTIVITY_ROW_ID, turnId };
  }
  return cachedThinkingRow;
}

function reasoningRow(entries: readonly ThinkingEntry[], turnId: string, opts: DeriveFeedOptions): FeedRow {
  const first = entries[0]!;
  const expanded = opts.expandedReasoningIds.has(first.id);
  const key = `reasoning:${turnId}:${expanded}`;
  const hit = entryRowCache.get(first);
  if (hit && hit.key === key && hit.row.type === "reasoning" && sameEntries(hit.row.entries, entries)) return hit.row;
  const row: FeedRow = {
    type: "reasoning",
    id: first.id,
    turnId,
    entries,
    label: entries.length > 1 ? `Thought (×${entries.length})` : "Thought",
    expanded,
  };
  entryRowCache.set(first, { key, row });
  return row;
}

function workLogRow(id: string, items: readonly WorkItem[], turnId: string, grouped: boolean): FeedRow {
  const anchor = items[0]!.entry;
  const previous = slot(anchor, id);
  if (
    previous?.type === "work-log" &&
    previous.turnId === turnId &&
    previous.grouped === grouped &&
    previous.items.length === items.length &&
    previous.items.every((item, index) => item === items[index])
  ) {
    return previous;
  }
  return remember(anchor, { type: "work-log", id, turnId, items, grouped });
}

function spawnRow(entry: ToolEntry, call: TaskCall, turnId: string, opts: DeriveFeedOptions): FeedRow {
  // Keyed by the call, not the progress snapshot, so arriving members never remount the card.
  const id = `agent-spawn:${call.toolCallId}`;
  const expanded = opts.expandedGroupIds.has(id);
  return memoEntryRow(entry, `${turnId}:${expanded}`, () => ({
    type: "agent-spawn",
    id,
    turnId,
    entry,
    call,
    summary: agentSpawnSummary(call, entry.partial),
    expanded,
  }));
}

// ── Work items ──────────────────────────────────────────────────────────────

function toolStatus(entry: ToolEntry): WorkStatus {
  const call = entry.call;
  if (isAskCancelled(call)) return "cancelled";
  if (call.phase === "error" || call.isError) return "failure";
  if (call.view === "bash" && call.exitCode !== undefined && call.exitCode !== 0 && !call.timedOut) return "failure";
  if (call.view === "edit" && call.files.some((file) => file.error !== undefined)) return "failure";
  if (call.async?.state === "failed") return "failure";
  if (call.async?.state === "completed") return "success";
  if (entry.partial || call.phase === "pending" || call.phase === "running" || call.phase === "partial") return "running";
  if (call.phase === "warning" || (call.view === "bash" && call.timedOut)) return "warning";
  return "success";
}

function workItem(entry: ToolEntry, turnLive: boolean, opts: DeriveFeedOptions): WorkItem {
  const status = toolStatus(entry);
  const live = turnLive && status === "running";
  const expanded = opts.expandedGroupIds.has(entry.id);
  const key = `${status}:${live}:${expanded}`;
  const hit = itemCache.get(entry);
  if (hit && hit.key === key) return hit.item;
  const call = entry.call;
  const label = toolLabel(call, live ? "present" : "past");
  const preview = status === "success" || status === "warning" ? toolPreview(call) : undefined;
  const item: WorkItem = {
    id: entry.id,
    entry,
    call,
    icon: toolIcon(call),
    label,
    expandedLabel: call.view === "bash" ? "Command" : label,
    ...(preview ? { preview } : {}),
    status,
    live,
    expanded,
    canExpand: toolCanExpand(call),
    copyText: toolCopyText(call, label),
    changedFiles: toolChangedFiles(call),
  };
  itemCache.set(entry, { key, item });
  return item;
}

function toolIcon(call: ToolCallView): WorkIconKind {
  switch (call.view) {
    case "bash":
      return "command";
    case "read":
      return call.targets.length > 0 && call.targets.every((target) => target.isDirectory) ? "directory" : "read";
    case "write":
      return "write";
    case "edit":
      return "edit";
    case "grep":
      return "search";
    case "glob":
    case "find":
      return "files";
    case "web_search":
      return "web";
    case "eval":
      return "code";
    case "todo":
      return "todo";
    case "ask":
      return "question";
    case "task":
      return "agent";
    case "mcp":
    case "wait":
    case "generic":
      return "tool";
  }
}

type Tense = "present" | "past";

const VERBS = {
  read: ["Reading", "Read"],
  list: ["Listing", "Listed"],
  write: ["Writing", "Wrote"],
  edit: ["Editing", "Edited"],
  move: ["Moving", "Moved"],
  search: ["Searching for", "Searched for"],
  web: ["Searching the web for", "Searched the web for"],
  todo: ["Updating todos", "Updated todos"],
  ask: ["Asking", "Asked"],
  use: ["Running", "Used"],
  spawn: ["Running", "Ran"],
} as const satisfies Record<string, readonly [string, string]>;

function verb(kind: keyof typeof VERBS, tense: Tense): string {
  return VERBS[kind][tense === "present" ? 0 : 1];
}

function toolLabel(call: ToolCallView, tense: Tense): string {
  switch (call.view) {
    case "bash":
      return compactCommand(call.command) || "Command";
    case "read": {
      const [first] = call.targets;
      if (!first) return verb("read", tense);
      const dir = call.targets.every((target) => target.isDirectory);
      const head = `${first.path}${first.selector ? `:${first.selector}` : ""}`;
      return `${verb(dir ? "list" : "read", tense)} ${withMore(head, call.targets.length)}`;
    }
    case "write":
      return `${verb("write", tense)} ${call.xdev ?? call.path}`;
    case "edit": {
      const [first] = call.files;
      if (!first) return verb("edit", tense);
      if (call.files.length === 1 && first.sourcePath && first.sourcePath !== first.path) {
        return `${verb("move", tense)} ${first.sourcePath} → ${first.path}`;
      }
      return `${verb("edit", tense)} ${withMore(first.path, call.files.length)}`;
    }
    case "grep": {
      const counts =
        tense === "past" && call.matchCount !== undefined ? ` · ${plural(call.matchCount, "match", "matches")}` : "";
      return `${verb("search", tense)} ${quote(call.pattern)}${counts}`;
    }
    case "glob": {
      const pattern = call.pattern ?? stringArg(call.args, "pattern");
      if (tense === "present") return `Finding ${pattern ?? "files"}`;
      return `Found ${plural(call.paths.length, "file")}${call.truncated ? "+" : ""}${pattern ? ` for ${pattern}` : ""}`;
    }
    case "find":
      return tense === "present"
        ? `Finding ${quote(call.query)}`
        : `Found ${plural(call.hits.length, "hit")} for ${quote(call.query)}`;
    case "web_search": {
      const query = call.query ?? stringArg(call.args, "query");
      return query ? `${verb("web", tense)} ${quote(query)}` : tense === "present" ? "Searching the web" : "Searched the web";
    }
    case "eval": {
      const language = (call.language ?? call.cells[0]?.language) === "js" ? "JavaScript" : "Python";
      const code = call.cells[0]?.code ?? stringArg(call.args, "code");
      const preview = code ? compactCommand(firstLine(code)) : "";
      return `${tense === "present" ? "Running" : "Ran"} ${language}${preview ? ` · ${preview}` : ""}`;
    }
    case "todo": {
      if (tense === "present") return verb("todo", tense);
      const tasks = call.phases.flatMap((phase) => phase.tasks);
      const done = tasks.filter((task) => task.status === "completed").length;
      return tasks.length > 0 ? `${verb("todo", tense)} · ${done}/${tasks.length} done` : verb("todo", tense);
    }
    case "ask": {
      const lead = isAskCancelled(call) ? "Question cancelled" : verb("ask", tense);
      const [question] = call.questions;
      return question ? `${lead}: ${withMore(compactCommand(question.question), call.questions.length)}` : lead;
    }
    case "task":
      return `${verb("spawn", tense)} ${call.name ?? call.agent ?? "subagent"}`;
    case "mcp":
      return `${verb("use", tense)} ${call.server}/${call.tool}`;
    case "wait": {
      if (tense === "present") return "Waiting";
      const status = waitStatus(call);
      const detail = status.title === "Wait" ? status.meta.join(" · ") : status.title;
      return detail ? `Waited · ${detail}` : "Waited";
    }
    case "generic":
      return `${verb("use", tense)} ${humanToolName(call.toolName)}`;
  }
}

/** T3 `getQuestionAnswerPreview`: every answered question's answer, `a · b`; a multi-select joins its picks. */
function toolPreview(call: ToolCallView): string | undefined {
  if (call.view !== "ask") return undefined;
  const answers = call.questions
    .map((question) => [...(question.selected ?? []), question.customInput ?? ""].filter((part) => part.trim() !== "").join(", "))
    .filter((answer) => answer !== "");
  return answers.length > 0 ? answers.join(" · ").replace(/\s+/g, " ").trim() : undefined;
}

function toolCanExpand(call: ToolCallView): boolean {
  switch (call.view) {
    case "bash":
      return true;
    case "read":
      return call.targets.length > 0;
    case "write":
      return call.previewText !== undefined || call.contentText !== undefined;
    case "edit":
      return call.files.length > 0;
    case "grep":
      return call.displayText !== undefined || call.contentText !== undefined || (call.missingPaths?.length ?? 0) > 0;
    case "glob":
      return call.paths.length > 0;
    case "find":
      return call.hits.length > 0;
    case "web_search":
      return call.sources.length > 0 || call.answer !== undefined || call.error !== undefined;
    case "eval":
      return call.cells.length > 0;
    case "todo":
      return call.phases.some((phase) => phase.tasks.length > 0);
    case "ask":
      return call.questions.length > 0;
    case "task":
      return call.progress.length > 0 || (call.results?.length ?? 0) > 0;
    case "wait":
      return call.jobs.length > 0 || call.agents.length > 0 || call.waited !== undefined || call.contentText !== undefined;
    case "mcp":
    case "generic":
      return call.contentText !== undefined || call.details !== undefined || call.args !== undefined;
  }
}

function toolCopyText(call: ToolCallView, label: string): string {
  switch (call.view) {
    case "bash":
      return call.outputTail ? `${call.command}\n\n${call.outputTail}` : call.command;
    case "read":
      return call.targets.map((target) => target.path).join("\n");
    case "write":
      return call.path;
    case "edit":
      return call.files.map((file) => file.diff || file.path).join("\n\n");
    case "grep":
      return call.displayText ?? call.contentText ?? call.pattern;
    case "glob":
      return call.paths.join("\n");
    case "find":
      return call.hits.join("\n");
    case "web_search":
      return [call.answer, ...call.sources.map((source) => `${source.title} ${source.url}`)].filter(Boolean).join("\n");
    case "eval":
      return call.cells.map((cell) => (cell.output ? `${cell.code}\n\n${cell.output}` : cell.code)).join("\n\n");
    default:
      return call.contentText ?? label;
  }
}

function toolChangedFiles(call: ToolCallView): string[] {
  if (call.view === "edit") return call.files.filter((file) => file.error === undefined).map((file) => file.path);
  if (call.view === "write" && call.xdev === undefined) return [call.path];
  return [];
}

// ── Summaries ───────────────────────────────────────────────────────────────

/** T3 `liveToolActivitySummary`: present tense while the call runs, "Ran/Failed <program>" after. */
function liveSummary(item: WorkItem): string {
  const call = item.call;
  if (call.view === "bash") {
    const program = commandProgram(call.command) ?? "command";
    if (item.status === "running") return `Running ${program}…`;
    return `${item.status === "failure" ? "Failed" : "Ran"} ${program}`;
  }
  return item.status === "running" ? `${toolLabel(call, "present")}…` : toolLabel(call, "past");
}

type WorkAction = "command" | "read" | "edit" | "search" | "web" | "other";

function workAction(call: ToolCallView): WorkAction {
  switch (call.view) {
    case "bash":
    case "eval":
      return "command";
    case "read":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "grep":
    case "glob":
    case "find":
      return "search";
    case "web_search":
      return "web";
    default:
      return "other";
  }
}

/** Settled multi-tool label: one action reads "Read 3 files"; mixed reads "Ran 4 tools · edited 2 files". */
export function summarizeWork(calls: readonly ToolCallView[]): string {
  const actions = new Set(calls.map(workAction));
  const editedFiles = new Set(calls.flatMap(toolChangedFiles));
  const edits = calls.filter((call) => workAction(call) === "edit" && toolChangedFiles(call).length === 0).length;
  const editCount = editedFiles.size + edits;
  if (actions.size === 1) {
    const count = calls.length;
    switch ([...actions][0]!) {
      case "command":
        return `Ran ${plural(count, "command")}`;
      case "read":
        return `Read ${plural(count, "file")}`;
      case "edit":
        return `Edited ${plural(editCount, "file")}`;
      case "search":
        return `Searched code ${plural(count, "time")}`;
      case "web":
        return `Searched the web ${plural(count, "time")}`;
      case "other":
        return `Ran ${plural(count, "tool")}`;
    }
  }
  const base = `Ran ${plural(calls.length, "tool")}`;
  return editCount > 0 ? `${base} · edited ${plural(editCount, "file")}` : base;
}

function groupIcon(items: readonly WorkItem[]): WorkIconKind {
  const icons = new Set(items.map((item) => item.icon));
  return icons.size === 1 ? items[0]!.icon : "tool";
}

// ── Subagents ───────────────────────────────────────────────────────────────

const RECENT_OUTPUT_LINES = 6;

function memberTone(status: SubagentProgress["status"] | SubagentResult["status"]): AgentTone {
  switch (status) {
    case "pending":
    case "running":
      return "working";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "aborted":
      return "stopped";
  }
}

function memberTitle(name: string | undefined, task: string | undefined, agent: string): string {
  if (name) return name;
  const brief = task ? compactCommand(firstLine(task)) : "";
  return brief ? truncate(brief, 80) : agent;
}

function progressStatus(progress: SubagentProgress): string {
  if (progress.status === "pending") return "queued";
  if (progress.status !== "running") return progress.status === "aborted" ? "stopped" : progress.status;
  if (progress.retryState) {
    return `retrying (${progress.retryState.attempt}/${progress.retryState.maxAttempts})`;
  }
  if (progress.currentTool) return `running ${progress.currentTool}`;
  return "working";
}

function progressMeta(progress: SubagentProgress): string {
  return [
    progress.toolCount > 0 ? plural(progress.toolCount, "tool") : undefined,
    progress.tokens > 0 ? `${compactNumber(progress.tokens)} tok` : undefined,
    progress.durationMs > 0 ? formatDuration(progress.durationMs) : undefined,
    progress.resolvedModel,
  ]
    .filter(Boolean)
    .join(" · ");
}

function lastLines(text: string, count: number): string[] {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-count);
}

function spawnMembers(call: TaskCall): AgentSpawnMember[] {
  const results = new Map((call.results ?? []).map((result) => [result.id, result]));
  const members: AgentSpawnMember[] = [...call.progress]
    .sort((a, b) => a.index - b.index)
    .map((progress) => {
      const result = results.get(progress.id);
      results.delete(progress.id);
      const status = result?.status ?? progress.status;
      const tone = memberTone(status);
      const meta = progressMeta(progress);
      const recentOutput = result
        ? lastLines(result.error ?? result.output, RECENT_OUTPUT_LINES)
        : (progress.recentOutput ?? []).slice(-RECENT_OUTPUT_LINES);
      return {
        id: progress.id,
        title: memberTitle(progress.name, progress.task, progress.agent),
        agent: progress.agent,
        status: result ? (tone === "stopped" ? "stopped" : result.status) : progressStatus(progress),
        tone,
        ...(meta ? { meta } : {}),
        recentOutput,
      };
    });
  for (const result of [...results.values()].sort((a, b) => a.index - b.index)) {
    const tone = memberTone(result.status);
    const meta = [
      result.tokens ? `${compactNumber(result.tokens)} tok` : undefined,
      result.durationMs > 0 ? formatDuration(result.durationMs) : undefined,
      result.resolvedModel,
    ]
      .filter(Boolean)
      .join(" · ");
    members.push({
      id: result.id,
      title: memberTitle(result.name, undefined, result.agent),
      agent: result.agent,
      status: tone === "stopped" ? "stopped" : result.status,
      tone,
      ...(meta ? { meta } : {}),
      recentOutput: lastLines(result.error ?? result.output, RECENT_OUTPUT_LINES),
    });
  }
  return members;
}

/** T3 `agentSpawnSummary` over OMP task progress/results. */
export function agentSpawnSummary(call: TaskCall, partial: boolean): AgentSpawnSummary {
  const members = spawnMembers(call);
  const running =
    partial ||
    call.phase === "pending" ||
    call.phase === "running" ||
    call.phase === "partial" ||
    call.async?.state === "running" ||
    members.some((member) => member.tone === "working");
  const tone: AgentTone = running
    ? "working"
    : call.phase === "error" || call.isError || members.some((member) => member.tone === "failed")
      ? "failed"
      : members.some((member) => member.tone === "stopped")
        ? "stopped"
        : "completed";
  const title =
    members.length === 1
      ? members[0]!.title
      : members.length > 1
        ? `${members.length} subagents`
        : memberTitle(call.name, call.task, call.agent ?? "Subagent");
  if (tone === "working") {
    const working = call.progress.filter((progress) => memberTone(progress.status) === "working");
    const latest = working.find((progress) => progress.lastIntent || progress.currentTool);
    const activity = latest?.lastIntent ?? (latest?.currentTool ? `Running ${latest.currentTool}` : undefined);
    const status =
      activity ?? (members.length > 1 ? `${working.length} of ${members.length} working` : "Working");
    return { title, status, tone, members };
  }
  const failed = members.filter((member) => member.tone === "failed").length;
  const stopped = members.filter((member) => member.tone === "stopped").length;
  const status =
    tone === "failed"
      ? `${members.length > 1 && failed > 0 ? `${failed} ` : ""}failed`
      : tone === "stopped"
        ? `${members.length > 1 && stopped > 0 ? `${stopped} ` : ""}stopped`
        : "completed";
  return { title, status, tone, members };
}

// ── Changed files & turn folds ──────────────────────────────────────────────

/** Counts `+`/`-` body lines of unified hunks (file headers excluded). */
export function diffLineStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function editedFileStats(file: EditedFile): { additions: number; deletions: number } {
  if (file.additions !== undefined && file.deletions !== undefined) {
    return { additions: file.additions, deletions: file.deletions };
  }
  const counted = diffLineStats(file.diff);
  return { additions: file.additions ?? counted.additions, deletions: file.deletions ?? counted.deletions };
}

function changedFilesRow(turn: Turn): FeedRow | null {
  const byPath = new Map<string, { path: string; sourcePath?: string; additions: number; deletions: number; diffs: string[] }>();
  const touch = (path: string) => {
    let file = byPath.get(path);
    if (!file) {
      file = { path, additions: 0, deletions: 0, diffs: [] };
      byPath.set(path, file);
    }
    return file;
  };
  for (const entry of turn.entries) {
    if (entry.kind !== "tool" || toolStatus(entry) === "running") continue;
    const call = entry.call;
    if (call.view === "edit") {
      for (const edited of call.files) {
        if (edited.error !== undefined) continue;
        const file = touch(edited.path);
        const stats = editedFileStats(edited);
        file.additions += stats.additions;
        file.deletions += stats.deletions;
        if (edited.diff) file.diffs.push(edited.diff);
        if (edited.sourcePath && edited.sourcePath !== edited.path) file.sourcePath ??= edited.sourcePath;
      }
    } else if (call.view === "write" && call.xdev === undefined && toolStatus(entry) !== "failure") {
      const file = touch(call.path);
      file.additions += call.lineCount ?? (call.previewText ? call.previewText.split("\n").length : 0);
    }
  }
  if (byPath.size === 0) return null;
  const files: ChangedFile[] = [...byPath.values()];
  const id = `changed-files:${turn.id}`;
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const anchor = turn.user ?? turn.entries[0]!;
  const previous = slot(anchor, id);
  if (
    previous?.type === "changed-files" &&
    previous.additions === additions &&
    previous.deletions === deletions &&
    previous.files.length === files.length &&
    previous.files.every(
      (file, index) =>
        file.path === files[index]!.path &&
        file.additions === files[index]!.additions &&
        file.deletions === files[index]!.deletions &&
        file.diffs.length === files[index]!.diffs.length &&
        file.diffs.every((diff, at) => diff === files[index]!.diffs[at]),
    )
  ) {
    return previous;
  }
  return remember(anchor, { type: "changed-files", id, turnId: turn.id, files, additions, deletions });
}

interface TurnFold {
  readonly anchor: TranscriptEntry;
  readonly hidden: ReadonlySet<TranscriptEntry>;
  readonly expanded: boolean;
  readonly row: FeedRow;
}

/**
 * What a turn fold never hides: context dividers, commands the user ran, prompts, and what OMP injected for the
 * user to read (advisor notes, peer messages, status lines, mentioned files, todo reminders).
 */
const UNFOLDED_KINDS: Partial<Record<TranscriptEntry["kind"], true>> = {
  compaction: true,
  branchSummary: true,
  handoff: true,
  bashExecution: true,
  pythonExecution: true,
  user: true,
  collabPrompt: true,
  skillPrompt: true,
  advisor: true,
  irc: true,
  status: true,
  fileMention: true,
  todoReminder: true,
};

/**
 * T3 `deriveThreadFeedTurnFolds`: a settled turn keeps its first and final answer visible and folds the work
 * between them behind "Worked for …". Thought-only turns do not fold. Questions, context dividers and commands the
 * user ran from OMP's prompt (`!` / `$`) are not the model's work and stay visible.
 */
function turnFold(turn: Turn, visible: readonly TranscriptEntry[], expandedTurnIds: ReadonlySet<string>): TurnFold | null {
  const answers = visible.filter((entry) => entry.kind === "assistant");
  const keep = new Set<TranscriptEntry>([answers[0], answers.at(-1)].filter((entry) => entry !== undefined));
  const hidden = new Set(
    visible.filter(
      (entry) => !keep.has(entry) && !UNFOLDED_KINDS[entry.kind] && !(entry.kind === "tool" && entry.call.view === "ask"),
    ),
  );
  const hidesWork = [...hidden].some((entry) => entry.kind !== "thinking");
  if (!hidesWork) return null;
  const anchor = visible.find((entry) => hidden.has(entry))!;
  const expanded = expandedTurnIds.has(turn.id);
  const label = foldLabel(turn, visible);
  const id = `turn-fold:${turn.id}`;
  const owner = turn.user ?? turn.trigger ?? turn.entries[0]!;
  const previous = slot(owner, id);
  const row =
    previous?.type === "turn-fold" &&
    previous.label === label &&
    previous.expanded === expanded &&
    previous.hiddenCount === hidden.size
      ? previous
      : remember(owner, { type: "turn-fold", id, turnId: turn.id, label, expanded, hiddenCount: hidden.size });
  return { anchor, hidden, expanded, row };
}

function foldLabel(turn: Turn, visible: readonly TranscriptEntry[]): string {
  const start =
    parseTime(turn.user?.timestamp) ?? parseTime(turn.trigger?.timestamp) ?? parseTime(visible[0]?.timestamp);
  const end = parseTime([...visible].reverse().find((entry) => entry.timestamp !== undefined)?.timestamp);
  const duration = start !== undefined && end !== undefined && end >= start ? formatDuration(end - start) : null;
  const tail = visible.at(-1);
  const stopped = tail?.kind === "assistant" && tail.stopReason === "aborted";
  if (stopped) return duration ? `You stopped after ${duration}` : "You stopped this response";
  return duration ? `Worked for ${duration}` : "Worked";
}

// ── Text helpers ────────────────────────────────────────────────────────────

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** T3 `formatDuration` (packages/shared/src/orchestrationTiming.ts:14-31): tenths under 10s, then h/m/s parts. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 10_000) {
    const tenths = Math.round(ms / 100) / 10;
    return tenths >= 10 ? "10s" : `${tenths.toFixed(1)}s`;
  }
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [hours > 0 ? `${hours}h` : "", minutes > 0 ? `${minutes}m` : "", seconds > 0 ? `${seconds}s` : ""]
    .filter(Boolean)
    .join(" ");
}

// ── Dividers ────────────────────────────────────────────────────────────────

/** OMP `COMPACTION_METHOD_LABELS` (tui/src/chat/compaction-summary-message.ts). */
const COMPACTION_METHOD_LABELS: Readonly<Record<string, string>> = {
  remote: "remote-compacted",
  soft: "soft-compacted",
  handoff: "handed-off",
  snapcompact: "snap-compacted",
  shake: "shaken",
};

/**
 * OMP's compaction divider label: the maintenance method that fired, then `before→after` context when recorded
 * (`remote-compacted · 256K→20K`). Unknown or missing methods read `compacted`.
 */
export function compactionLabel(entry: EntryOf<"compaction">): string {
  const name = (entry.method !== undefined && Object.hasOwn(COMPACTION_METHOD_LABELS, entry.method)
    ? COMPACTION_METHOD_LABELS[entry.method]
    : undefined) ?? "compacted";
  if (entry.tokensAfter === undefined || entry.tokensBefore <= 0) return name;
  return `${name} · ${tokenCount(entry.tokensBefore)}→${tokenCount(entry.tokensAfter)}`;
}

/** OMP `formatNumber` (utils/src/format.ts): `999`, `1.5K`, `25K`, `1.5M`, `25M`. */
function tokenCount(value: number): string {
  const oneDecimal = (n: number) => n.toFixed(1).replace(/\.0$/, "");
  if (value < 1_000) return String(Math.round(value));
  if (value < 10_000) return `${oneDecimal(value / 1_000)}K`;
  if (value < 1_000_000) return `${Math.round(value / 1_000)}K`;
  if (value < 10_000_000) return `${oneDecimal(value / 1_000_000)}M`;
  return `${Math.round(value / 1_000_000)}M`;
}

function compactNumber(value: number): string {
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function withMore(head: string, count: number): string {
  return count > 1 ? `${head} +${count - 1} more` : head;
}

function quote(text: string): string {
  return `“${truncate(compactCommand(text), 60)}”`;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

function stringArg(args: unknown, key: string): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** `mcp__github__search_issues` → `github search_issues`; `web_fetch` → `web fetch`. */
function humanToolName(name: string): string {
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (mcp) return `${mcp[1]} ${mcp[2]}`;
  return name.replaceAll("_", " ");
}

const SHELL_WRAPPER = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1\s*$/;

/** Whitespace-collapsed one-line command, `/bin/zsh -lc '…'` wrapper stripped (T3 `workEntryRowLabel`). */
export function compactCommand(command: string): string {
  const trimmed = command.trim();
  const unwrapped = SHELL_WRAPPER.exec(trimmed)?.[2] ?? trimmed;
  return unwrapped.replace(/\s+/g, " ").trim();
}

/** The program a command runs, skipping `KEY=value` prefixes and `cd … &&` hops. */
export function commandProgram(command: string): string | null {
  const segments = compactCommand(command).split(/\s*(?:&&|\|\||;)\s*/);
  const segment = segments.find((part) => !/^cd(?:\s|$)/.test(part)) ?? segments[0] ?? "";
  const words = segment.split(" ").filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  const program = words.find((word) => word !== "sudo" && word !== "env" && word !== "time" && word !== "exec");
  if (!program) return null;
  return program.replace(/^['"]|['"]$/g, "").split("/").at(-1) || null;
}
