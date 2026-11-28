import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";

export interface SectionLabelProps {
  /** Sentence case ("Recent sessions"); rendered as written, never uppercased. */
  readonly title: string;
  /** Right-aligned accessory, e.g. a count or a quiet "See all" button. */
  readonly trailing?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

/** Muted 13pt sentence-case list section header, inset to match SessionRow content. */
export function SectionLabel({ title, trailing, style }: SectionLabelProps) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.row,
        {
          paddingHorizontal: theme.space[5],
          paddingTop: theme.space[4],
          paddingBottom: theme.space[1.5],
          gap: theme.space[2],
        },
        style,
      ]}
    >
      <AppText
        variant="label"
        weight="medium"
        tone="muted"
        numberOfLines={1}
        accessibilityRole="header"
        style={styles.title}
      >
        {title}
      </AppText>
      {trailing}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  title: { flex: 1, minWidth: 0 },
});
