import { StyleSheet, View } from "react-native";

import type { QueuedPrompt } from "@omp-mobile/contracts";
import { AppText, StatusPill, useTheme } from "@omp-mobile/native-ui";

const KIND_LABEL: Record<QueuedPrompt["kind"], string> = { steer: "Steer", followUp: "Follow-up" };

/** Prompts OMP holds behind the current run, oldest first, as the host reports them. */
export function QueuedSection({ queued }: { readonly queued: readonly QueuedPrompt[] }) {
  const theme = useTheme();
  const { space } = theme;
  if (queued.length === 0) return null;
  return (
    <View accessibilityLabel={`${queued.length} queued`} style={{ gap: space[2], marginBottom: space[4] }}>
      <AppText variant="micro" weight="bold" tone="muted" style={styles.upper}>
        Queued
      </AppText>
      {queued.map((prompt) => (
        <View key={prompt.id} style={[styles.row, { gap: space[2] }]}>
          <StatusPill label={KIND_LABEL[prompt.kind]} tone="subtle" size="compact" />
          <AppText variant="footnote" tone="secondary" numberOfLines={2} style={styles.text}>
            {prompt.text}
          </AppText>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  upper: { textTransform: "uppercase", letterSpacing: 1.1 },
  row: { flexDirection: "row", alignItems: "flex-start" },
  text: { flex: 1, paddingTop: 1 },
});
