import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { DisclosureChevron, ShimmeringWorkContent, WorkIcon, type WorkIconKind } from "./WorkLogRow";

export interface WorkGroupToggleProps {
  /** "Running ls…", "Read 3 files", "Ran 4 tools · edited 2 files", "Thinking". */
  readonly summary: string;
  readonly iconKind?: WorkIconKind;
  /** Tool calls (and thoughts) the toggle hides; drives the VoiceOver hint. */
  readonly hiddenCount: number;
  readonly expanded: boolean;
  /** The turn's live slot: the summary shimmers. */
  readonly shimmer?: boolean;
  readonly hasFailure?: boolean;
  readonly onToggle: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * T3 `ThreadWorkGroupToggle` (thread-work-log.tsx:917-997): the collapsed summary of a run of tool calls.
 * It shows no detail itself; expanding inserts the member rows below it.
 */
export const WorkGroupToggle = memo(function WorkGroupToggle({
  summary,
  iconKind = "tool",
  hiddenCount,
  expanded,
  shimmer = false,
  hasFailure = false,
  onToggle,
  style,
}: WorkGroupToggleProps) {
  const { colors, layout, space, radii } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={hasFailure ? `${summary}, tool call failed` : summary}
      accessibilityHint={`Double tap to ${expanded ? "hide" : "show"} ${hiddenCount} ${hiddenCount === 1 ? "step" : "steps"}.`}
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
        style,
      ]}
    >
      {shimmer ? (
        <ShimmeringWorkContent label={summary} iconKind={iconKind} />
      ) : (
        <>
          <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
            <WorkIcon kind={iconKind} color={hasFailure ? colors.errorFg : colors.iconMuted} />
          </View>
          <AppText variant="footnote" numberOfLines={1} style={[styles.label, { color: colors.textMuted }]}>
            {summary}
          </AppText>
        </>
      )}
      <DisclosureChevron expanded={expanded} color={colors.chevron} />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  label: { flex: 1, minWidth: 0 },
});
