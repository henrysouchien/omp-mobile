import { memo } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import type { ThemeColors } from "../theme";
import { AppText, type TextTone } from "./AppText";
import { Symbol } from "./Symbol";

export type NoticeLevel = "info" | "warning" | "error";

export interface NoticeRowProps {
  readonly level: NoticeLevel;
  readonly text: string;
  /** Who raised it (extension, subsystem); shown dim before the text. */
  readonly source?: string;
  /** Unchecked lines under the text (todo reminder: the incomplete todos). */
  readonly items?: readonly string[];
  readonly style?: StyleProp<ViewStyle>;
}

const LEVEL: Record<
  NoticeLevel,
  { readonly fill: keyof ThemeColors; readonly fg: keyof ThemeColors; readonly tone: TextTone; readonly icon: string; readonly glyph: string }
> = {
  info: { fill: "grouped", fg: "iconMuted", tone: "secondary", icon: "info.circle", glyph: "i" },
  warning: { fill: "warningSurface", fg: "warningFg", tone: "warning", icon: "exclamationmark.triangle", glyph: "!" },
  error: { fill: "errorSurface", fg: "errorFg", tone: "danger", icon: "xmark.octagon", glyph: "×" },
};

/**
 * OMP's `showError` / `showWarning` / `showStatus` lines and the todo reminder box as one thin T3 banner:
 * level-tinted fill, glyph, one caption. Not a code card, and not part of the model's conversation.
 */
export const NoticeRow = memo(function NoticeRow({ level, text, source, items, style }: NoticeRowProps) {
  const { colors, space, radii } = useTheme();
  const look = LEVEL[level];
  const prefix = level === "error" ? "Error" : level === "warning" ? "Warning" : "Notice";
  return (
    <View
      accessible
      accessibilityRole={level === "info" ? "text" : "alert"}
      accessibilityLabel={[`${prefix}:`, source, text, ...(items ?? [])].filter(Boolean).join(" ")}
      style={[
        {
          backgroundColor: colors[look.fill],
          borderRadius: radii.md,
          borderCurve: "continuous",
          paddingHorizontal: space[2.5],
          paddingVertical: space[1.5],
          marginBottom: space[2],
          gap: space[1],
        },
        style,
      ]}
    >
      <View style={[styles.row, { gap: space[1.5] }]}>
        <Symbol name={look.icon} size={12} tintColor={colors[look.fg]} fallbackGlyph={look.glyph} style={styles.glyph} />
        <AppText variant="caption" tone={look.tone} style={styles.fill}>
          {source ? <AppText variant="caption" tone="muted">{`${source} · `}</AppText> : null}
          {text}
        </AppText>
      </View>
      {items && items.length > 0 ? (
        <View style={{ gap: 2, paddingLeft: 12 + space[1.5] }}>
          {items.map((item, index) => (
            <AppText key={index} variant="caption" tone="secondary" style={styles.item}>
              {`☐ ${item}`}
            </AppText>
          ))}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "flex-start" },
  fill: { flex: 1, minWidth: 0 },
  glyph: { marginTop: 2 },
  item: { fontStyle: "italic" },
});
