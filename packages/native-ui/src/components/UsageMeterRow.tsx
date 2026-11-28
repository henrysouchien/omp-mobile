import { StyleSheet, View } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText, type TextTone } from "./AppText";

export type UsageMeterTone = "neutral" | "ok" | "warning" | "exhausted";

export interface UsageMeterRowProps {
  readonly label: string;
  readonly valueText: string;
  readonly detailText?: string;
  readonly resetText?: string;
  /** Remaining capacity. Omit when no ratio was reported or can be derived. */
  readonly fillFraction?: number;
  readonly tone: UsageMeterTone;
  /** Includes status and the exact reset time, when reported. */
  readonly accessibilityLabel: string;
}

const valueTones: Record<UsageMeterTone, TextTone> = {
  neutral: "secondary",
  ok: "default",
  warning: "warning",
  exhausted: "danger",
};

/** Display only: callers own amount semantics, freshness and reset/countdown formatting. */
export function UsageMeterRow({
  label,
  valueText,
  detailText,
  resetText,
  fillFraction,
  tone,
  accessibilityLabel,
}: UsageMeterRowProps) {
  const { colors } = useTheme();
  const fill = fillFraction !== undefined && Number.isFinite(fillFraction)
    ? Math.max(0, Math.min(1, fillFraction)) : undefined;
  const color = tone === "exhausted" ? colors.errorFg
    : tone === "warning" ? colors.warningFg
      : tone === "neutral" ? colors.textMuted : colors.text;
  return (
    <View accessible accessibilityLabel={accessibilityLabel} style={styles.row}>
      <View style={styles.heading}>
        <AppText variant="footnote" style={styles.label}>{label}</AppText>
        <AppText variant="footnote" weight="medium" tone={valueTones[tone]} style={styles.value}>
          {valueText}
        </AppText>
      </View>
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        style={[styles.track, { backgroundColor: colors.border }]}
      >
        {fill !== undefined ? (
          <View style={[styles.fill, { width: `${fill * 100}%`, backgroundColor: color }]} />
        ) : null}
      </View>
      {detailText ? <AppText variant="caption" tone="secondary">{detailText}</AppText> : null}
      {resetText ? <AppText variant="caption" tone="secondary">{resetText}</AppText> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { gap: 6 },
  heading: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "baseline",
    justifyContent: "space-between",
    columnGap: 12,
    rowGap: 4,
  },
  label: { flexGrow: 1, flexShrink: 1, flexBasis: 120 },
  value: { flexShrink: 1, fontVariant: ["tabular-nums"] },
  track: { height: 6, borderRadius: 3, overflow: "hidden" },
  fill: { height: "100%", borderRadius: 3 },
});
