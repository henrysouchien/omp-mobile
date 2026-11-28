import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import type { ThemeColors } from "../theme";
import { AppText, FONT_SCALE_CAPS } from "./AppText";

export type StatusPillTone = "subtle" | "warning" | "danger" | "update" | "success";

const TONE_COLORS: Record<
  StatusPillTone,
  { readonly fill: keyof ThemeColors; readonly text: keyof ThemeColors }
> = {
  subtle: { fill: "grouped", text: "textMuted" },
  warning: { fill: "warningSurface", text: "warningFg" },
  danger: { fill: "errorSurface", text: "errorFg" },
  update: { fill: "updateSurface", text: "updateFg" },
  success: { fill: "successSurface", text: "successFg" },
};

export interface StatusPillProps {
  readonly label: string;
  readonly tone?: StatusPillTone;
  readonly size?: "default" | "compact";
  /** Tracked uppercase micro label (legacy stage style); sentence case by default. */
  readonly uppercase?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** Rounded-full, bold, borderless status label in sentence case; `uppercase` opts into a tracked stage label. */
export function StatusPill({
  label,
  tone = "subtle",
  size = "default",
  uppercase = false,
  style,
}: StatusPillProps) {
  const theme = useTheme();
  const colors = TONE_COLORS[tone];
  const compact = size === "compact";
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={label}
      style={[
        styles.pill,
        {
          backgroundColor: theme.colors[colors.fill],
          paddingHorizontal: compact ? theme.space[2.5] : theme.space[3],
          paddingVertical: compact ? theme.space[1] : theme.space[1.5],
        },
        style,
      ]}
    >
      <AppText
        variant={uppercase ? "micro" : compact ? "caption" : "label"}
        weight="bold"
        numberOfLines={1}
        maxFontSizeMultiplier={FONT_SCALE_CAPS.pill}
        style={[
          { color: theme.colors[colors.text] },
          uppercase ? styles.stage : null,
        ]}
      >
        {label}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { alignSelf: "flex-start", borderRadius: 999, flexDirection: "row", alignItems: "center" },
  stage: { textTransform: "uppercase", letterSpacing: 1.1 },
});
