import { useCallback, useLayoutEffect, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, View } from "react-native";

import type { SavedSessionSummary } from "@omp-mobile/contracts";
import { AppText, SectionLabel, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { describeOutcome, errorMessage, savedSessionTitle } from "../client/presentation";
import type { ScreenProps } from "../navigation/types";
import { SavedSessionRows, useSavedSessions } from "../sessions/SavedSessions";
import { HeaderTextButton } from "../ui/Buttons";

/**
 * Switches a live OMP host to another saved session of the same folder (OMP resumes it in the same
 * process). Sessions open in any host, including this one, are not listed.
 */
export function SwitchSessionScreen({ navigation, route }: ScreenProps<"SwitchSession">) {
  const { hostGeneration, cwd } = route.params;
  const theme = useTheme();
  const client = useClient();
  const saved = useSavedSessions(cwd);
  const [switching, setSwitching] = useState<string | null>(null);

  useLayoutEffect(() => {
    navigation.setOptions({
      gestureEnabled: !switching,
      headerRight: () =>
        switching ? null : <HeaderTextButton label="Cancel" onPress={() => navigation.goBack()} />,
    });
  }, [navigation, switching]);

  const switchTo = useCallback(
    async (session: SavedSessionSummary) => {
      const title = savedSessionTitle(session);
      setSwitching(title);
      try {
        const result = await client.omp.switchSession(hostGeneration, session.sessionFile);
        if (result.outcome === "rejected" || result.outcome === "unknown") {
          Alert.alert("Session not switched", describeOutcome("session-switch", result));
          saved.reload();
        } else {
          navigation.goBack();
        }
      } catch (cause) {
        Alert.alert("Session not switched", errorMessage(cause));
      } finally {
        setSwitching(null);
      }
    },
    [client, hostGeneration, navigation, saved],
  );

  const confirm = useCallback(
    (session: SavedSessionSummary) => {
      Alert.alert(
        `Switch to “${savedSessionTitle(session)}”?`,
        "OMP on the Mac leaves the current conversation (it stays saved) and resumes this one.",
        [
          { text: "Cancel", style: "cancel" },
          { text: "Switch", onPress: () => void switchTo(session) },
        ],
      );
    },
    [switchTo],
  );

  if (switching) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.canvas, gap: theme.space[3] }]}>
        <ActivityIndicator color={theme.colors.iconMuted} />
        <AppText variant="body" weight="medium">
          Switching session…
        </AppText>
        <AppText variant="footnote" tone="muted">
          {switching}
        </AppText>
      </View>
    );
  }

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.colors.canvas }}
      contentContainerStyle={{ paddingBottom: theme.space[8] }}
    >
      <AppText
        variant="caption"
        tone="muted"
        numberOfLines={1}
        style={{ paddingHorizontal: theme.space[5], paddingTop: theme.space[3] }}
      >
        {cwd}
      </AppText>
      <SectionLabel title="Saved sessions" />
      {/* Live sessions (this one, or one open in another OMP) are not switch targets: resuming them would fork the file. */}
      <SavedSessionRows
        state={{ ...saved, sessions: saved.sessions.filter((session) => !session.live) }}
        onPick={confirm}
        emptyText="No other saved sessions in this folder."
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24 },
});
