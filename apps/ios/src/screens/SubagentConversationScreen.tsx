import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { subagentTranscriptKey } from "@omp-mobile/client-core";
import type { TranscriptEntry } from "@omp-mobile/contracts";
import { AppText, EmptyState, FONT_SCALE_CAPS, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { agentStatus, rootOwnsRoster, rosterAgentPath, subagentSourceNotice, subagentHistoryNotice, isPersistedTranscriptAppend, subagentEmptyTitle, subagentTranscriptAccess } from "../client/presentation";
import { useClientState } from "../client/useClientState";
import { ConversationFeed, ConversationFeedLatest, useConversationFeed } from "../conversation/ConversationFeed";
import type { ScreenProps } from "../navigation/types";
import { subagentDiffParams, subagentFileParams } from "../navigation/subjects";
import { HeaderIconButton } from "../ui/Buttons";

const EMPTY_TRANSCRIPT: TranscriptEntry[] = [];

/** A persisted child file is an independent read-only subject, never a main-host observation. */
export function SubagentConversationScreen({ route, navigation }: ScreenProps<"SubagentConversation">) {
  const { hostGeneration, target, label } = route.params;
  const key = subagentTranscriptKey(target);
  const client = useClient();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const observation = useClientState((state) => state.subagentObservations[key]);
  const parent = useClientState((state) => state.observations[hostGeneration]);
  const connection = useClientState((state) => state.connection);
  const access = subagentTranscriptAccess(connection);
  const snapshot = access.supported ? observation?.snapshot ?? null : null;
  const roster = rootOwnsRoster(target.root, parent?.host ?? null) && !parent?.stale ? parent!.agents : [];
  const agent = roster.find((candidate) => JSON.stringify(rosterAgentPath(candidate, roster)) === JSON.stringify(target.agentPath));
  const name = agent?.label ?? label;
  const execution = agent ? agentStatus(agent) : snapshot?.runState === "running" && !observation?.stale ? "running" : "unknown";
  const executionLabel = execution === "unknown" ? "Saved agent · Run state unknown" : execution;
  const notice = subagentSourceNotice(snapshot, observation?.stale ?? false, observation?.status ?? null);
  const live = snapshot !== null && !observation?.stale && observation?.status == null && snapshot.availability === "ready";

  // Retain this exact tuple across nested pushes, reconnects, and parent session switches.
  useEffect(() => {
    if (access.supported) return client.observeSubagentTranscript(target);
  }, [client, key, connection, access.supported]);
  const openDiff = useCallback((turnId: string, path?: string) => {
    navigation.navigate("Diff", subagentDiffParams(hostGeneration, target, turnId, path));
  }, [navigation, hostGeneration, key]);
  const sessionFile = snapshot?.sessionFile ?? null;
  const openFile = useCallback((path: string, line?: number) => {
    navigation.navigate("File", subagentFileParams(target, sessionFile, path, line));
  }, [navigation, target.root.cwd, sessionFile]);
  const transcript = snapshot?.transcript ?? EMPTY_TRANSCRIPT;
  const sourceView = useRef({ key, transcript, revision: 0 });
  if (sourceView.current.key !== key) sourceView.current = { key, transcript, revision: 0 };
  else if (sourceView.current.transcript !== transcript) {
    const revision = sourceView.current.revision + (isPersistedTranscriptAppend(sourceView.current.transcript, transcript) ? 0 : 1);
    sourceView.current = { key, transcript, revision };
  }
  // File rewrites can reuse mN ids: retire disclosure/fold state without affecting the main streaming feed.
  const feedSessionId = JSON.stringify([snapshot?.logicalSessionId ?? key, sourceView.current.revision]);
  const feed = useConversationFeed({
    transcript,
    logicalSessionId: feedSessionId,
    running: live && execution === "running", live,
    onOpenDiff: openDiff, onOpenFile: openFile,
  });

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => <View style={styles.header} accessible accessibilityRole="header" accessibilityLabel={`${name}, ${executionLabel}`}>
        <AppText variant="headline" weight="bold" numberOfLines={1} maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}>{name}</AppText>
        <AppText variant="caption" tone="muted" numberOfLines={1} maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}>{executionLabel}</AppText>
      </View>,
      headerRight: () => <HeaderIconButton symbol="list.bullet" accessibilityLabel="Show nested agents" onPress={() => navigation.push("Agents", { hostGeneration, root: target.root, agentPath: target.agentPath })} />,
    });
  }, [navigation, name, executionLabel, hostGeneration, key]);

  if (!access.supported) return <View style={[styles.flex, styles.center, { backgroundColor: theme.colors.canvas }]}>
    <EmptyState title={access.unsupported ? "Subagent conversations unavailable" : "Waiting for your Mac"}
      detail={access.message ?? "Reconnect to your Mac to open subagent conversations."} />
  </View>;

  return <View style={[styles.flex, { backgroundColor: theme.colors.canvas }]}>
    <ConversationFeed feed={feed} headerHeight={headerHeight}
      header={<View style={{ gap: theme.space[2], paddingBottom: theme.space[4] }}>
        {agent?.task ? <AppText variant="body" tone="muted">{agent.task}</AppText> : null}
        <AppText variant="caption" tone="muted">Updates after each message</AppText>
        <AppText variant="caption" tone="muted" accessibilityLiveRegion="polite">{notice}</AppText>
        {(snapshot?.truncatedBefore ?? 0) > 0 ? (
          <AppText variant="caption" tone="muted">{subagentHistoryNotice(snapshot!.truncatedBefore)}</AppText>
        ) : null}
      </View>}
      empty={<View style={styles.center}><EmptyState
        title={subagentEmptyTitle(snapshot, observation?.status ?? null)}
        detail={notice}
      /></View>}
      footer={<View style={{ height: insets.bottom + theme.space[6] }} />}
    />
    <View pointerEvents="box-none" style={[styles.latest, { bottom: insets.bottom + theme.space[3] }]}><ConversationFeedLatest feed={feed} /></View>
  </View>;
}

const styles = StyleSheet.create({
  flex: { flex: 1 }, center: { flex: 1, justifyContent: "center" }, header: { alignItems: "center", maxWidth: 240 },
  latest: { position: "absolute", left: 0, right: 0, alignItems: "center" },
});
