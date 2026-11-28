import { memo, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { Markdown, type FileTarget } from "../markdown";
import { AppText } from "./AppText";
import {
  DisclosureChevron,
  WORK_DETAIL_INSET,
  WORK_LOG_DETAIL_ENTER,
  WORK_LOG_DETAIL_EXIT,
  WORK_LOG_LAYOUT_TRANSITION,
  WorkIcon,
} from "./WorkLogRow";

/** T3 `max-h-80` trace pane (80 × 3.5pt). */
const REASONING_MAX_HEIGHT = 280;

export interface ReasoningRowProps {
  /** `Thought` or `Thought (×N)`. */
  readonly label: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Trace Markdown; several traces render in order. Mounted only while expanded. */
  readonly text: string | readonly string[];
  /** Body renderer override; defaults to the package `Markdown`. */
  readonly renderMarkdown?: (source: string) => ReactNode;
  /** File chip tap in the default renderer; without it chips are inert. */
  readonly onFilePress?: (target: FileTarget) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * T3 `ThreadReasoningRow` (thread-work-log.tsx:1155-1232): a settled thinking trace, collapsed by default
 * because reasoning is context for the answer, not the answer. Expansion is owned by the feed.
 */
export const ReasoningRow = memo(function ReasoningRow({
  label,
  expanded,
  onToggle,
  text,
  renderMarkdown,
  onFilePress,
  style,
}: ReasoningRowProps) {
  const { colors, layout, space, radii } = useTheme();
  const sources = typeof text === "string" ? [text] : text;
  return (
    <View style={[{ paddingBottom: expanded ? space[1.5] : 0 }, style]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={label}
        accessibilityHint={`Double tap to ${expanded ? "hide" : "show"} the thinking trace.`}
        hitSlop={4}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.row,
          {
            minHeight: layout.workRowMin,
            gap: space[1.5],
            paddingHorizontal: space[0.5],
            borderRadius: radii.sm,
            backgroundColor: pressed ? colors.rowHover : "transparent",
          },
        ]}
      >
        <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
          <WorkIcon kind="thought" color={colors.iconMuted} />
        </View>
        <AppText variant="footnote" numberOfLines={1} style={[styles.label, { color: colors.textMuted }]}>
          {label}
        </AppText>
        <DisclosureChevron expanded={expanded} collapsedDirection="right" color={colors.chevron} />
      </Pressable>
      {expanded ? (
        <Animated.View
          entering={WORK_LOG_DETAIL_ENTER}
          exiting={WORK_LOG_DETAIL_EXIT}
          layout={WORK_LOG_LAYOUT_TRANSITION}
          style={{
            marginLeft: WORK_DETAIL_INSET,
            marginTop: space[1],
            borderRadius: radii.xl,
            borderCurve: "continuous",
            backgroundColor: colors.subtle,
            paddingHorizontal: space[3],
            paddingVertical: space[2],
          }}
        >
          <ScrollView nestedScrollEnabled directionalLockEnabled style={{ maxHeight: REASONING_MAX_HEIGHT }}>
            <View style={{ gap: space[3] }}>
              {sources.map((source, index) =>
                renderMarkdown ? (
                  <View key={index}>{renderMarkdown(source)}</View>
                ) : (
                  <Markdown key={index} source={source} onFilePress={onFilePress} />
                ),
              )}
            </View>
          </ScrollView>
        </Animated.View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  label: { flex: 1, minWidth: 0 },
});
