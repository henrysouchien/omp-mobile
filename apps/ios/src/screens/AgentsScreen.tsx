import { useEffect, useMemo } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { AppText, EmptyState, SessionRow, Symbol, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { agentActivity, agentKindLabel, agentStatus, agentStatusBadge, agentTranscriptRows, transcriptRoster, subagentTranscriptAccess } from "../client/presentation";
import { useClientState } from "../client/useClientState";
import { useSubagentDirectory } from "../client/useSubagentDirectory";
import type { ScreenProps } from "../navigation/types";
import { LiveStatusPill } from "../ui/Status";

const INDENT = 16;
const MAX_INDENT_DEPTH = 4;

/** Live roster joined with the captured root's recursively discovered saved children. */
export function AgentsScreen({ route, navigation }: ScreenProps<"Agents">) {
  const { hostGeneration, root, agentPath } = route.params;
  const theme = useTheme();
  const client = useClient();
  const observation = useClientState((state) => state.observations[hostGeneration]);
  const connection = useClientState((state) => state.connection);
  const access = subagentTranscriptAccess(connection);
  const agents = transcriptRoster(root, observation);
  const directory = useSubagentDirectory(root, agents);
  const rows = useMemo(() => agentTranscriptRows(agents, directory.transcripts, agentPath), [agents, directory.transcripts, agentPath]);

  // Keep the parent observation mounted; a switched host may not donate its roster to this frozen root.
  useEffect(() => client.observe(hostGeneration), [client, hostGeneration]);

  return <FlatList
    data={rows} keyExtractor={(row) => row.key} contentInsetAdjustmentBehavior="automatic"
    style={{ backgroundColor: theme.colors.canvas }}
    contentContainerStyle={rows.length === 0 ? styles.grow : { paddingTop: theme.space[2], paddingBottom: theme.space[8] }}
    refreshing={directory.loading} onRefresh={directory.refresh}
    renderItem={({ item, index }) => {
      const { agent, descriptor, depth } = item;
      const status = agent ? agentStatus(agent) : null;
      const badge = status ? agentStatusBadge(status) : null;
      const indent = Math.min(depth, MAX_INDENT_DEPTH) * INDENT;
      const name = agent?.label ?? descriptor?.agentId ?? agent!.agentId;
      const saved = descriptor ? descriptor.availability === "ready" ? "Saved conversation" : descriptor.availability === "pending" ? "Waiting for saved messages" : "Transcript unavailable" : null;
      const meta = [agent ? agentKindLabel(agent) : "Saved agent", agent?.model, agent ? agentActivity(agent) : null, saved].filter(Boolean).join(" · ");
      const isRoot = agent?.role === "root" || agent?.kind === "main";
      const eligible = access.supported && descriptor !== null && agent?.kind !== "advisor";
      return <SessionRow title={name} meta={meta} divider={index < rows.length - 1}
        leading={depth > 0 ? <View style={[styles.branch, { marginLeft: indent - INDENT, width: INDENT, borderColor: theme.colors.border }]} /> : null}
        trailing={<View style={[styles.trailing, { gap: theme.space[2] }]}>
          {badge ? <LiveStatusPill live={status === "running"} label={badge.label} tone={badge.tone} size="compact" /> : null}
          {eligible || isRoot ? <Symbol name="chevron.right" size={12} tintColor={theme.colors.iconMuted} /> : null}
        </View>}
        onPress={isRoot ? () => navigation.navigate("Conversation", { hostGeneration }) : eligible ? () => navigation.push("SubagentConversation", { hostGeneration, target: descriptor.target, label: name }) : undefined}
        accessibilityLabel={`${name}, ${meta}${depth > 0 ? `, level ${depth}` : ""}${badge ? `, ${badge.label}` : ""}`}
      />;
    }}
    ListFooterComponent={access.message && rows.length > 0 ? <AppText variant="caption" tone="muted" style={{ padding: theme.space[5] }}>{access.message}</AppText> : directory.error ? <AppText variant="caption" tone="muted" style={{ padding: theme.space[5] }}>{directory.error} Pull down to try again.</AppText> : null}
    ListEmptyComponent={<View style={styles.center}><EmptyState
      title={!access.supported ? "No live agents" : directory.loading ? "Loading agents" : directory.error ? "Agent directory unavailable" : "No saved agents"}
      detail={!access.supported ? (access.message ?? "Reconnect to your Mac to open subagent conversations.") : directory.error ?? "Child conversations appear here when OMP saves them. Pull down to refresh."}
    /></View>}
  />;
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 }, center: { flex: 1, justifyContent: "center" },
  trailing: { flexDirection: "row", alignItems: "center" },
  branch: { height: 14, borderLeftWidth: 1, borderBottomWidth: 1, borderBottomLeftRadius: 4, alignSelf: "flex-start" },
});
