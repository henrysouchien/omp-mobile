import { Pressable, StyleSheet } from "react-native";
import * as Haptics from "expo-haptics";
import Reanimated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { AppText, GlassSurface, Symbol, useTheme } from "@omp-mobile/native-ui";

const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

/**
 * "Latest" jump pill shown once the reader scrolls away from the end. Opaque surface with a border so it
 * stays legible over text; selection haptic on tap (T3 `ThreadDetailScreen.tsx:843-847`).
 */
export function LatestPill({ onPress }: { readonly onPress: () => void }) {
  const theme = useTheme();
  const { colors, space } = theme;
  return (
    <Reanimated.View entering={ENTERING} exiting={EXITING} pointerEvents="box-none" style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Jump to latest"
        hitSlop={6}
        onPress={() => {
          void Haptics.selectionAsync();
          onPress();
        }}
      >
        {({ pressed }) => (
          <GlassSurface
            radius={999}
            fallbackColor={colors.surface}
            style={[
              styles.pill,
              {
                borderColor: colors.border,
                borderWidth: 1,
                paddingHorizontal: space[3.5],
                gap: space[1.5],
                opacity: pressed ? theme.motion.pressedOpacity : 1,
              },
            ]}
          >
            <Symbol name="arrow.down" size={12} weight="semibold" tintColor={colors.icon} />
            <AppText variant="label" weight="bold">
              Latest
            </AppText>
          </GlassSurface>
        )}
      </Pressable>
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: "center" },
  pill: { height: 32, flexDirection: "row", alignItems: "center" },
});
