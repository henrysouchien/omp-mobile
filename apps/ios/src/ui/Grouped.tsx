import { Children, Fragment, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { AppText, Divider, useTheme } from "@omp-mobile/native-ui";

/** Settings group: filled grouped card (r=24, continuous), hairline dividers between rows. */
export function GroupedCard({ children, style }: { readonly children: ReactNode; readonly style?: StyleProp<ViewStyle> }) {
  const theme = useTheme();
  const rows = Children.toArray(children).filter(Boolean);
  return (
    <View
      style={[
        {
          marginHorizontal: theme.layout.gutterPhone,
          borderRadius: theme.radii.groupedCard,
          borderCurve: "continuous",
          backgroundColor: theme.colors.grouped,
          overflow: "hidden",
        },
        style,
      ]}
    >
      {rows.map((row, index) => (
        <Fragment key={index}>
          {index > 0 ? <Divider inset={theme.space[5]} color={theme.colors.border} /> : null}
          {row}
        </Fragment>
      ))}
    </View>
  );
}

export interface GroupedRowProps {
  readonly title: string;
  /** Trailing value text (muted) or a custom node. */
  readonly value?: string;
  readonly trailing?: ReactNode;
  readonly detail?: string;
  readonly mono?: boolean;
  readonly destructive?: boolean;
  readonly onPress?: () => void;
}

/** One row inside a GroupedCard. */
export function GroupedRow({ title, value, trailing, detail, mono = false, destructive = false, onPress }: GroupedRowProps) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole={onPress ? "button" : "text"}
      accessibilityLabel={[title, value, detail].filter(Boolean).join(", ")}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          minHeight: theme.layout.hit + 8,
          paddingHorizontal: theme.space[5],
          paddingVertical: theme.space[3],
          gap: theme.space[3],
          opacity: pressed ? theme.motion.pressedOpacity : 1,
        },
      ]}
    >
      <View style={styles.rowBody}>
        <AppText variant="body" weight="medium" tone={destructive ? "danger" : "default"}>
          {title}
        </AppText>
        {detail ? (
          <AppText variant="label" tone="muted" style={{ marginTop: 2 }}>
            {detail}
          </AppText>
        ) : null}
      </View>
      {value ? (
        <AppText variant="footnote" tone="muted" mono={mono} numberOfLines={1} selectable style={styles.value}>
          {value}
        </AppText>
      ) : null}
      {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  rowBody: { flex: 1, minWidth: 0 },
  value: { flexShrink: 1, maxWidth: "65%", textAlign: "right" },
  trailing: { alignItems: "flex-end", justifyContent: "center" },
});
