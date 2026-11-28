import { useEffect, useRef } from "react";
import { Animated, StyleSheet, View } from "react-native";

import {
  AppText,
  StatusPill,
  Symbol,
  useReducedMotion,
  useTheme,
  type StatusPillProps,
} from "@omp-mobile/native-ui";

/** StatusPill whose label pulses while `live` (T3 "running" treatment; static under Reduce Motion). */
export function LiveStatusPill({ live, ...pill }: StatusPillProps & { readonly live: boolean }) {
  const theme = useTheme();
  const reducedMotion = useReducedMotion();
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!live || reducedMotion) {
      opacity.setValue(1);
      return;
    }
    const half = theme.motion.statusPulse / 2;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: theme.motion.statusPulseMinOpacity, duration: half, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 1, duration: half, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [live, reducedMotion, opacity, theme.motion.statusPulse, theme.motion.statusPulseMinOpacity]);
  return (
    <Animated.View style={{ opacity }}>
      <StatusPill {...pill} />
    </Animated.View>
  );
}

/** Thin full-width warning strip (stale observation, reconnecting). */
export function WarningBanner({ text }: { readonly text: string }) {
  const theme = useTheme();
  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.banner,
        {
          backgroundColor: theme.colors.warningSurface,
          paddingHorizontal: theme.layout.gutterPhone + 8,
          paddingVertical: theme.space[1.5],
          gap: theme.space[1.5],
        },
      ]}
    >
      <Symbol name="exclamationmark.triangle" size={12} weight="semibold" tintColor={theme.colors.warningFg} />
      <AppText variant="caption" weight="medium" tone="warning" numberOfLines={2} style={styles.bannerText}>
        {text}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { flexDirection: "row", alignItems: "center" },
  bannerText: { flexShrink: 1 },
});
