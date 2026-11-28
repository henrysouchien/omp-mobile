import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import type { ThemeColors } from "../theme";
import { AppText } from "./AppText";
import { SelectableText } from "./SelectableText";
import {
  CopiedBadge,
  DisclosureChevron,
  ShimmeringWorkContent,
  WORK_LOG_DETAIL_ENTER,
  WORK_LOG_DETAIL_EXIT,
  WORK_LOG_LAYOUT_TRANSITION,
  WorkIcon,
  useCopyFeedback,
} from "./WorkLogRow";

export type AgentSpawnTone = "working" | "completed" | "failed" | "stopped";

export interface AgentSpawnCardMember {
  readonly id: string;
  readonly title: string;
  /** Agent type (`task`, `scout`, …). */
  readonly agent: string;
  readonly status: string;
  readonly tone: AgentSpawnTone;
  /** Tools · tokens · duration · model. */
  readonly meta?: string;
  /** Most recent output lines, oldest first. */
  readonly recentOutput: readonly string[];
}

/** Structurally matches `AgentSpawnSummary` from the client-core feed presenter. */
export interface AgentSpawnCardSummary {
  readonly title: string;
  readonly status: string;
  readonly tone: AgentSpawnTone;
  readonly members: readonly AgentSpawnCardMember[];
}

/** T3 `AGENT_SPAWN_TONE_DOT_CLASS`: sky / emerald / rose / muted. */
const TONE_DOT: Record<AgentSpawnTone, keyof ThemeColors> = {
  working: "updateFg",
  completed: "successFg",
  failed: "errorFg",
  stopped: "textMuted",
};

/** Member output lines shown while expanded (T3 `numberOfLines={6}`). */
const RECENT_OUTPUT_LINES = 6;

export interface AgentSpawnCardProps {
  readonly summary: AgentSpawnCardSummary;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Long-press copy handler; defaults to expo-clipboard when installed. */
  readonly onCopy?: (text: string) => void | Promise<void>;
  readonly style?: StyleProp<ViewStyle>;
}

function spawnCopyText(summary: AgentSpawnCardSummary): string {
  const members = summary.members.map((member) => {
    const output = member.recentOutput.length > 0 ? `\n  ${member.recentOutput.join("\n  ")}` : "";
    return `${member.title} · ${member.status}${output}`;
  });
  return [`${summary.title} · ${summary.status}`, ...members].join("\n");
}

function ToneDot({ tone }: { readonly tone: AgentSpawnTone }) {
  const { colors } = useTheme();
  return <View style={[styles.dot, { backgroundColor: colors[TONE_DOT[tone]] }]} />;
}

/**
 * T3 `ThreadAgentSpawnCard` (thread-work-log.tsx:1006-1131): one batch of subagents as a card. The status
 * line updates in place as members report; expanding lists each member with its recent output.
 */
export const AgentSpawnCard = memo(function AgentSpawnCard({
  summary,
  expanded,
  onToggle,
  onCopy,
  style,
}: AgentSpawnCardProps) {
  const { colors, space, radii, layout, codeSurface } = useTheme();
  const { copied, copy } = useCopyFeedback(onCopy);
  const working = summary.tone === "working";
  const memberCount = summary.members.length;
  const canExpand = memberCount > 0;
  const hint = [
    canExpand
      ? `Double tap to ${expanded ? "hide" : "show"} ${memberCount} ${memberCount === 1 ? "subagent" : "subagents"}.`
      : null,
    copy ? "Long press to copy." : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Animated.View layout={WORK_LOG_LAYOUT_TRANSITION} style={[{ marginBottom: space[1] }, style]}>
      <Pressable
        accessibilityRole={canExpand ? "button" : undefined}
        accessibilityState={canExpand ? { expanded } : undefined}
        accessibilityLabel={`${summary.title}, ${summary.status}`}
        accessibilityHint={hint || undefined}
        hitSlop={4}
        onPress={canExpand ? onToggle : undefined}
        onLongPress={copy ? () => copy(spawnCopyText(summary)) : undefined}
        style={({ pressed }) => [
          {
            borderRadius: radii.xl,
            borderCurve: "continuous",
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.separator,
            backgroundColor: pressed ? colors.rowHover : colors.surface,
            paddingHorizontal: space[2.5],
            paddingVertical: space[2],
          },
        ]}
      >
        <View style={[styles.row, { gap: space[2] }]}>
          <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
            <WorkIcon kind="agent" color={colors.iconMuted} />
          </View>
          <View style={[styles.fill, { gap: space[0.5] }]}>
            <AppText variant="footnote" weight="medium" numberOfLines={1}>
              {summary.title}
            </AppText>
            <View style={[styles.row, { gap: space[1.5] }]}>
              <ToneDot tone={summary.tone} />
              {working ? (
                <ShimmeringWorkContent label={summary.status} compact showIcon={false} />
              ) : (
                <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.fill}>
                  {summary.status}
                </AppText>
              )}
            </View>
          </View>
          {copied ? <CopiedBadge /> : null}
          {canExpand ? <DisclosureChevron expanded={expanded} color={colors.chevron} /> : null}
        </View>
        {expanded && canExpand ? (
          <Animated.View
            entering={WORK_LOG_DETAIL_ENTER}
            exiting={WORK_LOG_DETAIL_EXIT}
            layout={WORK_LOG_LAYOUT_TRANSITION}
            style={{
              marginLeft: layout.iconSlot + space[2],
              marginTop: space[1.5],
              gap: space[2],
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderLeftColor: colors.border,
              paddingLeft: space[3],
            }}
          >
            {summary.members.map((member) => (
              <View key={member.id} style={{ gap: 1 }}>
                <View style={[styles.row, { gap: space[1.5] }]}>
                  <ToneDot tone={member.tone} />
                  <AppText variant="caption" numberOfLines={1} style={styles.fill}>
                    {member.title}
                  </AppText>
                  <AppText variant="micro" tone="muted" numberOfLines={1} style={styles.noShrink}>
                    {member.status}
                  </AppText>
                </View>
                <AppText variant="micro" tone="muted" numberOfLines={1} style={{ paddingLeft: space[3] }}>
                  {[member.agent, member.meta].filter(Boolean).join(" · ")}
                </AppText>
                {member.recentOutput.length > 0 ? (
                  <SelectableText
                    mono
                    variant="micro"
                    numberOfLines={RECENT_OUTPUT_LINES}
                    style={{ paddingLeft: space[3], color: colors.textMuted, lineHeight: codeSurface.blockLineHeight - 2 }}
                  >
                    {member.recentOutput.slice(-RECENT_OUTPUT_LINES).join("\n")}
                  </SelectableText>
                ) : null}
              </View>
            ))}
          </Animated.View>
        ) : null}
      </Pressable>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  fill: { flex: 1, minWidth: 0 },
  noShrink: { flexShrink: 0 },
  dot: { width: 5.25, height: 5.25, borderRadius: 999, flexShrink: 0 },
});
