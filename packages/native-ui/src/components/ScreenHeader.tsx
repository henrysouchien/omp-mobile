import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";

export interface ScreenHeaderProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly left?: ReactNode;
  readonly right?: ReactNode;
  /** Safe-area top inset supplied by the app. */
  readonly topInset?: number;
  readonly titleAlign?: "center" | "leading";
  /** Hairline bottom border; off by default ("no heavy bar"). */
  readonly bordered?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** Translucent-canvas header, 52pt bar, 18 bold title with -0.4 tracking. */
export function ScreenHeader({
  title,
  subtitle,
  left,
  right,
  topInset = 0,
  titleAlign = "center",
  bordered = false,
  style,
}: ScreenHeaderProps) {
  const theme = useTheme();
  const centered = titleAlign === "center";
  return (
    <View
      style={[
        {
          backgroundColor: theme.colors.header,
          paddingTop: topInset,
          borderBottomWidth: bordered ? StyleSheet.hairlineWidth : 0,
          borderBottomColor: theme.colors.border,
        },
        style,
      ]}
    >
      <View
        style={[
          styles.bar,
          { minHeight: theme.layout.topbar, paddingHorizontal: theme.space[2], gap: theme.space[1] },
        ]}
      >
        <View style={[styles.slot, centered ? styles.slotCentered : null]}>{left}</View>
        <View style={[styles.titleBox, { alignItems: centered ? "center" : "flex-start" }]}>
          <AppText accessibilityRole="header" variant="headline" weight="bold" numberOfLines={1} style={styles.title}>
            {title}
          </AppText>
          {subtitle ? (
            <AppText variant="caption" tone="muted" numberOfLines={1}>
              {subtitle}
            </AppText>
          ) : null}
        </View>
        <View style={[styles.slot, styles.slotEnd, centered ? styles.slotCentered : null]}>{right}</View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: "row", alignItems: "center" },
  slot: { minWidth: 44, flexDirection: "row", alignItems: "center" },
  // Equal-width slots keep a centered title optically centered.
  slotCentered: { flexBasis: 88, flexGrow: 0, flexShrink: 0 },
  slotEnd: { justifyContent: "flex-end" },
  titleBox: { flex: 1, minWidth: 0 },
  title: { letterSpacing: -0.4 },
});
