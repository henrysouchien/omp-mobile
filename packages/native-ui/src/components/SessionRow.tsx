import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText, type TextTone } from "./AppText";
import { Divider } from "./Divider";
import { StatusPill, type StatusPillTone } from "./StatusPill";

export interface SessionRowStatus {
  readonly label: string;
  readonly tone: StatusPillTone;
}

/** Session activity rendered as a colored status word (T3 thread-list-v2 status labels). */
export type SessionActivity = "working" | "unresponsive" | "needs-input" | "failed" | "idle" | "offline";

/** Default status words; `idle` is empty because settled rows show their time instead (T3). */
export const SESSION_ACTIVITY_LABELS: Readonly<Record<SessionActivity, string>> = {
  working: "Working",
  unresponsive: "Not responding",
  "needs-input": "Needs input",
  failed: "Failed",
  idle: "",
  offline: "Offline",
};

const ACTIVITY_TONES: Readonly<Record<SessionActivity, TextTone>> = {
  working: "success",
  unresponsive: "warning",
  "needs-input": "warning",
  failed: "danger",
  idle: "muted",
  offline: "muted",
};

const DIMMED_OPACITY = 0.55;

export interface SessionRowProps {
  readonly title: string;
  /** Optional plain-text context under the title; muted and limited to two lines. */
  readonly summary?: string;
  /** Muted single line under the title: last prompt or cwd. */
  readonly subtitle?: string;
  /** Legacy muted line under the title; used when `subtitle` is absent. */
  readonly meta?: string;
  /** Top-right muted text, e.g. relative time ("4m"). A status word takes its place (T3). */
  readonly trailingMeta?: string;
  /**
   * Activity renders a colored sentence-case word top-right; the `{label, tone}` form keeps the
   * legacy pill after the body.
   */
  readonly status?: SessionActivity | SessionRowStatus;
  /** Overrides the activity word text (e.g. "Approval"). */
  readonly statusLabel?: string;
  /** Recedes the row body (offline / unreachable host). */
  readonly dimmed?: boolean;
  readonly leading?: ReactNode;
  /** Extra trailing content rendered at the row end. */
  readonly trailing?: ReactNode;
  readonly selected?: boolean;
  /** Hairline divider under the row; defaults to true. */
  readonly divider?: boolean;
  readonly onPress?: () => void;
  readonly onPressIn?: () => void;
  readonly onPressOut?: () => void;
  readonly onLongPress?: () => void;
  readonly accessibilityLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/** Quiet list row on canvas: no card, hairline divider, pressed opacity 0.7. */
export function SessionRow({
  title,
  summary,
  subtitle,
  meta,
  trailingMeta,
  status,
  statusLabel,
  dimmed = false,
  leading,
  trailing,
  selected = false,
  divider = true,
  onPress,
  onPressIn,
  onPressOut,
  onLongPress,
  accessibilityLabel,
  style,
}: SessionRowProps) {
  const theme = useTheme();
  const inset = theme.space[5];
  const activity = typeof status === "string" ? status : undefined;
  const pill = typeof status === "object" ? status : undefined;
  const statusWord = activity ? (statusLabel ?? SESSION_ACTIVITY_LABELS[activity]) : undefined;
  const topRight = statusWord || trailingMeta;
  const secondLine = subtitle ?? meta;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected, disabled: !onPress }}
        accessibilityLabel={
          accessibilityLabel ??
          [title, statusWord || pill?.label, summary ? `Last recap: ${summary}` : undefined, secondLine, trailingMeta].filter(Boolean).join(", ")
        }
        disabled={!onPress}
        onPress={onPress}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        onLongPress={onLongPress}
        style={({ pressed }) => [
          styles.row,
          {
            paddingHorizontal: inset,
            paddingVertical: theme.space[2.5],
            gap: theme.space[3],
            backgroundColor: selected ? theme.colors.rowSelected : "transparent",
            opacity: pressed ? theme.motion.pressedOpacity : 1,
          },
          style,
        ]}
      >
        {leading ? <View style={dimmed ? styles.dimmed : null}>{leading}</View> : null}
        <View style={[styles.body, dimmed ? styles.dimmed : null]}>
          <View style={[styles.titleLine, { gap: theme.space[2] }]}>
            <AppText variant="body" weight="medium" numberOfLines={1} style={styles.title}>
              {title}
            </AppText>
            {topRight ? (
              <AppText
                variant="caption"
                weight={statusWord ? "medium" : "regular"}
                tone={statusWord && activity ? ACTIVITY_TONES[activity] : "muted"}
                numberOfLines={1}
                style={styles.tabular}
              >
                {topRight}
              </AppText>
            ) : null}
          </View>
          {summary ? (
            <AppText variant="label" tone="muted" numberOfLines={2} style={{ marginTop: theme.space[1] }}>
              {summary}
            </AppText>
          ) : null}
          {secondLine ? (
            <AppText variant="label" tone="muted" numberOfLines={1} style={{ marginTop: 2 }}>
              {secondLine}
            </AppText>
          ) : null}
        </View>
        {pill ? <StatusPill label={pill.label} tone={pill.tone} size="compact" /> : null}
        {trailing}
      </Pressable>
      {divider ? <Divider inset={inset} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", minHeight: 44 },
  body: { flex: 1, minWidth: 0 },
  titleLine: { flexDirection: "row", alignItems: "baseline" },
  title: { flex: 1, minWidth: 0 },
  tabular: { fontVariant: ["tabular-nums"] },
  dimmed: { opacity: DIMMED_OPACITY },
});
