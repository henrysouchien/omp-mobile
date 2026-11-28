import { waitStatus, type ToolCallView, type WaitJob } from "@omp-mobile/contracts";
import { memo, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../../ThemeProvider";
import type { ThemeColors } from "../../theme";
import { Markdown } from "../../markdown";
import { AppText } from "../AppText";
import { DiffCounts } from "../ChangedFilesCard";
import { DiffLines } from "../DiffView";
import { Symbol } from "../Symbol";
import { askDetail, hostOf, readSelectorLine } from "./model";
import { DetailSection, Fact, FactRow, MonoBlock, Notice, detailStyles } from "./primitives";

type CallOf<V extends ToolCallView["view"]> = Extract<ToolCallView, { view: V }>;

/** Detail pane height before it scrolls (T3 caps work detail at `max-h-60`; rich panes get a little more). */
const DETAIL_MAX_HEIGHT = 320;
/** List rows (glob paths, find hits, sources) before "N more". */
const LIST_BUDGET = 50;

export interface ToolDetailProps {
  readonly call: ToolCallView;
  /** Markdown renderer override for web answers and task assignments. */
  readonly renderMarkdown?: (source: string) => ReactNode;
  /** Source link taps; defaults to opening the URL. */
  readonly onLinkPress?: (url: string) => void;
  /** Makes read/write/edit file paths tappable; `line` is where a read started. */
  readonly onOpenFile?: (path: string, line?: number) => void;
  /** Pane height before scrolling; `null` lets the caller own scrolling. */
  readonly maxHeight?: number | null;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Expanded body of one tool call, typed by `ToolCallView.view` (OMP TUI per-tool renderers:
 * packages/tui/src/tools/*.ts), drawn with T3 work-log chrome. Pass as `WorkLogRow` children.
 */
export const ToolDetail = memo(function ToolDetail({
  call,
  renderMarkdown,
  onLinkPress,
  onOpenFile,
  maxHeight = DETAIL_MAX_HEIGHT,
  style,
}: ToolDetailProps) {
  const { space } = useTheme();
  const markdown = (source: string) => (renderMarkdown ? renderMarkdown(source) : <Markdown source={source} />);
  const body = (
    <View style={[{ gap: space[3], paddingVertical: space[1] }, style]}>
      <ToolBody
        call={call}
        markdown={markdown}
        onLinkPress={onLinkPress ?? ((url) => void Linking.openURL(url))}
        onOpenFile={onOpenFile}
      />
      {call.async ? <AsyncNotice async={call.async} /> : null}
    </View>
  );
  if (maxHeight === null) return body;
  return (
    <ScrollView nestedScrollEnabled directionalLockEnabled style={{ maxHeight }}>
      {body}
    </ScrollView>
  );
});

type OpenFile = ((path: string, line?: number) => void) | undefined;

function ToolBody({
  call,
  markdown,
  onLinkPress,
  onOpenFile,
}: {
  readonly call: ToolCallView;
  readonly markdown: (source: string) => ReactNode;
  readonly onLinkPress: (url: string) => void;
  readonly onOpenFile: OpenFile;
}) {
  switch (call.view) {
    case "bash":
      return <BashDetail call={call} />;
    case "read":
      return <ReadDetail call={call} onOpenFile={onOpenFile} />;
    case "write":
      return <WriteDetail call={call} onOpenFile={onOpenFile} />;
    case "edit":
      return <EditDetail call={call} onOpenFile={onOpenFile} />;
    case "grep":
      return <GrepDetail call={call} />;
    case "glob":
      return <PathList title={globTitle(call)} paths={call.paths} truncated={call.truncated === true} />;
    case "find":
      return <PathList title={`${call.hits.length} ${call.hits.length === 1 ? "hit" : "hits"} for “${call.query}”`} paths={call.hits} truncated={false} />;
    case "web_search":
      return <WebSearchDetail call={call} markdown={markdown} onLinkPress={onLinkPress} />;
    case "eval":
      return <EvalDetail call={call} />;
    case "todo":
      return <TodoDetail call={call} />;
    case "ask":
      return <AskDetail call={call} />;
    case "task":
      return <TaskDetail call={call} markdown={markdown} />;
    case "mcp":
      return <McpDetail call={call} markdown={markdown} />;
    case "wait":
      return <WaitDetail call={call} markdown={markdown} />;
    case "generic":
      return <GenericDetail call={call} />;
  }
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function running(call: ToolCallView): boolean {
  return call.phase === "pending" || call.phase === "running" || call.phase === "partial";
}

// ── bash ────────────────────────────────────────────────────────────────────

function BashDetail({ call }: { readonly call: CallOf<"bash"> }) {
  const failed = call.exitCode !== undefined && call.exitCode !== 0 && !call.timedOut;
  const output = call.outputTail.replace(/\n+$/, "");
  return (
    <>
      <DetailSection title="Command" trailing={call.cwd ? <Fact>{call.cwd}</Fact> : undefined}>
        <MonoBlock text={call.command} filled />
      </DetailSection>
      <DetailSection title="Output">
        {output.length > 0 ? (
          <MonoBlock text={output} keep="tail" />
        ) : (
          <AppText variant="caption" tone="muted">
            {running(call) ? "Waiting for output…" : "No output"}
          </AppText>
        )}
        {call.outputTruncated ? <Notice>Earlier output was cut; showing the newest lines.</Notice> : null}
      </DetailSection>
      {call.exitCode !== undefined || call.timedOut || call.wallTimeMs !== undefined ? (
        <FactRow>
          {call.exitCode !== undefined ? <Fact tone={failed ? "danger" : "muted"}>{`exit ${call.exitCode}`}</Fact> : null}
          {call.timedOut ? <Fact tone="warning">timed out</Fact> : null}
          {call.wallTimeMs !== undefined ? <Fact>{formatMs(call.wallTimeMs)}</Fact> : null}
        </FactRow>
      ) : null}
    </>
  );
}

// ── read / write ────────────────────────────────────────────────────────────

/** A file path line: selectable mono text, or a link that opens the file when the host can. */
function FilePath({
  label,
  path,
  line,
  onOpenFile,
  numberOfLines,
  style,
}: {
  readonly label: string;
  readonly path: string;
  readonly line?: number;
  readonly onOpenFile: OpenFile;
  readonly numberOfLines?: number;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const { colors, motion } = useTheme();
  if (!onOpenFile) {
    return (
      <AppText variant="caption" mono tone="secondary" numberOfLines={numberOfLines} selectable style={style}>
        {label}
      </AppText>
    );
  }
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`Open ${path}${line === undefined ? "" : ` at line ${line}`}`}
      hitSlop={4}
      onPress={() => onOpenFile(path, line)}
      style={({ pressed }) => [style, { opacity: pressed ? motion.pressedOpacity : 1 }]}
    >
      <AppText variant="caption" mono numberOfLines={numberOfLines} style={{ color: colors.primaryText }}>
        {label}
      </AppText>
    </Pressable>
  );
}

function ReadDetail({ call, onOpenFile }: { readonly call: CallOf<"read">; readonly onOpenFile: OpenFile }) {
  return (
    <>
      {call.targets.map((target, index) => (
        <DetailSection
          key={`${target.path}:${index}`}
          title={`${target.isDirectory ? "Directory" : "File"}`}
          trailing={
            <FactRow>
              {target.conflictCount ? <Fact tone="warning">{`⚠ ${target.conflictCount}`}</Fact> : null}
              {target.totalLines !== undefined ? <Fact>{`${target.totalLines} lines`}</Fact> : null}
            </FactRow>
          }
        >
          <FilePath
            label={target.selector ? `${target.path}:${target.selector}` : target.path}
            path={target.path}
            line={readSelectorLine(target.selector)}
            onOpenFile={target.isDirectory ? undefined : onOpenFile}
          />
          {target.previewText ? (
            <MonoBlock text={target.previewText} startLine={target.isDirectory ? undefined : (target.startLine ?? 1)} />
          ) : null}
        </DetailSection>
      ))}
    </>
  );
}

function WriteDetail({ call, onOpenFile }: { readonly call: CallOf<"write">; readonly onOpenFile: OpenFile }) {
  return (
    <DetailSection
      title={call.xdev ? "Device" : "File"}
      trailing={
        <FactRow>
          {call.madeExecutable ? <Fact tone="success">executable</Fact> : null}
          {call.lineCount !== undefined ? <Fact>{`${call.lineCount} lines`}</Fact> : null}
        </FactRow>
      }
    >
      <FilePath label={call.xdev ?? call.path} path={call.path} onOpenFile={call.xdev ? undefined : onOpenFile} />
      {call.previewText ? <MonoBlock text={call.previewText} startLine={1} /> : null}
      {!call.previewText && call.contentText ? <MonoBlock text={call.contentText} /> : null}
    </DetailSection>
  );
}

// ── edit / apply_patch ──────────────────────────────────────────────────────

function EditDetail({ call, onOpenFile }: { readonly call: CallOf<"edit">; readonly onOpenFile: OpenFile }) {
  const { space } = useTheme();
  return (
    <>
      {call.files.map((file, index) => {
        const moved = file.sourcePath !== undefined && file.sourcePath !== file.path;
        return (
          <View key={`${file.path}:${index}`} style={{ gap: space[1] }}>
            <View style={[detailStyles.row, { gap: space[2] }]}>
              <FilePath
                label={moved ? `${file.sourcePath} → ${file.path}` : file.path}
                path={file.path}
                onOpenFile={file.op === "delete" ? undefined : onOpenFile}
                numberOfLines={2}
                style={detailStyles.fill}
              />
              {file.op ? <Fact>{file.op}</Fact> : null}
              {file.additions !== undefined || file.deletions !== undefined ? (
                <DiffCounts additions={file.additions ?? 0} deletions={file.deletions ?? 0} />
              ) : null}
            </View>
            {file.error ? <Notice tone="danger">{file.error}</Notice> : null}
            {file.diff ? (
              <DiffLines diff={file.diff} />
            ) : !file.error ? (
              <AppText variant="caption" tone="muted">
                {moved ? "Moved without content changes" : "No textual changes"}
              </AppText>
            ) : null}
          </View>
        );
      })}
    </>
  );
}

// ── search ──────────────────────────────────────────────────────────────────

function GrepDetail({ call }: { readonly call: CallOf<"grep"> }) {
  const counts = [
    call.matchCount !== undefined ? `${call.matchCount} ${call.matchCount === 1 ? "match" : "matches"}` : null,
    call.fileCount !== undefined ? `${call.fileCount} ${call.fileCount === 1 ? "file" : "files"}` : null,
  ]
    .filter(Boolean)
    .join(" in ");
  const listing = call.displayText ?? call.contentText;
  return (
    <DetailSection title={`Pattern “${call.pattern}”`} trailing={counts ? <Fact>{counts}</Fact> : undefined}>
      {listing ? (
        <MonoBlock text={listing} />
      ) : (
        <AppText variant="caption" tone="muted">
          {running(call) ? "Searching…" : "No matches"}
        </AppText>
      )}
      {call.missingPaths && call.missingPaths.length > 0 ? (
        <Notice tone="warning">{`Not found: ${call.missingPaths.join(", ")}`}</Notice>
      ) : null}
    </DetailSection>
  );
}

function globTitle(call: CallOf<"glob">): string {
  const count = `${call.paths.length}${call.truncated ? "+" : ""} ${call.paths.length === 1 ? "file" : "files"}`;
  return call.pattern ? `${count} matching ${call.pattern}` : count;
}

function PathList({ title, paths, truncated }: { readonly title: string; readonly paths: readonly string[]; readonly truncated: boolean }) {
  const shown = paths.slice(0, LIST_BUDGET);
  const hidden = paths.length - shown.length;
  return (
    <DetailSection title={title}>
      <MonoBlock text={shown.join("\n")} budget={LIST_BUDGET} />
      {hidden > 0 ? <Notice>{`${hidden} more`}</Notice> : null}
      {truncated ? <Notice tone="warning">Result limit reached; more files may match.</Notice> : null}
    </DetailSection>
  );
}

// ── web_search ──────────────────────────────────────────────────────────────

function WebSearchDetail({
  call,
  markdown,
  onLinkPress,
}: {
  readonly call: CallOf<"web_search">;
  readonly markdown: (source: string) => ReactNode;
  readonly onLinkPress: (url: string) => void;
}) {
  const { colors, space, radii } = useTheme();
  return (
    <>
      {call.error ? <Notice tone="danger">{call.error}</Notice> : null}
      {call.answer ? (
        <DetailSection title={call.provider ? `Answer · ${call.provider}` : "Answer"}>{markdown(call.answer)}</DetailSection>
      ) : null}
      {call.sources.length > 0 ? (
        <DetailSection title={`${call.sources.length} ${call.sources.length === 1 ? "source" : "sources"}`}>
          {call.sources.slice(0, LIST_BUDGET).map((source, index) => (
            <Pressable
              key={`${source.url}:${index}`}
              accessibilityRole="link"
              accessibilityLabel={`${source.title}, ${hostOf(source.url)}`}
              onPress={() => onLinkPress(source.url)}
              style={({ pressed }) => [
                detailStyles.row,
                {
                  alignItems: "flex-start",
                  gap: space[2],
                  paddingVertical: space[1],
                  paddingHorizontal: space[1],
                  borderRadius: radii.sm,
                  backgroundColor: pressed ? colors.rowHover : "transparent",
                },
              ]}
            >
              <AppText variant="micro" mono tone="muted" style={{ width: 16, textAlign: "right", marginTop: 1 }}>
                {index + 1}
              </AppText>
              <View style={[detailStyles.fill, { gap: 1 }]}>
                <AppText variant="caption" weight="medium" numberOfLines={1} style={{ color: colors.markdownLink }}>
                  {source.title || source.url}
                </AppText>
                <AppText variant="micro" tone="muted" numberOfLines={1}>
                  {hostOf(source.url)}
                </AppText>
                {source.snippet ? (
                  <AppText variant="caption" tone="secondary" numberOfLines={2}>
                    {source.snippet}
                  </AppText>
                ) : null}
              </View>
            </Pressable>
          ))}
        </DetailSection>
      ) : null}
    </>
  );
}

// ── eval ────────────────────────────────────────────────────────────────────

function EvalDetail({ call }: { readonly call: CallOf<"eval"> }) {
  return (
    <>
      {call.cells.map((cell) => {
        const language = (cell.language ?? call.language) === "js" ? "JavaScript" : "Python";
        const failed = cell.status === "error" || (cell.exitCode !== undefined && cell.exitCode !== 0);
        const status = cell.status === "complete" ? null : cell.status;
        return (
          <DetailSection
            key={cell.index}
            title={`Cell ${cell.index + 1} · ${language}`}
            trailing={status ? <Fact tone={failed ? "danger" : "muted"}>{status}</Fact> : undefined}
          >
            <MonoBlock text={cell.code} filled />
            {cell.output ? <MonoBlock text={cell.output.replace(/\n+$/, "")} keep="tail" /> : null}
          </DetailSection>
        );
      })}
    </>
  );
}

// ── todo ────────────────────────────────────────────────────────────────────

const TODO_GLYPHS: Record<string, { readonly name: string; readonly glyph: string; readonly color: keyof ThemeColors; readonly strike: boolean }> = {
  completed: { name: "checkmark.circle.fill", glyph: "✓", color: "successFg", strike: true },
  in_progress: { name: "circle.dotted", glyph: "◌", color: "primaryText", strike: false },
  abandoned: { name: "xmark.circle", glyph: "×", color: "errorFg", strike: true },
  blocked: { name: "exclamationmark.circle", glyph: "!", color: "warningFg", strike: false },
  pending: { name: "circle", glyph: "○", color: "iconMuted", strike: false },
};

function TodoDetail({ call }: { readonly call: CallOf<"todo"> }) {
  const { colors, space } = useTheme();
  return (
    <>
      {call.phases.map((phase, phaseIndex) => (
        <DetailSection key={`${phase.name}:${phaseIndex}`} title={phase.name}>
          {phase.tasks.map((task, taskIndex) => {
            const glyph = TODO_GLYPHS[task.status] ?? TODO_GLYPHS.pending!;
            return (
              <View key={taskIndex} style={{ gap: 1 }}>
                <View style={[detailStyles.row, { gap: space[2], alignItems: "flex-start" }]}>
                  <Symbol name={glyph.name} size={13} tintColor={colors[glyph.color]} fallbackGlyph={glyph.glyph} style={{ marginTop: 2 }} />
                  <AppText
                    variant="caption"
                    style={[
                      detailStyles.fill,
                      {
                        color: glyph.strike ? colors.textMuted : task.status === "in_progress" ? colors.text : colors.textSecondary,
                        textDecorationLine: glyph.strike ? "line-through" : "none",
                      },
                    ]}
                  >
                    {task.content}
                  </AppText>
                </View>
                {task.blocker ? (
                  <AppText variant="micro" style={{ color: colors.warningFg, paddingLeft: 13 + space[2] }}>
                    {task.blocker}
                  </AppText>
                ) : null}
              </View>
            );
          })}
        </DetailSection>
      ))}
    </>
  );
}

// ── ask ─────────────────────────────────────────────────────────────────────

/**
 * T3 `QuestionAnswerHistory`: the question (muted), its answer indented under it, OMP's header chip as the
 * section title. Options show only while OMP still waits; a cancel shows OMP's own text, muted, not as an error.
 */
function AskDetail({ call }: { readonly call: CallOf<"ask"> }) {
  const { colors, space } = useTheme();
  const view = askDetail(call);
  return (
    <>
      {view.chatRedirect ? <Notice tone="warning">Answered in chat instead of the form.</Notice> : null}
      {view.questions.map((question) => (
        <DetailSection key={question.key} title={question.header}>
          <AppText variant="footnote" tone="muted" selectable>
            {question.question}
          </AppText>
          {question.answer ? (
            <AppText variant="footnote" tone="muted" selectable style={{ paddingLeft: space[3] }}>
              {question.answer}
            </AppText>
          ) : null}
          {question.options?.map((option) => (
            <View key={option} style={[detailStyles.row, { gap: space[2], alignItems: "flex-start" }]}>
              <Symbol
                name={question.multi ? "square" : "circle"}
                size={13}
                tintColor={colors.iconMuted}
                fallbackGlyph={question.multi ? "□" : "○"}
                style={{ marginTop: 2 }}
              />
              <AppText variant="caption" style={[detailStyles.fill, { color: colors.textMuted }]}>
                {option}
              </AppText>
            </View>
          ))}
          {question.note ? <Notice>{question.note}</Notice> : null}
          {question.timedOut ? <Notice tone="warning">Auto-selected after timeout — not a user choice.</Notice> : null}
        </DetailSection>
      ))}
      {view.outcome ? <Notice tone={view.outcome.tone}>{view.outcome.text}</Notice> : null}
    </>
  );
}

// ── task / generic ──────────────────────────────────────────────────────────

function TaskDetail({ call, markdown }: { readonly call: CallOf<"task">; readonly markdown: (source: string) => ReactNode }) {
  return (
    <>
      {call.task ? <DetailSection title={call.agent ? `Assignment · ${call.agent}` : "Assignment"}>{markdown(call.task)}</DetailSection> : null}
      {(call.results ?? []).map((result) => (
        <DetailSection
          key={result.id}
          title={result.name ?? result.agent}
          trailing={<Fact tone={result.status === "failed" ? "danger" : result.status === "aborted" ? "warning" : "success"}>{result.status}</Fact>}
        >
          {result.error ? <Notice tone="danger">{result.error}</Notice> : null}
          {result.output ? <MonoBlock text={result.output} keep="tail" /> : null}
        </DetailSection>
      ))}
    </>
  );
}

function json(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function GenericDetail({ call }: { readonly call: CallOf<"generic"> }) {
  const hasArgs = call.args !== undefined && !(typeof call.args === "object" && call.args !== null && Object.keys(call.args).length === 0);
  return (
    <>
      {hasArgs ? (
        <DetailSection title="Arguments">
          <MonoBlock text={json(call.args)} filled />
        </DetailSection>
      ) : null}
      {call.contentText ? (
        <DetailSection title="Result">
          <MonoBlock text={call.contentText} />
        </DetailSection>
      ) : call.details !== undefined ? (
        <DetailSection title="Details">
          <MonoBlock text={json(call.details)} />
        </DetailSection>
      ) : null}
    </>
  );
}

/** OMP `renderMCPResult` (tools/mcp.ts): the arguments, then the result as JSON when it is JSON, else Markdown. */
function McpDetail({
  call,
  markdown,
}: {
  readonly call: CallOf<"mcp">;
  readonly markdown: (source: string) => ReactNode;
}) {
  const hasArgs = call.args !== undefined && !(typeof call.args === "object" && call.args !== null && Object.keys(call.args).length === 0);
  const text = call.contentText?.trim();
  let parsed: unknown;
  if (text && (text.startsWith("{") || text.startsWith("["))) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  return (
    <>
      {hasArgs ? (
        <DetailSection title="Arguments">
          <MonoBlock text={json(call.args)} filled />
        </DetailSection>
      ) : null}
      {text ? (
        <DetailSection title={call.isError ? "Error" : "Result"}>
          {parsed !== undefined ? <MonoBlock text={json(parsed)} /> : markdown(text)}
        </DetailSection>
      ) : call.details !== undefined ? (
        <DetailSection title="Details">
          <MonoBlock text={json(call.details)} />
        </DetailSection>
      ) : null}
    </>
  );
}

// ── wait ────────────────────────────────────────────────────────────────────

const WAIT_JOB_GLYPHS: Record<WaitJob["status"], { readonly name: string; readonly glyph: string; readonly color: keyof ThemeColors }> = {
  running: { name: "circle.dotted", glyph: "◌", color: "primaryText" },
  completed: { name: "checkmark.circle.fill", glyph: "✓", color: "successFg" },
  failed: { name: "xmark.circle", glyph: "×", color: "errorFg" },
  cancelled: { name: "minus.circle", glyph: "−", color: "warningFg" },
};

/**
 * OMP's `wait` poll card (tui/src/tools/wait.ts): the status line (`waiting on 2 jobs`, `1 job settled · 1 done`,
 * `IRC ← peer`, a bare `Wait`), then one row per job (status, type, id, label, duration, exit code, preview) and
 * per running agent without a job; a peer message shows its body, an empty wait OMP's own text.
 */
function WaitDetail({ call, markdown }: { readonly call: CallOf<"wait">; readonly markdown: (source: string) => ReactNode }) {
  const { colors, space } = useTheme();
  const status = waitStatus(call);
  const title = `${status.title.charAt(0).toUpperCase()}${status.title.slice(1)}`;
  const text = call.contentText?.trim();
  return (
    <DetailSection
      title={title}
      trailing={
        status.meta.length > 0 ? (
          <FactRow>
            {status.meta.map((part) => (
              <Fact key={part} tone={part.endsWith("failed") ? "danger" : part.endsWith("cancelled") ? "warning" : part.endsWith("done") ? "success" : "muted"}>
                {part}
              </Fact>
            ))}
          </FactRow>
        ) : undefined
      }
    >
      {status.jobs.map((job) => {
        const glyph = WAIT_JOB_GLYPHS[job.status];
        const preview = job.errorText ?? job.resultText;
        return (
          <View key={job.id} style={{ gap: 1 }}>
            <View style={[detailStyles.row, { gap: space[2], alignItems: "flex-start" }]}>
              <Symbol name={glyph.name} size={13} tintColor={colors[glyph.color]} fallbackGlyph={glyph.glyph} style={{ marginTop: 2 }} />
              <AppText variant="caption" style={[detailStyles.fill, { color: colors.text }]} numberOfLines={3}>
                {`[${job.type}] ${job.id}${job.label.trim() && job.label.trim() !== job.id ? ` ${job.label.trim()}` : ""}`}
              </AppText>
              <FactRow>
                {job.exitCode !== undefined ? <Fact tone={job.exitCode === 0 ? "muted" : "danger"}>{`exit ${job.exitCode}`}</Fact> : null}
                <Fact>{formatMs(job.durationMs)}</Fact>
              </FactRow>
            </View>
            {preview ? (
              <AppText variant="micro" mono selectable numberOfLines={4} style={{ color: job.errorText ? colors.errorFg : colors.textMuted, paddingLeft: 13 + space[2] }}>
                {preview}
              </AppText>
            ) : null}
          </View>
        );
      })}
      {status.agents.map((agent) => (
        <View key={`agent:${agent.id}`} style={[detailStyles.row, { gap: space[2], alignItems: "flex-start" }]}>
          <Symbol
            name={agent.live ? "circle.dotted" : "exclamationmark.circle"}
            size={13}
            tintColor={agent.live ? colors.primaryText : colors.warningFg}
            fallbackGlyph={agent.live ? "◌" : "!"}
            style={{ marginTop: 2 }}
          />
          <AppText variant="caption" style={[detailStyles.fill, { color: colors.textSecondary }]} numberOfLines={2}>
            {`${agent.id} · ${agent.live ? "agent" : "agent · no turn"}${agent.activity ? ` · ${agent.activity}` : ""}${agent.parentId ? ` ← ${agent.parentId}` : ""}`}
          </AppText>
          <Fact>{formatMs(agent.ageMs)}</Fact>
        </View>
      ))}
      {call.waited ? markdown(call.waited.body) : null}
      {status.jobs.length === 0 && status.agents.length === 0 && !call.waited && !call.interrupted ? (
        <Notice tone={call.phase === "warning" ? "warning" : "muted"}>{text || "No jobs to process"}</Notice>
      ) : null}
    </DetailSection>
  );
}

function AsyncNotice({ async }: { readonly async: NonNullable<ToolCallView["async"]> }) {
  const tone = async.state === "failed" ? "danger" : async.state === "completed" ? "success" : "muted";
  return <Notice tone={tone}>{`Background ${async.type} job ${async.jobId} · ${async.state}`}</Notice>;
}
