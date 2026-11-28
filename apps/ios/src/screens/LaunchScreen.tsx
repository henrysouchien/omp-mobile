import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { AccessibilityInfo, ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, View } from "react-native";
import * as Clipboard from "expo-clipboard";

import type { LaunchRequest, ProjectSummary, SavedSessionSummary } from "@omp-mobile/contracts";
import { AppText, EmptyState, SectionLabel, SessionRow, StatusPill, Symbol, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { basename, describeLaunchError, savedSessionTitle } from "../client/presentation";
import { useClientState } from "../client/useClientState";
import type { ScreenProps } from "../navigation/types";
import { SavedSessionRows, useSavedSessions } from "../sessions/SavedSessions";
import { HeaderTextButton, PillButton } from "../ui/Buttons";
import { GroupedCard, GroupedRow } from "../ui/Grouped";

/** Companion CLI that registers a project folder; shown copyable when the project list is empty. */
const ADD_PROJECT_COMMAND = "omp-mobile-companion projects add <folder>";

/**
 * Starts OMP on the Mac in a new tmux session: pick a configured project, then a fresh session, the
 * most recent one (`omp -c`) or a saved session. On success the new host's Conversation replaces
 * this sheet.
 */
export function LaunchScreen({ navigation }: ScreenProps<"Launch">) {
  const theme = useTheme();
  const client = useClient();
  const projects = useClientState((s) => s.projects);
  const connected = useClientState((s) => s.connection.kind === "connected");
  const [project, setProject] = useState<ProjectSummary | null>(null);
  const [launching, setLaunching] = useState<string | null>(null);
  const saved = useSavedSessions(project?.cwd ?? null);

  useEffect(() => {
    void client.refreshProjects();
  }, [client]);

  // The sheet stays up until the launch settles: it closes itself and opens the new conversation.
  useLayoutEffect(() => {
    navigation.setOptions({
      title: project ? project.name : "New OMP session",
      gestureEnabled: !launching,
      headerLeft: () =>
        project && !launching ? (
          <HeaderTextButton label="Projects" onPress={() => setProject(null)} />
        ) : null,
      headerRight: () =>
        launching ? null : <HeaderTextButton label="Cancel" onPress={() => navigation.goBack()} />,
    });
  }, [navigation, project, launching]);

  const launch = useCallback(
    async (request: LaunchRequest, label: string) => {
      setLaunching(label);
      try {
        const response = await client.launch(request);
        navigation.goBack();
        navigation.navigate("Conversation", { hostGeneration: response.host.hostGeneration });
      } catch (cause) {
        const { title, detail } = describeLaunchError(cause);
        Alert.alert(title, detail);
        saved.reload();
      } finally {
        setLaunching(null);
      }
    },
    [client, navigation, saved],
  );

  const resume = useCallback(
    (session: SavedSessionSummary) => {
      if (!project) return;
      void launch(
        { projectCwd: project.cwd, mode: "resume", sessionFile: session.sessionFile },
        `Resuming “${savedSessionTitle(session)}”`,
      );
    },
    [launch, project],
  );

  if (launching) {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.canvas, gap: theme.space[3] }]}>
        <ActivityIndicator color={theme.colors.iconMuted} />
        <AppText variant="body" weight="medium">
          Starting OMP in tmux…
        </AppText>
        <AppText variant="footnote" tone="muted" style={styles.centerText}>
          {launching}
        </AppText>
      </View>
    );
  }

  if (!project) {
    const empty = projects.items.length === 0;
    return (
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        style={{ backgroundColor: theme.colors.canvas }}
        contentContainerStyle={empty ? styles.grow : { paddingBottom: theme.space[8] }}
      >
        {empty ? (
          <View style={styles.emptyWrap}>
            {/* The actions sit below EmptyState, not in its content-sized `action` slot, so the code chip can
                take the sheet width and wrap the command. */}
            <EmptyState
              title={projects.error ? "Could not load projects" : projects.loadedAt === null ? "Loading projects" : "No projects yet"}
              detail={projects.error ? projects.error : "Add a folder on your Mac first, then tap Reload."}
              style={{ paddingBottom: 0 }}
            />
            <View
              style={[
                styles.emptyActions,
                {
                  gap: theme.space[4],
                  marginTop: theme.space[5],
                  paddingHorizontal: theme.space[8],
                  paddingBottom: theme.space[8],
                },
              ]}
            >
              {projects.error || projects.loadedAt === null ? null : <CodeChip code={ADD_PROJECT_COMMAND} />}
              {connected ? (
                <PillButton label="Reload" onPress={() => void client.refreshProjects()} style={styles.reload} />
              ) : null}
            </View>
          </View>
        ) : (
          <>
            <SectionLabel title="Project" />
            {projects.error ? (
              <AppText variant="footnote" tone="danger" style={{ paddingHorizontal: theme.space[5] }}>
                {projects.error}
              </AppText>
            ) : null}
            {projects.items.map((item, index) => (
              <SessionRow
                key={item.cwd}
                title={item.name}
                meta={item.cwd}
                divider={index < projects.items.length - 1}
                trailing={
                  item.liveHosts > 0 ? (
                    <StatusPill label={`${item.liveHosts} live`} tone="success" size="compact" />
                  ) : null
                }
                onPress={() => setProject(item)}
              />
            ))}
          </>
        )}
      </ScrollView>
    );
  }

  // `omp -c` reopens the newest saved session; when that one is already live it would open it twice.
  const newest = saved.sessions[0] ?? null;
  const newestIsLive = newest?.live === true;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.colors.canvas }}
      contentContainerStyle={{ paddingBottom: theme.space[8] }}
    >
      <AppText variant="caption" tone="muted" numberOfLines={1} style={{ paddingHorizontal: theme.space[5], paddingTop: theme.space[3] }}>
        {project.cwd}
      </AppText>
      <SectionLabel title="Start" />
      <GroupedCard>
        <GroupedRow
          title="Fresh session"
          detail={`New conversation in ${basename(project.cwd)}`}
          onPress={() => void launch({ projectCwd: project.cwd, mode: "fresh" }, "Fresh session")}
        />
        <GroupedRow
          title="Continue most recent"
          detail={
            saved.loading
              ? "Looking for saved sessions…"
              : newestIsLive
                ? "The most recent session is already open"
                : newest
                  ? savedSessionTitle(newest)
                  : "No saved session in this folder"
          }
          onPress={
            !saved.loading && newest && !newestIsLive
              ? () => void launch({ projectCwd: project.cwd, mode: "continue" }, "Continuing the most recent session")
              : undefined
          }
        />
      </GroupedCard>
      <SectionLabel title="Choose saved session" />
      <SavedSessionRows state={saved} onPick={resume} emptyText="No saved sessions in this folder yet." />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  emptyWrap: { flex: 1, justifyContent: "center" },
  emptyActions: { alignItems: "center", alignSelf: "stretch" },
  reload: { paddingHorizontal: 24 },
  center: { flex: 1, justifyContent: "center", alignItems: "center", padding: 24 },
  centerText: { textAlign: "center" },
  // Stretched to the sheet width so the command wraps inside the chip instead of overflowing it.
  chip: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "stretch",
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 44,
  },
  chipCode: { flex: 1, minWidth: 0, paddingVertical: 10 },
  chipCopy: { flexDirection: "row", alignItems: "center", alignSelf: "stretch" },
});

