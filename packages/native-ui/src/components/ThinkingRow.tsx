import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { ShimmeringWorkContent } from "./WorkLogRow";

export interface ThinkingRowProps {
  readonly label?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * T3 `ThreadThinkingRow` (thread-work-log.tsx:1133-1153): the turn's live slot while no tool row is
 * shimmering. Not expandable; the trace body belongs to the settled `ReasoningRow`.
 */
export function ThinkingRow({ label = "Thinking", style }: ThinkingRowProps) {
  const { layout, space } = useTheme();
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={label}
      style={[styles.row, { minHeight: layout.workRowMin, paddingHorizontal: space[0.5] }, style]}
    >
      <ShimmeringWorkContent label={label} iconKind="thought" />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
});
