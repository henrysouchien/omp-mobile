import { useEffect, useState } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import Reanimated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { AppText, GlassSurface, useTheme } from "@omp-mobile/native-ui";

// T3 floating-working-control.tsx:38-39: the control fades in over 180ms and out over 120ms.
const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

/** T3 `formatWorkingDuration` (floating-working-control.tsx:422-440): `12s`, `3m 05s`, then h/m/s. */
function workingDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

/**
 * "Working for 12s" over the composer while OMP runs (T3 `FloatingWorkingControl`, floating-working-control.tsx:
 * 400-420). When OMP says what it is doing (tool intent, "Retrying (2/3)", "Compacting…") that verb replaces
 * "Working for", as in OMP's working line. It stays put when the reader scrolls away, and ticks once a second.
 */
export function WorkingPill({ startedAt, verb }: { readonly startedAt: number; readonly verb?: string }) {
  const theme = useTheme();
  const { colors, space } = theme;
  const { width } = useWindowDimensions();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const duration = workingDuration(now - startedAt);
  return (
    <Reanimated.View entering={ENTERING} exiting={EXITING} pointerEvents="none">
      <GlassSurface
        radius={999}
        fallbackColor={colors.surface}
        style={[styles.pill, { borderColor: colors.border, paddingHorizontal: space[3.5], maxWidth: width - 2 * space[6] }]}
      >
        <View
          accessible
          accessibilityLabel={verb ? `${verb} ${duration}` : `Working for ${duration}`}
          style={[styles.row, { gap: verb ? space[1.5] : 0 }]}
        >
          <AppText variant="label" weight="medium" numberOfLines={1} style={styles.shrink}>
            {verb ?? "Working for "}
          </AppText>
          <AppText variant="label" weight="medium" tone={verb ? "muted" : undefined} style={styles.tabular}>
            {duration}
          </AppText>
        </View>
      </GlassSurface>
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({
  pill: { height: 32, justifyContent: "center", borderWidth: 1 },
  row: { flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1 },
  tabular: { fontVariant: ["tabular-nums"] },
});