/** Monospace command on a code surface with a Copy button (T3 code-block chip). */
function CodeChip({ code }: { readonly code: string }) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  // "Copied" reverts after a beat; copying again while it shows keeps it.
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    void Clipboard.setStringAsync(code).then(() => {
      setCopied(true);
      AccessibilityInfo.announceForAccessibility("Command copied");
    });
  };
  return (
    <View
      style={[
        styles.chip,
        {
          backgroundColor: theme.colors.codeBg,
          borderColor: theme.colors.border,
          borderRadius: theme.radii.xl,
          paddingLeft: theme.space[3],
          gap: theme.space[2],
        },
      ]}
    >
      <AppText mono selectable variant="footnote" style={[styles.chipCode, { color: theme.colors.codeFg }]}>
        {code}
      </AppText>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={copied ? "Copied" : "Copy command"}
        accessibilityHint={code}
        hitSlop={6}
        onPress={copy}
        style={({ pressed }) => [
          styles.chipCopy,
          { paddingHorizontal: theme.space[3], gap: theme.space[1], opacity: pressed ? theme.motion.pressedOpacity : 1 },
        ]}
      >
        <Symbol name={copied ? "checkmark" : "doc.on.doc"} size={13} weight="medium" tintColor={theme.colors.iconMuted} />
        <AppText variant="caption" weight="medium" tone="muted">
          {copied ? "Copied" : "Copy"}
        </AppText>
      </Pressable>
    </View>
  );
}
