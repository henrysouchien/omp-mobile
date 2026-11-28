import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../../ThemeProvider";
import type { ThemeColors } from "../../theme";
import { AppText } from "../AppText";
import { SelectableText } from "../SelectableText";
import { Symbol } from "../Symbol";
import { headLines, tailLines } from "./model";

/** Lines a detail pane shows before eliding (the pane itself scrolls; copy still gets everything). */
export const DETAIL_LINE_BUDGET = 60;

export function DetailSection({
  title,
  trailing,
  children,
}: {
  readonly title?: string;
  readonly trailing?: ReactNode;
  readonly children: ReactNode;
}) {
  const { space } = useTheme();
  return (
    <View style={{ gap: space[1] }}>
      {title !== undefined || trailing !== undefined ? (
        <View style={[styles.row, { gap: space[2] }]}>
          {title !== undefined ? (
            <AppText variant="micro" weight="medium" tone="muted" numberOfLines={1} style={styles.fill}>
              {title}
            </AppText>
          ) : (
            <View style={styles.fill} />
          )}
          {trailing}
        </View>
      ) : null}
      {children}
    </View>
  );
}

export interface MonoBlockProps {
  readonly text: string;
  /** `head` keeps the first lines (file previews); `tail` keeps the newest (command output). */
  readonly keep?: "head" | "tail";
  readonly budget?: number;
  /** Draws a line-number gutter starting here. */
  readonly startLine?: number;
  /** Filled code surface (commands, cells) vs bare text on the pane (output). */
  readonly filled?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** Selectable mono text at the dense code size, elided to a line budget with a count of what was cut. */
export function MonoBlock({ text, keep = "head", budget = DETAIL_LINE_BUDGET, startLine, filled = false, style }: MonoBlockProps) {
  const { colors, space, radii, codeSurface, fonts } = useTheme();
  const shown = keep === "tail" ? tailLines(text, budget) : headLines(text, budget);
  const mono = { lineHeight: codeSurface.blockLineHeight, color: filled ? colors.codeFg : colors.textMuted };
  const elided =
    shown.hidden > 0 ? (
      <AppText variant="micro" tone="muted">
        {keep === "tail" ? `… ${shown.hidden} earlier lines` : `… ${shown.hidden} more lines`}
      </AppText>
    ) : null;
  const firstLine = (startLine ?? 1) + (keep === "tail" ? shown.hidden : 0);
  return (
    <View
      style={[
        filled
          ? {
              backgroundColor: colors.codeBg,
              borderRadius: radii.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: colors.separator,
              paddingHorizontal: space[2.5],
              paddingVertical: space[1.5],
            }
          : null,
        { gap: space[0.5] },
        style,
      ]}
    >
      {keep === "tail" ? elided : null}
      {startLine === undefined ? (
        <SelectableText mono variant="caption" style={mono}>
          {shown.text}
        </SelectableText>
      ) : (
        shown.text.split("\n").map((line, index) => (
          <View key={index} style={styles.row}>
            <AppText
              style={{
                width: codeSurface.gutterWidth - space[3],
                fontFamily: fonts.mono,
                fontSize: codeSurface.lineNumberFontSize,
                lineHeight: codeSurface.blockLineHeight,
                color: colors.placeholder,
                textAlign: "right",
                marginRight: space[2],
              }}
            >
              {firstLine + index}
            </AppText>
            <SelectableText mono variant="caption" style={[styles.fill, mono]}>
              {line.length > 0 ? line : " "}
            </SelectableText>
          </View>
        ))
      )}
      {keep === "head" ? elided : null}
    </View>
  );
}

export type NoticeTone = "muted" | "warning" | "danger" | "success";

const NOTICE_COLORS: Record<NoticeTone, { readonly fg: keyof ThemeColors; readonly icon: string; readonly glyph: string }> = {
  muted: { fg: "textMuted", icon: "info.circle", glyph: "i" },
  warning: { fg: "warningFg", icon: "exclamationmark.triangle", glyph: "!" },
  danger: { fg: "errorFg", icon: "xmark.octagon", glyph: "×" },
  success: { fg: "successFg", icon: "checkmark.circle", glyph: "✓" },
};

export function Notice({ tone = "muted", children }: { readonly tone?: NoticeTone; readonly children: string }) {
  const { colors, space } = useTheme();
  const color = colors[NOTICE_COLORS[tone].fg];
  return (
    <View style={[styles.row, { gap: space[1.5], alignItems: "flex-start" }]}>
      <Symbol name={NOTICE_COLORS[tone].icon} size={12} tintColor={color} fallbackGlyph={NOTICE_COLORS[tone].glyph} style={{ marginTop: 2 }} />
      <AppText variant="caption" style={[styles.fill, { color }]}>
        {children}
      </AppText>
    </View>
  );
}

/** Small inline fact: `exit 1`, `2.3s`, `12 lines`. */
export function Fact({ tone = "muted", children }: { readonly tone?: NoticeTone; readonly children: string }) {
  const { colors } = useTheme();
  return (
    <AppText variant="micro" mono style={{ color: colors[NOTICE_COLORS[tone].fg] }}>
      {children}
    </AppText>
  );
}

export function FactRow({ children }: { readonly children: ReactNode }) {
  const { space } = useTheme();
  return <View style={[styles.row, styles.wrap, { gap: space[2] }]}>{children}</View>;
}

export const detailStyles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  fill: { flex: 1, minWidth: 0 },
});
const styles = { ...detailStyles, wrap: { flexWrap: "wrap" as const } };
