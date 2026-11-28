import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Pressable, StyleSheet, View } from "react-native";
import Reanimated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import {
  compactionLabel,
  formatDuration,
  type EventEntry,
  type FeedRow,
  type MessageRow,
} from "@omp-mobile/client-core";
import {
  AdvisorCard,
  AgentSpawnCard,
  AppText,
  AssistantText,
  ChangedFilesCard,
  CustomCard,
  DiagnosticsList,
  DisclosureChevron,
  FileMentionList,
  IrcCard,
  Markdown,
  NoticeRow,
  ReasoningRow,
  StatusRow,
  Symbol,
  ThinkingRow,
  ToolDetail,
  UserBubble,
  WORK_LOG_DETAIL_ENTER,
  WORK_LOG_DETAIL_EXIT,
  WorkGroupToggle,
  WorkIcon,
  WorkLogRow,
  motion,
  type FileTarget,
  type Theme,
  useReducedMotion,
  useTheme,
} from "@omp-mobile/native-ui";

import { MessageMeta } from "./MessageMeta";

/** Rows that arrived this recently fade in when they mount (T3 `FRESH_ENTRY_WINDOW_MS`). */
const FRESH_MS = 3000;
/** T3 `ThreadFeed.tsx:1696`: new rows fade in over 220ms; Reduce Motion shows them at once. */
const ROW_ENTERING = FadeIn.duration(220).reduceMotion(ReduceMotion.System);
/**
 * Rows a disclosure mounts (a work group's members, a turn fold's work) fade in once their neighbors have moved
 * (T3 `THREAD_FEED_DISCLOSURE_ENTER_TRANSITION`, ThreadFeed.tsx:234-236, 2749-2754).
 */
const DISCLOSURE_ENTERING = FadeIn.delay(motion.disclosure).duration(140).reduceMotion(ReduceMotion.System);
/** The live Thinking row fades out over the answer that replaces it, so the hand-off cross-fades. */
const THINKING_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);
/** T3 `floating-working-control.tsx:48-49`: the outgoing label is mostly gone before the new one shows. */
const TRAILING_ENTERING = FadeIn.duration(160).delay(80).reduceMotion(ReduceMotion.System);
const TRAILING_EXIT_MS = 100;

/** Which expansion set a disclosure belongs to (the feed presenter reads the first two). */
export type Disclosure = "group" | "reasoning" | "turn" | "local";

export interface FeedItemProps {
  readonly row: FeedRow;
  /** When this phone saw the row's source entry arrive (`arrivalTimes.ts`); `null` when it came in a snapshot. */
  readonly arrivedAt: number | null;
  /**
   * Set on the last row of a settled turn: that turn's last assistant message, whose time + copy close the turn
   * (T3 `showAssistantMeta`). Under the message itself when it is the last row, else under the row that is.
   */
  readonly turnEnd: MessageRow | null;
  /** When this phone saw `turnEnd`'s entry arrive, for its time when OMP sent none. */
  readonly turnEndArrivedAt: number | null;
  /** False while the view is stale or offline: partial rows are then marked as no longer updating. */
  readonly live: boolean;
  /** The echo of the prompt this phone just sent, taking the "Sending…" bubble's place: no fade. */
  readonly replacesPending: boolean;
  /** Expansion of rows the presenter does not track (dividers, user commands, custom cards). */
  readonly localExpanded: boolean;
  readonly onToggle: (kind: Disclosure, key: string) => void;
  readonly onOpenDiff: (turnId: string, path?: string) => void;
  /** A file named in the transcript (a Markdown chip, an `@file` mention, a read/write/edit path) → the reader. */
  readonly onOpenFile: (path: string, line?: number) => void;
  /** A disclosure is opening or closing: rows mounted now fade in after the disclosure moves the list. */
  readonly disclosing: boolean;
}

/** The transcript entry a row stands for, for arrival time (fade-in) and OMP's timestamp. */
export function rowSourceId(row: FeedRow): string | null {
  switch (row.type) {
    case "message":
    case "event":
    case "prompt":
    case "notice":
    case "agent-spawn":
      return row.entry.id;
    case "work-log":
      return row.items[0]?.entry.id ?? null;
    case "reasoning":
      return row.entries[0]?.id ?? null;
    default:
      return null;
  }
}

