import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";

export interface EmptyStateProps {
  readonly title: string;
  readonly detail: string;
  /** Primary pill CTA; rendered when both label and handler are set. */
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  /** Custom action node; wins over `actionLabel`. */
  readonly action?: ReactNode;
  /** `plain` centers on canvas (default); `card` sits in a bordered surface. */
  readonly variant?: "plain" | "card";
  readonly style?: StyleProp<ViewStyle>;
}

/** Type-only empty state: no illustration. */
export function EmptyState({
  title,
  detail,
  actionLabel,
  onAction,
  action,
  variant = "plain",
  style,
}: EmptyStateProps) {
  const theme = useTheme();
  const card = variant === "card";
  const cta =
    action ??
    (actionLabel && onAction ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={actionLabel}
        onPress={onAction}
        style={({ pressed }) => [
          styles.cta,
          {
            backgroundColor: theme.colors.primary,
            paddingHorizontal: card ? theme.space[4] : theme.space[5],
            paddingVertical: card ? theme.space[2.5] : theme.space[3],
            opacity: pressed ? theme.motion.pressedOpacity : 1,
          },
        ]}
      >
        <AppText variant="footnote" weight="bold" tone="onPrimary">
          {actionLabel}
        </AppText>
      </Pressable>
    ) : null);

  return (
    <View
      style={[
        card
          ? {
              borderRadius: theme.radii.emptyCard,
              borderCurve: "continuous",
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface,
              padding: 20,
            }
          : { alignItems: "center", paddingHorizontal: theme.space[8], paddingVertical: theme.space[8] },
        style,
      ]}
    >
      <AppText
        accessibilityRole="header"
        variant={card ? "headline" : "title"}
        weight="bold"
        style={card ? null : styles.center}
      >
        {title}
      </AppText>
      <AppText
        variant={card ? "footnote" : "body"}
        tone="muted"
        style={[{ marginTop: theme.space[2] }, card ? null : styles.center]}
      >
        {detail}
      </AppText>
      {cta ? (
        <View style={{ marginTop: card ? theme.space[4] : theme.space[5], alignSelf: card ? "flex-start" : "center" }}>
          {cta}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: "center" },
  cta: { borderRadius: 999 },
});
