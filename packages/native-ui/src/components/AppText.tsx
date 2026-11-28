import { Text, type TextProps } from "react-native";

import { useTheme } from "../ThemeProvider";
import type { FontWeightName, Theme, ThemeColors, TypeVariant } from "../theme";

export type TextTone =
  | "default"
  | "secondary"
  | "muted"
  | "primary"
  | "danger"
  | "warning"
  | "success"
  | "onPrimary";

const TONE_COLOR: Record<TextTone, keyof ThemeColors> = {
  default: "text",
  secondary: "textSecondary",
  muted: "textMuted",
  primary: "primaryText",
  danger: "errorFg",
  warning: "warningFg",
  success: "successFg",
  onPrimary: "primaryForeground",
};

export interface AppTextProps extends TextProps {
  /** Type-scale step; defaults to `body` (16/23). */
  readonly variant?: TypeVariant;
  readonly tone?: TextTone;
  readonly weight?: FontWeightName;
  /** Menlo / platform monospace. */
  readonly mono?: boolean;
}

/**
 * Dynamic Type caps (RN `maxFontSizeMultiplier`), applied per role so layouts sized in points stay
 * readable up to accessibility sizes without text outgrowing its row. T3 mobile sets no caps (it only
 * opts its brand title out of scaling), so these are ours: prose reaches ≈AX1 (1.64×), secondary
 * text ≈XXXL+, mono stops at 1.3× so code keeps its columns, and chrome that must fit a fixed bar
 * (navigation-bar titles, pills) stops at 1.2×. Selectable prose (`SelectableText`, UITextView) is not
 * capped: UITextView ignores `maxFontSizeMultiplier`.
 */
export const FONT_SCALE_CAPS = {
  prose: 1.6,
  secondary: 1.4,
  mono: 1.3,
  navTitle: 1.2,
  /** A title with a subtitle under it in the 44pt navigation bar: (23 + 16) × 1.1 ≤ 44. */
  navTitleTwoLine: 1.1,
  pill: 1.2,
} as const;

const VARIANT_SCALE_CAP: Record<TypeVariant, number> = {
  micro: FONT_SCALE_CAPS.secondary,
  caption: FONT_SCALE_CAPS.secondary,
  label: FONT_SCALE_CAPS.secondary,
  footnote: FONT_SCALE_CAPS.secondary,
  body: FONT_SCALE_CAPS.prose,
  headline: FONT_SCALE_CAPS.prose,
  title: FONT_SCALE_CAPS.secondary,
  largeTitle: FONT_SCALE_CAPS.secondary,
  display: FONT_SCALE_CAPS.secondary,
};

export function textStyleFor(
  theme: Theme,
  variant: TypeVariant,
  tone: TextTone,
  weight: FontWeightName,
  mono: boolean,
) {
  return {
    ...theme.type[variant],
    color: theme.colors[TONE_COLOR[tone]],
    fontFamily: mono ? theme.fonts.mono : theme.fonts.sans,
    fontWeight: theme.fontWeights[weight],
  };
}

/** RN Text with the theme font, foreground color, type scale, and Dynamic Type cap applied. */
export function AppText({
  variant = "body",
  tone = "default",
  weight = "regular",
  mono = false,
  maxFontSizeMultiplier,
  style,
  ...props
}: AppTextProps) {
  const theme = useTheme();
  return (
    <Text
      {...props}
      maxFontSizeMultiplier={maxFontSizeMultiplier ?? (mono ? FONT_SCALE_CAPS.mono : VARIANT_SCALE_CAP[variant])}
      style={[textStyleFor(theme, variant, tone, weight, mono), style]}
    />
  );
}