/** OMP's own clock when the bridge sends it (host time, survives reopen/reinstall); else device arrival. */
function entryTime(entry: { readonly timestamp?: string }, arrivedAt: number | null): number | null {
  const hostAt = entry.timestamp === undefined ? Number.NaN : Date.parse(entry.timestamp);
  return Number.isNaN(hostAt) ? arrivedAt : hostAt;
}

/** Subtle live marker under a streaming assistant entry: a pulsing dot, static under Reduce Motion. */
function StreamingIndicator() {
  const theme = useTheme();
  const reducedMotion = useReducedMotion();
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (reducedMotion) {
      opacity.setValue(1);
      return;
    }
    const half = theme.motion.statusPulse / 2;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.25, duration: half, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: half, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [reducedMotion, opacity, theme.motion.statusPulse]);
  return (
    <View accessibilityLabel="Streaming" style={[styles.streaming, { gap: theme.space[1.5] }]}>
      <Animated.View style={[styles.dot, { backgroundColor: theme.colors.iconMuted, opacity }]} />
      <AppText variant="caption" tone="muted">
        Streaming
      </AppText>
    </View>
  );
}

/**
 * Model-facing envelope tags (`<system-reminder>`, `<system-notice>`, `<handoff-context attr="…">`): hyphenated or
 * underscored lowercase names, so Markdown's own HTML (`<br>`, `<details>`) is left alone. The text inside stays.
 */
