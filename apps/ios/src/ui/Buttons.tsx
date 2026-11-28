import { ActivityIndicator, Pressable, StyleSheet, type StyleProp, type ViewStyle } from "react-native";

import { AppText, FONT_SCALE_CAPS, Symbol, useTheme } from "@omp-mobile/native-ui";

export interface PillButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  /** `primary` is the one blue action on a screen; `secondary` is a quiet grouped fill; `destructive` tints the label. */
  readonly kind?: "primary" | "secondary" | "destructive";
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** Rounded-full text button, 44pt tall. */
export function PillButton({ label, onPress, kind = "primary", disabled = false, busy = false, style }: PillButtonProps) {
  const theme = useTheme();
  const { colors } = theme;
  const primary = kind === "primary";
  const inactive = disabled || busy;
  const fill = primary ? (disabled ? colors.grouped : colors.primary) : kind === "destructive" ? colors.errorSurface : colors.grouped;
  const textColor = primary ? (disabled ? colors.textMuted : colors.primaryForeground) : kind === "destructive" ? colors.errorFg : colors.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        {
          minHeight: theme.layout.hit,
          paddingHorizontal: theme.space[5],
          backgroundColor: fill,
          opacity: pressed ? theme.motion.pressedOpacity : 1,
        },
        style,
      ]}
    >
      {busy ? <ActivityIndicator color={textColor} /> : null}
      <AppText variant="footnote" weight="bold" style={{ color: textColor }}>
        {label}
      </AppText>
    </Pressable>
  );
}

export interface HeaderIconButtonProps {
  readonly symbol: string;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
  readonly tintColor?: string;
  readonly size?: number;
  readonly disabled?: boolean;
}

/** Monochrome SF Symbol in a 44pt hit target for navigation bars. */
export function HeaderIconButton({
  symbol,
  accessibilityLabel,
  onPress,
  tintColor,
  size = 18,
  disabled = false,
}: HeaderIconButtonProps) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => [
        styles.icon,
        { opacity: disabled ? 0.4 : pressed ? theme.motion.pressedOpacity : 1 },
      ]}
    >
      <Symbol name={symbol} size={size} weight="medium" tintColor={tintColor ?? theme.colors.icon} />
    </Pressable>
  );
}

/** Text action for navigation bars; `selected` uses the accent (a selected control). */
export function HeaderTextButton({
  label,
  onPress,
  selected = false,
  accessibilityLabel,
}: {
  readonly label: string;
  readonly onPress: () => void;
  readonly selected?: boolean;
  readonly accessibilityLabel?: string;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected }}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => [
        styles.text,
        {
          paddingHorizontal: theme.space[2.5],
          backgroundColor: selected ? theme.colors.updateSurface : "transparent",
          opacity: pressed ? theme.motion.pressedOpacity : 1,
        },
      ]}
    >
      <AppText
        variant="label"
        weight="bold"
        tone={selected ? "primary" : "default"}
        maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitle}
      >
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  icon: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  text: { height: 30, borderRadius: 999, alignItems: "center", justifyContent: "center" },
});
