import { Pressable, StyleSheet, View } from "react-native";
import Reanimated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";

import { AppText, GlassSurface, useTheme } from "@omp-mobile/native-ui";

import { WarningBanner } from "../ui/Status";

/** T3 `floating-working-control.tsx:38-49`: the control fades in over 180ms and out over 120ms… */
const BANNER_ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
const BANNER_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);
/** …and a changed label waits for the old one to be mostly gone before it shows. */
const LINE_ENTERING = FadeIn.duration(160).delay(80).reduceMotion(ReduceMotion.System);
const LINE_EXITING = FadeOut.duration(100).reduceMotion(ReduceMotion.System);

/**
 * The one offline/stale notice above the composer. `onRetry` adds "Retry now", which restarts the
 * connection instead of waiting out the reconnect backoff.
 */
export function ConnectionBanner({ text, onRetry }: { readonly text: string; readonly onRetry?: () => void }) {
  const theme = useTheme();
  return (
    <Reanimated.View
      entering={BANNER_ENTERING}
      exiting={BANNER_EXITING}
      style={[styles.banner, { backgroundColor: theme.colors.warningSurface }]}
    >
      <View style={styles.text}>
        <WarningBanner text={text} />
      </View>
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Retry connecting now"
          hitSlop={{ top: 8, bottom: 8 }}
          onPress={onRetry}
          style={({ pressed }) => ({
            paddingHorizontal: theme.layout.gutterPhone + 8,
            paddingVertical: theme.space[1.5],
            opacity: pressed ? theme.motion.pressedOpacity : 1,
          })}
        >
          <AppText variant="caption" weight="bold" tone="warning">
            Retry now
          </AppText>
        </Pressable>
      ) : null}
    </Reanimated.View>
  );
}

/**
 * Muted note above the composer ("Accepted by OMP", why Send is disabled). Up to two lines, so a refusal's reason
 * or OMP's own error text is not cut. Key it by `text` at the call site so a changed note cross-fades, and
 * float it above the dock rather than inside it, so it coming and going never resizes the dock. It floats
 * over the transcript, so it sits on the Working/Latest pills' capsule surface to stay legible over any row.
 */
export function StatusLine({ text }: { readonly text: string }) {
  const theme = useTheme();
  const { colors, space } = theme;
  return (
    <Reanimated.View
      entering={LINE_ENTERING}
      exiting={LINE_EXITING}
      style={[styles.line, { paddingHorizontal: theme.layout.gutterPhone, paddingBottom: space[2] }]}
    >
      <GlassSurface
        radius={999}
        fallbackColor={colors.surface}
        style={[
          styles.capsule,
          { borderColor: colors.border, paddingHorizontal: space[3.5], paddingVertical: space[1.5] },
        ]}
      >
        <AppText variant="caption" tone="muted" numberOfLines={2} accessibilityLiveRegion="polite">
          {text}
        </AppText>
      </GlassSurface>
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({
  banner: { flexDirection: "row", alignItems: "center" },
  text: { flex: 1 },
  line: { alignItems: "center" },
  capsule: { minHeight: 32, justifyContent: "center", borderWidth: 1 },
});