const ENVELOPE_TAG = /<\/?[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+(?:\s[^<>]*)?\/?>/g;

function stripEnvelopeTags(text: string): string {
  return text.replace(ENVELOPE_TAG, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** OMP `syntheticInputLabel` (user-message.ts): the first line's Markdown heading, else `Synthetic input`. */
function syntheticInputLabel(text: string): string {
  const first = text.split("\n").find((line) => line.trim())?.trim() ?? "";
  return /^#{1,6}\s+(.*)$/.exec(first)?.[1]?.trim() || "Synthetic input";
}

/** "Background job completed · <label or id> · 8s" (OMP `buildAsyncResultBlock`), one line for a batch. */
function backgroundJobsLabel(details: unknown): string {
  const record = typeof details === "object" && details !== null ? (details as Record<string, unknown>) : {};
  const jobs = (Array.isArray(record.jobs) && record.jobs.length > 0 ? record.jobs : [record]).filter(
    (job): job is Record<string, unknown> => typeof job === "object" && job !== null,
  );
  const names = jobs.flatMap((job) => {
    const name = typeof job.label === "string" && job.label ? job.label : job.jobId;
    return typeof name === "string" && name ? [name] : [];
  });
  const durations = jobs.flatMap((job) => (typeof job.durationMs === "number" ? [job.durationMs] : []));
  const head = jobs.length > 1 ? `${jobs.length} background jobs completed` : "Background job completed";
  const duration = durations.length > 0 ? formatDuration(Math.max(...durations)) : null;
  return [head, names.join(", ") || null, duration].filter(Boolean).join(" · ");
}

type Trailing = "streaming" | "stopped" | "meta";

/**
 * The line under an assistant message. A replacement cross-fades in place: the new line takes the layout and fades in
 * while the old one fades out over it. A line with no successor (prose that settles mid-turn) fades out in flow,
 * keeping its height until it is gone, so it never floats over the row below. No layout-animation `exiting`
 * is used: the list unmounts rows that leave its render window, and an exiting snapshot would linger where the row
 * used to be (a "⧉ 9:25 PM" line floating over an expanding work group).
 */
function TrailingLine({
  kind,
  animate,
  children,
}: {
  readonly kind: Trailing | null;
  readonly animate: boolean;
  readonly children: (kind: Trailing) => ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  const [previous, setPrevious] = useState(kind);
  const [leaving, setLeaving] = useState<Trailing | null>(null);
  if (kind !== previous) {
    setPrevious(kind);
    setLeaving(previous !== null && animate && !reducedMotion ? previous : null);
  }
  const opacity = useSharedValue(1);
  useEffect(() => {
    if (!leaving) {
      opacity.value = 1;
      return;
    }
    opacity.value = withTiming(0, { duration: TRAILING_EXIT_MS });
    const timer = setTimeout(() => setLeaving(null), TRAILING_EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving, opacity]);
  const fade = useAnimatedStyle(() => ({ opacity: opacity.value }));
  if (kind === null) {
    return leaving ? <Reanimated.View style={fade}>{children(leaving)}</Reanimated.View> : null;
  }
  return (
    <View>
      <Reanimated.View key={kind} entering={animate && leaving ? TRAILING_ENTERING : undefined}>
        {children(kind)}
      </Reanimated.View>
      {leaving ? (
        <Reanimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, fade]}>
          {children(leaving)}
        </Reanimated.View>
      ) : null}
    </View>
  );
}

/**
 * OMP's context dividers (compaction / branch / handoff) in T3's divider grammar: hairline, centered muted
 * label, hairline. The body (summary / handoff document) opens under it like OMP's ctrl+o expansion.
 */
function ContextDivider({
  label,
  symbol,
  warning,
  body,
  expanded,
  onToggle,
  onFilePress,
}: {
  readonly label: string;
  readonly symbol: string;
  readonly warning?: string;
  readonly body: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onFilePress: (target: FileTarget) => void;
}) {
  const theme = useTheme();
  const { colors, space } = theme;
  const expandable = body.trim().length > 0;
  return (
    <View style={{ marginBottom: space[3] }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={warning ? `${label}. ${warning}` : label}
        accessibilityState={{ expanded, disabled: !expandable }}
        disabled={!expandable}
        onPress={onToggle}
        hitSlop={6}
        style={({ pressed }) => [
          styles.divider,
          { gap: space[3], paddingVertical: space[1], opacity: pressed ? theme.motion.pressedOpacity : 1 },
        ]}
      >
        <View style={[styles.hairline, { backgroundColor: colors.border }]} />
        <View style={[styles.dividerLabel, { gap: space[1.5] }]}>
          <Symbol name={warning ? "exclamationmark.triangle" : symbol} size={12} tintColor={colors.iconMuted} />
          <AppText variant="caption" weight="medium" tone={warning ? "warning" : "muted"}>
            {label}
          </AppText>
          {expandable ? (
            <Symbol name={expanded ? "chevron.down" : "chevron.right"} size={9} tintColor={colors.iconMuted} />
          ) : null}
        </View>
        <View style={[styles.hairline, { backgroundColor: colors.border }]} />
      </Pressable>
      {expanded && expandable ? (
        <Reanimated.View
          entering={WORK_LOG_DETAIL_ENTER}
          exiting={WORK_LOG_DETAIL_EXIT}
          style={{ marginTop: space[2], paddingHorizontal: space[2] }}
        >
          {warning ? (
            <AppText variant="footnote" tone="warning" style={{ marginBottom: space[2] }}>
              {warning}
            </AppText>
          ) : null}
          <Markdown source={body} variant="assistant" onFilePress={onFilePress} />
        </Reanimated.View>
      ) : null}
    </View>
  );
}

function EventBody({
  entry,
  live,
  expanded,
  onToggle,
  onFilePress,
  onOpenFile,
}: {
  readonly entry: EventEntry;
  readonly live: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onFilePress: (target: FileTarget) => void;
  readonly onOpenFile: (path: string) => void;
}) {
  const theme = useTheme();
  const rowStyle = { marginBottom: theme.space[2] };
  switch (entry.kind) {
    case "compaction": {
      // T3's divider hairline with OMP's own label ("remote-compacted · 256K→20K"); the exact token counts and the
      // summary open under it.
      const counts =
        entry.tokensAfter === undefined
          ? ""
          : `${entry.tokensBefore.toLocaleString()} → ${entry.tokensAfter.toLocaleString()} tokens\n\n`;
      return (
        <ContextDivider
          label={compactionLabel(entry)}
          symbol="arrow.down.right.and.arrow.up.left"
          warning={entry.warning}
          body={`${counts}${entry.summary}`}
          expanded={expanded}
          onToggle={onToggle}
          onFilePress={onFilePress}
        />
      );
    }
    case "branchSummary":
      return (
        <ContextDivider
          label="Branched"
          symbol="arrow.triangle.branch"
          body={entry.summary}
          expanded={expanded}
          onToggle={onToggle}
          onFilePress={onFilePress}
        />
      );
    case "handoff":
      return (
        <ContextDivider
          label="Handed off"
          symbol="arrow.right.arrow.left"
          body={entry.document}
          expanded={expanded}
          onToggle={onToggle}
          onFilePress={onFilePress}
        />
      );
    case "bashExecution":
    case "pythonExecution": {
      // A command the user ran from OMP's prompt (`!` / `$`), not a model tool call.
      const bash = entry.kind === "bashExecution";
      const source = bash ? entry.command : entry.code;
      const firstLine = source.trim().split("\n")[0] ?? "";
      const failed = !entry.cancelled && entry.exitCode !== undefined && entry.exitCode !== 0;
      const status = entry.cancelled ? "\n(cancelled)" : failed ? `\n(exit ${entry.exitCode})` : "";
      const output = entry.output.trimEnd();
      return (
        <WorkLogRow
          label={`${bash ? "!" : "$"} ${firstLine}`}
          expandedLabel={bash ? "Your command" : "Your Python"}
          iconKind={bash ? "command" : "code"}
          detail={`${source.trim()}${output ? `\n\n${output}` : ""}${status}`}
          expanded={expanded}
          onExpandedChange={onToggle}
          live={entry.partial && live}
          failed={failed}
          copyText={source}
          style={[rowStyle, entry.excludeFromContext ? styles.dimmed : null]}
        />
      );
    }
    case "image":
      return (
        <WorkLogRow
          label={`Image · ${entry.mimeType.replace(/^image\//, "")}`}
          icon="photo"
          style={rowStyle}
        />
      );
    case "advisor":
      // OMP's advisor card from the structured notes; the model-facing `<advisory>` XML never reaches the phone.
      return (
        <AdvisorCard notes={entry.notes} expanded={expanded} onExpandedChange={onToggle} style={rowStyle} />
      );
    case "status":
      return (
        <StatusRow
          label={entry.label}
          tone={entry.tone}
          tag={entry.tag}
          subject={entry.jobId}
          detail={entry.detail}
          exitCode={entry.exitCode}
          duration={entry.durationMs === undefined ? undefined : formatDuration(entry.durationMs)}
          style={rowStyle}
        />
      );
    case "irc":
      return (
        <IrcCard
          direction={entry.direction}
          from={entry.from}
          to={entry.to}
          pool={entry.pool}
          mode={entry.mode}
          body={entry.body}
          reply={entry.reply}
          expanded={expanded}
          onExpandedChange={onToggle}
          style={rowStyle}
        />
      );
    case "diagnostics":
      return (
        <DiagnosticsList
          title={entry.title}
          files={entry.files}
          expanded={expanded}
          onExpandedChange={onToggle}
          style={rowStyle}
        />
      );
    case "fileMention":
      return <FileMentionList files={entry.files} onOpenFile={onOpenFile} style={rowStyle} />;
    case "todoReminder":
      // OMP's todo reminder box: "N incomplete todos · reminder a/b" over the unchecked items.
      return (
        <NoticeRow
          level="warning"
          text={`${entry.todos.length} incomplete ${entry.todos.length === 1 ? "todo" : "todos"} · reminder ${entry.attempt}/${entry.maxAttempts}`}
          items={entry.todos.map((todo) => todo.content)}
          style={rowStyle}
        />
      );
    case "custom": {
      const text = entry.text.trim();
      if (entry.customType === "async-result") {
        // OMP's "✓ Background job completed [type] id (duration)" rows. The companion reduces the delivery to the
        // job's own output (envelopes and model-facing pointers stripped), which opens under it as Markdown.
        return (
          <WorkLogRow
            label={backgroundJobsLabel(entry.details)}
            iconNode={<WorkIcon name="checkmark.circle" color={theme.colors.successFg} />}
            expanded={expanded}
            onExpandedChange={text ? onToggle : undefined}
            copyText={text}
            style={rowStyle}
          >
            {text ? <Markdown source={text} variant="assistant" onFilePress={onFilePress} /> : null}
          </WorkLogRow>
        );
      }
      // OMP's framed custom message (extension types, hook messages): type label + Markdown body. `accent`
      // (live delegation) hides the type, as OMP does.
      return (
        <CustomCard
          type={entry.customType}
          text={text}
          variant={entry.presentation}
          expanded={expanded}
          onExpandedChange={onToggle}
          onFilePress={onFilePress}
          style={rowStyle}
        />
      );
    }
  }
}

function FeedBody({
  row,
  arrivedAt,
  turnEnd,
  live,
  localExpanded,
  onToggle,
  onOpenDiff,
  onOpenFile,
  animate,
}: FeedItemProps & { readonly animate: boolean }) {
  const theme = useTheme();
  const { space } = theme;
  // Stable, so memoized Markdown blocks keep their identity across feed re-renders.
  const onFilePress = useCallback((target: FileTarget) => onOpenFile(target.path, target.line), [onOpenFile]);
  switch (row.type) {
    case "message": {
      const { entry } = row;
      const at = entryTime(entry, arrivedAt);
      if (entry.kind === "user" && entry.synthetic) {
        // OMP's collapsed synthetic input (developer messages, harness continuations): one dim summary line, the
        // body only on expand, and never the model-facing envelope tags.
        const body = stripEnvelopeTags(entry.text);
        const lineCount = body === "" ? 0 : body.split("\n").length;
        return (
          <WorkLogRow
            label={`${syntheticInputLabel(body)} · ${lineCount} ${lineCount === 1 ? "line" : "lines"}`}
            icon="text.bubble"
            expanded={localExpanded}
            onExpandedChange={body ? () => onToggle("local", row.id) : undefined}
            copyText={body}
            style={{ marginBottom: space[2] }}
          >
            {body ? <Markdown source={body} variant="assistant" onFilePress={onFilePress} /> : null}
          </WorkLogRow>
        );
      }
      if (entry.kind === "user") {
        return (
          <View style={{ marginBottom: space[5] }}>
            <UserBubble text={entry.text} onFilePress={onFilePress} style={styles.flush} />
            <MessageMeta text={entry.text} at={at} align="end" />
          </View>
        );
      }
      // Streaming → settled (or → stale) swaps the line under the text; after mount it cross-fades.
      const settledTurnEnd = turnEnd?.id === row.id;
      const trailing = row.streaming ? (live ? "streaming" : "stopped") : settledTurnEnd ? "meta" : null;
      // OMP draws an error line only for a model error or an abort it gives a reason for; a user interrupt (Esc) is
      // `aborted` with no text and shows only as the turn fold's "You stopped".
      const failed = entry.stopReason === "error" || (entry.stopReason === "aborted" && entry.errorText !== undefined);
      return (
        <View style={{ marginBottom: space[settledTurnEnd ? 5 : 4] }}>
          {entry.markdown.length > 0 ? <AssistantText text={entry.markdown} onFilePress={onFilePress} /> : null}
          {failed ? (
            <View style={[styles.errorLine, { gap: space[1.5] }]}>
              <Symbol
                name={entry.stopReason === "aborted" ? "stop.circle" : "exclamationmark.triangle"}
                size={12}
                tintColor={entry.stopReason === "aborted" ? theme.colors.iconMuted : theme.colors.errorFg}
              />
              <AppText
                variant="footnote"
                tone={entry.stopReason === "aborted" ? "muted" : "danger"}
                style={styles.shrink}
              >
                {entry.errorText ?? (entry.stopReason === "aborted" ? "Stopped" : "The model returned an error")}
              </AppText>
            </View>
          ) : null}
          <TrailingLine kind={trailing} animate={animate}>
            {(kind) =>
              kind === "streaming" ? (
                <StreamingIndicator />
              ) : kind === "stopped" ? (
                <AppText variant="caption" tone="muted" style={styles.stopped}>
                  Not updating — last known text
                </AppText>
              ) : (
                <MessageMeta text={entry.markdown} at={at} align="start" />
              )
            }
          </TrailingLine>
        </View>
      );
    }
    case "event":
      return (
        <EventBody
          entry={row.entry}
          live={live}
          expanded={localExpanded}
          onToggle={() => onToggle("local", row.id)}
          onFilePress={onFilePress}
          onOpenFile={onOpenFile}
        />
      );
    case "prompt": {
      // Prompts that are not plain user text: another agent's collab prompt (`«from» ›`) or a skill invocation
      // (`/skill:name` chip). Same bubble and meta as the user's own prompt. A skill's loaded SKILL.md opens inside
      // the bubble, like OMP's expanded skill message.
      const { entry } = row;
      const at = entryTime(entry, arrivedAt);
      const text = entry.kind === "collabPrompt" ? entry.text : (entry.args?.trim() ?? "");
      const skillBody = entry.kind === "skillPrompt" ? entry.text.trim() : "";
      return (
        <View style={{ marginBottom: space[5] }}>
          <UserBubble
            text={text}
            author={entry.kind === "collabPrompt" ? entry.from : undefined}
            skill={entry.kind === "skillPrompt" ? { name: entry.name, lineCount: entry.lineCount } : undefined}
            onFilePress={onFilePress}
            style={styles.flush}
          >
            {skillBody ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: localExpanded }}
                  accessibilityLabel={localExpanded ? "Hide skill" : "Show skill"}
                  onPress={() => onToggle("local", row.id)}
                  hitSlop={8}
                  style={({ pressed }) => [
                    styles.skillToggle,
                    { gap: space[1], marginTop: space[1.5], opacity: pressed ? theme.motion.pressedOpacity : 1 },
                  ]}
                >
                  <AppText variant="caption" weight="medium" tone="secondary">
                    {localExpanded ? "Hide skill" : "Show skill"}
                  </AppText>
                  <DisclosureChevron expanded={localExpanded} collapsedDirection="right" size={11} color={theme.colors.iconMuted} />
                </Pressable>
                {localExpanded ? (
                  <View
                    style={[
                      styles.skillBody,
                      { marginTop: space[2], paddingTop: space[2], gap: space[1.5], borderTopColor: theme.colors.border },
                    ]}
                  >
                    {entry.kind === "skillPrompt" && entry.path ? (
                      <AppText variant="caption" tone="muted" numberOfLines={1} ellipsizeMode="middle" selectable>
                        {entry.path}
                      </AppText>
                    ) : null}
                    <Markdown source={skillBody} variant="user" onFilePress={onFilePress} />
                  </View>
                ) : null}
              </>
            ) : null}
          </UserBubble>
          <MessageMeta
            text={entry.kind === "collabPrompt" ? entry.text : `/skill:${entry.name}${text ? ` ${text}` : ""}`}
            at={at}
            align="end"
          />
        </View>
      );
    }
    case "notice":
      return (
        <NoticeRow
          level={row.entry.level}
          text={row.entry.text}
          source={row.entry.source}
          style={{ marginBottom: space[2] }}
        />
      );
    case "reasoning":
      return (
        <ReasoningRow
          label={row.label}
          expanded={row.expanded}
          onToggle={() => onToggle("reasoning", row.id)}
          text={row.entries.map((entry) => entry.text)}
          onFilePress={onFilePress}
          style={{ marginBottom: space[1] }}
        />
      );
    case "thinking":
      // Only drawn while the turn runs; a stale view says nothing is known to be running.
      return live ? <ThinkingRow style={{ marginBottom: space[1] }} /> : null;
    case "work-toggle":
      return (
        <WorkGroupToggle
          summary={row.summary}
          iconKind={row.icon}
          hiddenCount={row.hiddenCount}
          expanded={row.expanded}
          shimmer={row.shimmer && live}
          onToggle={() => onToggle("group", row.groupId)}
          style={{ marginBottom: space[1] }}
        />
      );
    case "work-log":
      return (
        <View style={{ marginBottom: row.grouped ? space[1] : space[2] }}>
          {row.items.map((item) => (
            <WorkLogRow
              key={item.id}
              label={item.label}
              expandedLabel={item.expandedLabel}
              preview={item.preview}
              iconKind={item.icon}
              live={item.live && live}
              failed={item.status === "failure"}
              expanded={item.expanded}
              onExpandedChange={item.canExpand ? () => onToggle("group", item.id) : undefined}
              copyText={item.copyText}
              style={{ marginBottom: space[1] }}
            >
              {item.canExpand ? <ToolDetail call={item.call} onOpenFile={onOpenFile} /> : undefined}
            </WorkLogRow>
          ))}
        </View>
      );
    case "agent-spawn":
      return (
        <AgentSpawnCard
          summary={row.summary}
          expanded={row.expanded}
          onToggle={() => onToggle("group", row.id)}
          style={{ marginBottom: space[3] }}
        />
      );
    case "changed-files":
      return (
        <ChangedFilesCard
          files={row.files}
          additions={row.additions}
          deletions={row.deletions}
          onOpenDiff={(path) => onOpenDiff(row.turnId, path)}
          style={{ marginBottom: space[4] }}
        />
      );
    case "turn-fold":
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: row.expanded }}
          onPress={() => onToggle("turn", row.turnId)}
          hitSlop={4}
          style={({ pressed }) => [
            styles.fold,
            {
              gap: space[2],
              marginBottom: space[1],
              paddingHorizontal: space[2],
              borderBottomColor: theme.colors.border,
              opacity: pressed ? theme.motion.pressedOpacity : 1,
            },
          ]}
        >
          <AppText variant="footnote" weight="medium" tone="muted" style={styles.tabular}>
            {row.label}
          </AppText>
          {/* T3 ThreadFeed.tsx:1410-1415: a 15pt chevron that rotates open over the disclosure duration. */}
          <DisclosureChevron
            expanded={row.expanded}
            collapsedDirection="right"
            size={15}
            color={theme.colors.iconMuted}
          />
        </Pressable>
      );
  }
}

