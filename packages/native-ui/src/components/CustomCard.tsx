import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { Markdown } from "../markdown/Markdown";
import type { FileTarget } from "../markdown/model";
import { AppText } from "./AppText";
import { Symbol } from "./Symbol";
import { DisclosureChevron, WORK_LOG_LAYOUT_TRANSITION } from "./WorkLogRow";

export type CustomCardVariant = "framed" | "accent";

export interface CustomCardProps {
  /** OMP `customType` (or `hookMessage`), shown as the card's label. */
  readonly type: string;
  /** Markdown body. */
  readonly text: string;
  /** `accent`: OMP's headerless accent-bordered frame (`live-delegation`); the type is not shown. */
  readonly variant?: CustomCardVariant;
  /** Controlled clamp for long bodies; omit to always show the whole body. */
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  /** File chip tap in the body; without it chips are inert. */
  readonly onFilePress?: (target: FileTarget) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** Body lines shown before a long card clamps. */
const COLLAPSED_LINES = 12;

/**
 * OMP `CustomMessageComponent` (custom-message.ts, message-frame.ts): a rounded frame with the message type as a
 * label and the body as Markdown, for extension and hook messages with no designed card. Not a tool row: nothing
 * here is the model's work. Long bodies clamp to twelve lines until expanded.
 */
export const CustomCard = memo(function CustomCard({
  type,
  text,
  variant = "framed",
  expanded,
  onExpandedChange,
  onFilePress,
  style,
}: CustomCardProps) {
  const { colors, space, radii } = useTheme();
  const body = text.trim();
  const lines = body.split("\n");
  const canExpand = onExpandedChange !== undefined && expanded !== undefined && lines.length > COLLAPSED_LINES;
  const shown = canExpand && !expanded ? `${lines.slice(0, COLLAPSED_LINES).join("\n")}\n\n…` : body;
  const accent = variant === "accent";
  const hook = type === "hookMessage";

  return (
    <Animated.View layout={WORK_LOG_LAYOUT_TRANSITION} style={[{ marginBottom: space[3] }, style]}>
      <Pressable
        accessibilityRole={canExpand ? "button" : undefined}
        accessibilityLabel={accent ? undefined : type}
        accessibilityState={canExpand ? { expanded } : undefined}
        disabled={!canExpand}
        onPress={canExpand ? () => onExpandedChange(!expanded) : undefined}
        style={{
          borderRadius: radii.xl,
          borderCurve: "continuous",
          borderWidth: accent ? 1 : StyleSheet.hairlineWidth,
          borderColor: accent ? colors.primary : colors.border,
          backgroundColor: colors.surface,
          paddingHorizontal: space[3],
          paddingVertical: space[2.5],
          gap: space[1.5],
        }}
      >
        {accent ? null : (
          <View style={[styles.row, { gap: space[1.5] }]}>
            <Symbol
              name={hook ? "link" : "shippingbox"}
              size={12}
              tintColor={colors.iconMuted}
              fallbackGlyph={hook ? "⚓" : "▣"}
            />
            <AppText variant="caption" weight="medium" tone="muted" numberOfLines={1} style={styles.fill}>
              {type}
            </AppText>
            {canExpand ? <DisclosureChevron expanded={expanded} color={colors.chevron} /> : null}
          </View>
        )}
        {shown ? <Markdown source={shown} variant="assistant" onFilePress={onFilePress} /> : null}
      </Pressable>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  fill: { flex: 1, minWidth: 0 },
});
