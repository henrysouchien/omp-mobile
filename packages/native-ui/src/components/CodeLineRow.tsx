import { memo, type ReactNode } from "react";
import { StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";

import { useTheme } from "../ThemeProvider";
import type { HighlightToken } from "../markdown/highlight";
import type { Theme } from "../theme";
import { FONT_SCALE_CAPS } from "./AppText";
import { diffLineSegments } from "./diffSyntax";
import type { DiffRange } from "./ToolDetail/model";

/** Menlo advance at 12pt (0.602em); sizes the horizontal scroll extent. */
export const MONO_CHAR_WIDTH = 7.23;
/** Space after wrapped code text, so a wrapped row's text is `rowWidth - gutter - padding - this` wide. */
export const CODE_WRAP_END_PADDING = 8;

const NO_RANGES: readonly DiffRange[] = [];

/**
 * Code text scales with Dynamic Type up to the mono cap. Rows keep one fixed pitch per text size so a list of
 * them stays virtualized (`getItemLayout`) while the line box grows with the font.
 */
export function monoMetrics(theme: Theme, fontScale: number): { readonly pitch: number; readonly charWidth: number } {
  const scale = Math.min(fontScale, FONT_SCALE_CAPS.mono);
  return { pitch: Math.ceil(theme.codeSurface.lineHeight * scale), charWidth: MONO_CHAR_WIDTH * scale };
}

/** Row width that fits `maxChars` of code after `leadingWidth` (change bar) and the gutter, at least `minWidth`. */
export function codeContentWidth(
  maxChars: number,
  theme: Theme,
  minWidth: number,
  charWidth: number,
  leadingWidth = 0,
  gutterWidth: number = theme.codeSurface.gutterWidth,
): number {
  const { padding } = theme.codeSurface;
  return Math.max(minWidth, leadingWidth + gutterWidth + padding * 2 + Math.ceil(maxChars * charWidth));
}

export interface CodeLineRowProps {
  readonly text: string;
  /** Shiki tokens for `text`; ignored unless they spell it exactly. */
  readonly tokens?: readonly HighlightToken[];
  /** Word-diff ranges painted with `changedBackground`. */
  readonly ranges?: readonly DiffRange[];
  readonly changedBackground?: string;
  /** Gutter number; blank when absent. */
  readonly lineNumber?: number;
  readonly lineNumberColor: string;
  readonly gutterWidth: number;
  /** Line height at the current text size (`monoMetrics`); the row's height, or its minimum when wrapping. */
  readonly pitch: number;
  /** Content width so a row tint reaches the scroll extent; ignored when wrapping. */
  readonly width: number;
  readonly backgroundColor?: string;
  /** Drawn before the gutter (the diff change bar). */
  readonly leading?: ReactNode;
  /** Wrap long lines instead of clipping them to one line in a sideways-scrolling row. */
  readonly wrap?: boolean;
  /** Long-press selects the line's text. */
  readonly selectable?: boolean;
  /** The row's laid-out size (a wrapped row's real height; `CodeLinesView` corrects its estimate with it). */
  readonly onLayout?: (event: LayoutChangeEvent) => void;
  readonly accessibilityLabel: string;
}

/**
 * One line of a code surface (T3 review/source rows): right-aligned number gutter, then the line in mono 12/22
 * with Shiki colors and word-diff tints. Shared by `DiffView` and `CodeLinesView`.
 */
export const CodeLineRow = memo(function CodeLineRow({
  text,
  tokens,
  ranges = NO_RANGES,
  changedBackground,
  lineNumber,
  lineNumberColor,
  gutterWidth,
  pitch,
  width,
  backgroundColor = "transparent",
  leading,
  wrap = false,
  selectable = false,
  onLayout,
  accessibilityLabel,
}: CodeLineRowProps) {
  const theme = useTheme();
  const { colors, codeSurface: code, fonts } = theme;
  return (
    <View
      accessible
      accessibilityLabel={accessibilityLabel}
      onLayout={onLayout}
      style={[
        styles.row,
        wrap ? { minHeight: pitch, alignItems: "flex-start" } : { minWidth: width, height: pitch },
        { backgroundColor },
      ]}
    >
      {leading}
      <Text
        maxFontSizeMultiplier={FONT_SCALE_CAPS.mono}
        style={{
          width: gutterWidth,
          paddingRight: code.padding,
          textAlign: "right",
          fontFamily: fonts.mono,
          fontSize: code.lineNumberFontSize,
          lineHeight: code.lineHeight,
          color: lineNumberColor,
        }}
      >
        {lineNumber ?? ""}
      </Text>
      <Text
        numberOfLines={wrap ? undefined : 1}
        selectable={selectable}
        maxFontSizeMultiplier={FONT_SCALE_CAPS.mono}
        style={[
          { fontFamily: fonts.mono, fontSize: code.fontSize, lineHeight: code.lineHeight },
          { paddingLeft: code.padding, color: colors.codeFg },
          wrap ? styles.wrap : null,
        ]}
      >
        {diffLineSegments(text, ranges, tokens).map((segment, index) => {
          const italic = (segment.fontStyle & 1) === 1;
          const bold = (segment.fontStyle & 2) === 2;
          if (!segment.changed && segment.color === null && !italic && !bold) return segment.text;
          return (
            <Text
              key={index}
              style={{
                ...(segment.color ? { color: segment.color } : null),
                ...(italic ? { fontStyle: "italic" as const } : null),
                ...(bold ? { fontWeight: theme.fontWeights.bold } : null),
                ...(segment.changed && changedBackground ? { backgroundColor: changedBackground } : null),
              }}
            >
              {segment.text}
            </Text>
          );
        })}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  wrap: { flex: 1, minWidth: 0, paddingRight: CODE_WRAP_END_PADDING },
});