/**
 * How far a turn-end line pulls up under a collapsed work row. The row's 28-pt box already leaves ~8.5 pt
 * below its 11-pt ink, so with the row's bottom margins and MessageMeta's own `space[1]` top margin on top, the line
 * sat 14 pt lower by ink than under assistant text. Cancelling those margins lets the two boxes meet: ink to ink is
 * then ≈ 17 pt, as after text. Any other row (text, an expanded tool's detail, cards) keeps the usual spacing.
 */
function workRowPullUp(row: FeedRow, space: Theme["space"]): number {
  switch (row.type) {
    case "work-log": {
      const last = row.items.at(-1);
      if (last === undefined || (last.canExpand && last.expanded)) return 0;
      // The group's margin, the last item's margin, MessageMeta's top margin (see the "work-log" branch above).
      return (row.grouped ? space[1] : space[2]) + space[1] + space[1];
    }
    case "work-toggle":
      return space[1] + space[1];
    default:
      return 0;
  }
}

/** A settled turn's time + copy under its last row when that row is not the turn's last assistant message. */
function TurnEndMeta({
  message,
  arrivedAt,
  after,
}: {
  readonly message: MessageRow;
  readonly arrivedAt: number | null;
  /** The row the line closes the turn under. */
  readonly after: FeedRow;
}) {
  const { space } = useTheme();
  const text = message.entry.kind === "assistant" ? message.entry.markdown : message.entry.text;
  return (
    <View style={{ marginTop: -workRowPullUp(after, space), marginBottom: space[5] }}>
      <MessageMeta text={text} at={entryTime(message.entry, arrivedAt)} align="start" />
    </View>
  );
}

/**
 * One feed row: T3's row grammar over OMP's transcript semantics. Rows whose source arrived moments ago fade
 * in when mounted; older rows (scrolled back into the render window, or loaded from a snapshot) appear at once.
 */
export const FeedItem = memo(function FeedItem(props: FeedItemProps) {
  // Decided once per mount: `entering` only runs when the row mounts.
  const [entering] = useState(() =>
    props.row.type === "thinking" ||
    (!props.replacesPending && props.arrivedAt !== null && Date.now() - props.arrivedAt < FRESH_MS)
      ? ROW_ENTERING
      : props.disclosing
        ? DISCLOSURE_ENTERING
        : undefined,
  );
  // Changes inside a row animate only after its first render, so remounting rows don't replay them.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
  }, []);
  // Work that follows the turn's last message (a cancelled question): the turn's time + copy close it here.
  const closes = props.turnEnd !== null && props.turnEnd.id !== props.row.id ? props.turnEnd : null;
  return (
    <Reanimated.View entering={entering} exiting={props.row.type === "thinking" ? THINKING_EXITING : undefined}>
      <FeedBody {...props} animate={mounted.current} />
      {closes ? <TurnEndMeta message={closes} arrivedAt={props.turnEndArrivedAt} after={props.row} /> : null}
    </Reanimated.View>
  );
});

const styles = StyleSheet.create({
  streaming: { flexDirection: "row", alignItems: "center", marginTop: 2 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  flush: { marginBottom: 0 },
  stopped: { marginTop: 2 },
  dimmed: { opacity: 0.6 },
  shrink: { flexShrink: 1 },
  errorLine: { flexDirection: "row", alignItems: "center", marginTop: 2 },
  divider: { flexDirection: "row", alignItems: "center" },
  dividerLabel: { flexDirection: "row", alignItems: "center", flexShrink: 0 },
  hairline: { height: StyleSheet.hairlineWidth, flex: 1 },
  fold: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabular: { fontVariant: ["tabular-nums"] },
  skillToggle: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start" },
  skillBody: { borderTopWidth: StyleSheet.hairlineWidth },
});
