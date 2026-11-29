import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Alert, AppState, Pressable, RefreshControl, SectionList, StyleSheet, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import * as Device from "expo-device";

import {
  commitSessionList,
  isProtocolMismatch,
  reconcileSessionList,
  SessionListOrganization,
  type SessionListSnapshot,
} from "@omp-mobile/client-core";
import {
  AppText,
  EmptyState,
  FONT_SCALE_CAPS,
  SESSION_ACTIVITY_LABELS,
  SectionLabel,
  SessionRow,
  StatusPill,
  Symbol,
  useTheme,
} from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { usePairLink } from "../client/PairLinkProvider";
import {
  connectionBadge,
  hostActivity,
  hostInTerminal,
  hostListDescriptor,
  hostRecency,
  hostSubtitle,
  hostTitle,
  lastSeenLabel,
  offlineNotice,
  ownerLabel,
  mismatchText,
  sessionRecapText,
  spokenTitle,
  subagentRun,
  TERMINAL_BRIDGE_TEXT,
} from "../client/presentation";
import { useClientState } from "../client/useClientState";
import { useHomeOrganization } from "../client/useHomeOrganization";
import type { ScreenProps } from "../navigation/types";
import { describePairError } from "./PairingScreen";

/** How often Home re-fetches the terminal list while it is visible. */
const LIST_POLL_MS = 5000;
/**
 * How often Home re-fetches the OMP host list while it is visible: the bridge pushes its summary every second, so a
 * rename, run state or queue change in the TUI reaches an unobserved row within about 2s.
 */
const HOST_POLL_MS = 1000;
/** Relative times ("5m ago", "Last seen …") re-render this often while Home is visible. */
const CLOCK_TICK_MS = 30_000;

const ORGANIZATION_LABELS: Record<SessionListOrganization, string> = {
  attention: "Attention",
  recent: "Recent",
  name: "Name",
  project: "Project",
};

type HomeListItem =
  | { kind: "host"; id: string }
  | { kind: "terminal"; id: string }
  | { kind: "note"; id: string; text: string; tone?: "danger" };

interface HomeSection {
  key: string;
  title: string | null;
  data: HomeListItem[];
}

export function HomeScreen({ navigation }: ScreenProps<"Home">) {
  const theme = useTheme();
  const client = useClient();
  const connection = useClientState((s) => s.connection);
  const hosts = useClientState((s) => s.hosts);
  const terminals = useClientState((s) => s.terminals);
  const observations = useClientState((s) => s.observations);
  const environment = useClientState((s) => s.environment);
  const { organization, setOrganization, hydrated } = useHomeOrganization();
  const [order, setOrder] = useState<SessionListSnapshot | null>(null);
  const scopeKey = `${environment?.baseUrl ?? ""}:${environment?.deviceId ?? ""}`;
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const hasCachedData = hosts.loadedAt !== null || terminals.loadedAt !== null;
  const badge = connectionBadge(connection, hasCachedData);
  const terminalGrant = connection.kind === "connected" ? connection.grants.terminal : null;
  const connected = connection.kind === "connected";
  const descriptors = useMemo(
    () => hosts.items.map((host) => hostListDescriptor(host, observations[host.hostGeneration], connected)),
    [hosts.items, observations, connected],
  );
  const commitOrder = useCallback(() => {
    const state = client.store.getState();
    const scope = `${state.environment?.baseUrl ?? ""}:${state.environment?.deviceId ?? ""}`;
    setOrder(commitSessionList(
      state.hosts.items.map((host) => hostListDescriptor(
        host, state.observations[host.hostGeneration], state.connection.kind === "connected",
      )),
      { scopeKey: scope, organization },
    ));
  }, [client, organization]);

  // Polling updates words and metadata, never the committed order. New rows append; removed rows disappear.
  useEffect(() => {
    if (!hydrated) return;
    setOrder((previous) => previous && previous.organization === organization
      ? reconcileSessionList(previous, descriptors, { scopeKey })
      : commitSessionList(descriptors, { scopeKey, organization }));
  }, [descriptors, scopeKey, organization, hydrated]);

  const refresh = useCallback(
    () =>
      Promise.allSettled([client.refreshHosts(), client.refreshTerminals()]).then(() => undefined),
    [client],
  );

  /** Pull to refresh; while offline it also restarts the socket now instead of waiting out the backoff. */
  const retry = useCallback(() => {
    if (connection.kind === "disconnected" || connection.kind === "reconnecting") {
      client.disconnect();
      client.connect().catch(() => undefined);
    }
    return refresh();
  }, [client, connection.kind, refresh]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await retry();
      commitOrder();
    } finally {
      setRefreshing(false);
    }
  }, [retry, commitOrder]);

  useFocusEffect(
    useCallback(() => {
      if (!hydrated) return undefined;
      commitOrder();
      void refresh().then(commitOrder);
      // A foreground transition is an intentional order commit, not a streaming sort.
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") void refresh().then(commitOrder);
      });
      return () => subscription.remove();
    }, [refresh, commitOrder, hydrated]),
  );

  useFocusEffect(
    useCallback(() => {
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
      return () => clearInterval(timer);
    }, []),
  );

  // There are no push updates for the host and terminal lists: poll while Home is visible and connected so OMP
  // sessions started, stopped or renamed on the Mac show up without a pull to refresh.
  useFocusEffect(
    useCallback(() => {
      if (!connected) return undefined;
      const hostTimer = setInterval(() => void client.refreshHosts(), HOST_POLL_MS);
      const terminalTimer = setInterval(() => void client.refreshTerminals(), LIST_POLL_MS);
      return () => {
        clearInterval(hostTimer);
        clearInterval(terminalTimer);
      };
    }, [connected, client]),
  );

  // Lists fetched while the socket was down are refreshed as soon as it comes back.
  useEffect(() => {
    if (connection.kind === "connected") void refresh();
  }, [connection.kind, refresh]);

  // An ompmobile://pair link while already paired replaces the pairing only after confirmation.
  // `client.pair` revokes the previous device on its companion before storing the new credential.
  const { pending: pairLink, consume: consumePairLink } = usePairLink();
  useEffect(() => {
    if (!pairLink) return;
    const { id, link } = pairLink;
    Alert.alert(
      "Pair with this companion?",
      `This replaces the current pairing with ${link.baseUrl} and revokes this phone on the previous companion.`,
      [
        { text: "Cancel", style: "cancel", onPress: () => consumePairLink(id) },
        {
          text: "Re-pair",
          onPress: () => {
            consumePairLink(id);
            navigation.popToTop();
            client
              .pair(link.baseUrl, link.code, Device.modelName ?? "iPhone")
              .then(() => client.connect())
              .catch((cause: unknown) => Alert.alert("Could not pair", describePairError(cause)));
          },
        },
      ],
      { cancelable: false },
    );
  }, [pairLink, consumePairLink, client, navigation]);

  const createTerminal = useCallback(async () => {
    setCreating(true);
    try {
      const summary = await client.terminal.create();
      navigation.navigate("Terminal", { terminalId: summary.terminalId, name: summary.name });
    } catch (cause) {
      Alert.alert("Could not create a terminal", cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  }, [client, navigation]);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View
          accessible
          accessibilityRole="header"
          accessibilityLabel={`OMP, ${badge.label}`}
          style={styles.headerTitle}
        >
          <AppText
            variant="headline"
            weight="bold"
            numberOfLines={1}
            maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitle}
            style={styles.tight}
          >
            OMP
          </AppText>
          <StatusPill label={badge.label} tone={badge.tone} size="compact" />
        </View>
      ),
      // Two native UIBarButtonItems, as before Usage/Organize existed, so the title and status stay clear at
      // accessibility sizes: "+" keeps the primary create menu one tap away; ⋯ holds Organize, Usage
      // and Settings, following the app's File actions convention.
      unstable_headerRightItems: () => [
        {
          type: "menu",
          label: "New",
          accessibilityLabel: "New",
          accessibilityHint: "Start an OMP session or open a terminal on your Mac",
          icon: { type: "sfSymbol", name: "plus" },
          tintColor: theme.colors.icon,
          disabled: creating || !connected,
          menu: {
            items: [
              {
                type: "action",
                label: "New OMP session",
                icon: { type: "sfSymbol", name: "sparkles" },
                onPress: () => navigation.navigate("Launch"),
              },
              {
                type: "action",
                label: "New terminal",
                icon: { type: "sfSymbol", name: "apple.terminal" },
                onPress: () => void createTerminal(),
              },
            ],
          },
        },
        {
          type: "menu",
          label: "Home actions",
          accessibilityLabel: `Home actions, organized by ${ORGANIZATION_LABELS[organization]}`,
          icon: { type: "sfSymbol", name: "ellipsis.circle" },
          tintColor: theme.colors.icon,
          menu: {
            items: [
              {
                type: "submenu",
                label: "Organize",
                icon: { type: "sfSymbol", name: "line.3.horizontal.decrease" },
                disabled: !hydrated,
                items: Object.values(SessionListOrganization).map((mode) => ({
                  type: "action" as const,
                  label: ORGANIZATION_LABELS[mode],
                  state: organization === mode ? ("on" as const) : ("off" as const),
                  onPress: () => setOrganization(mode),
                })),
              },
              {
                type: "action",
                label: "Usage",
                icon: { type: "sfSymbol", name: "gauge.with.dots.needle.50percent" },
                onPress: () => navigation.navigate("Usage"),
              },
              {
                type: "action",
                label: "Settings",
                icon: { type: "sfSymbol", name: "gearshape" },
                onPress: () => navigation.navigate("Settings"),
              },
            ],
          },
        },
      ],
    });
  }, [navigation, badge.label, badge.tone, createTerminal, creating, connected, theme.colors.icon, organization, setOrganization, hydrated]);

  if (connection.kind === "revoked") {
    return (
      <View style={[styles.center, { backgroundColor: theme.colors.canvas }]}>
        <EmptyState
          title="This device was revoked"
          detail="The companion no longer accepts this phone. Forget it here, then pair again from the Mac."
          actionLabel="Forget and pair again"
          onAction={() => void client.forget()}
        />
      </View>
    );
  }

  // Offline fetch failures are expected while the companion is down; the offline banner says so. A list
  // this build cannot read gets the version-mismatch sentence rather than the parser's detail.
  const listError = (error: string | undefined) =>
    connected && error !== undefined ? (isProtocolMismatch(error) ? mismatchText(error) : error) : undefined;
  const hostsError = listError(hosts.error);
  const terminalsError = listError(terminals.error);
  const notice = offlineNotice(connection);
  const mismatch = connection.kind === "disconnected" && isProtocolMismatch(connection.reason);
  const nothingYet =
    hosts.items.length === 0 && terminals.items.length === 0 && !hostsError && !terminalsError;
  // Rows from a fetch made before the connection dropped: real, but no longer live.
  const offline = !connected && hasCachedData;
  const hostsLastSeen = hosts.loadedAt === null ? null : lastSeenLabel(hosts.loadedAt, now);

  const hostsById = new Map(hosts.items.map((host) => [host.hostGeneration, host]));
  const terminalsById = new Map(terminals.items.map((terminal) => [terminal.terminalId, terminal]));
  const visibleOrder = hydrated && order
    ? reconcileSessionList(order, descriptors, { scopeKey })
    : null;
  const sections: HomeSection[] = [];
  if (!nothingYet && visibleOrder) {
    if (hostsError || hosts.items.length === 0) {
      sections.push({
        key: "omp-note",
        title: "OMP sessions",
        data: [{ kind: "note", id: "hosts-note", text: hostsError ?? "No OMP session with the mobile extension is running.", ...(hostsError ? { tone: "danger" as const } : {}) }],
      });
    }
    for (const section of visibleOrder.sections) {
      sections.push({
        key: section.id,
        title: section.label ? `${section.label} · ${section.ids.length}` : null,
        data: section.ids.map((id) => ({ kind: "host", id })),
      });
    }
    const terminalData: HomeListItem[] = [];
    if (terminalGrant === false) terminalData.push({ kind: "note", id: "terminal-grant", text: "Terminal access is not granted to this device." });
    if (terminalsError) terminalData.push({ kind: "note", id: "terminal-error", text: terminalsError, tone: "danger" });
    if (terminals.items.length === 0 && !terminalsError) terminalData.push({ kind: "note", id: "terminal-empty", text: "No tmux sessions on the Mac. Use + to start one." });
    terminalData.push(...terminals.items.map((terminal) => ({ kind: "terminal" as const, id: terminal.terminalId })));
    sections.push({ key: "terminals", title: "Terminals", data: terminalData });
  }

  return (
    <SectionList<HomeListItem, HomeSection>
      sections={sections}
      keyExtractor={(item) => `${item.kind}:${item.id}`}
      stickySectionHeadersEnabled={false}
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.colors.canvas }}
      contentContainerStyle={nothingYet ? styles.grow : { paddingBottom: theme.space[8] }}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          tintColor={theme.colors.iconMuted}
          onRefresh={() => void onRefresh()}
        />
      }
      ListHeaderComponent={offline ? <OfflineBanner text={notice} onRetry={() => void retry().then(commitOrder)} /> : null}
      ListEmptyComponent={hydrated && nothingYet ? (
        <View style={styles.center}>
          <EmptyState
            title={connected ? "Nothing running yet" : mismatch ? "Different versions" : "Waiting for your Mac"}
            detail={
              connected
                ? "Start an OMP session on your Mac from here, or open a new terminal."
                : mismatch
                  ? `${notice}, then pull to refresh.`
                  : "The companion is not reachable yet. Start it on your Mac, then pull to refresh."
            }
            actionLabel={connected ? "New OMP session" : undefined}
            onAction={connected ? () => navigation.navigate("Launch") : undefined}
          />
        </View>
      ) : null}
      renderSectionHeader={({ section }) => section.title ? <SectionLabel title={section.title} /> : null}
      renderItem={({ item, index, section }) => {
        if (item.kind === "note") return <ListNote text={item.text} tone={item.tone} />;
        if (item.kind === "host") {
          const host = hostsById.get(item.id);
          if (!host) return null;
          const observation = observations[host.hostGeneration];
          const summaryHost = observation && !observation.stale ? observation.host ?? host : host;
          const title = hostTitle(host, observation);
          const activity = hostActivity(host, observation, connected);
          const subagents = activity === "working" ? subagentRun(host, observation)?.label : undefined;
          const folder = host.attached ? hostSubtitle(host, title) : `${hostSubtitle(host, title)} · Not attachable`;
          const subtitle = subagents ? `${folder} · ${subagents}` : folder;
          const recency = hostRecency(summaryHost, now);
          const summary = sessionRecapText(summaryHost.latestRecap);
          const queuedCount = offline ? 0 : (observation && !observation.stale ? observation.queued : host.queued).length;
          const queuedText = queuedCount > 0 ? `${queuedCount} queued` : undefined;
          const activityWord = SESSION_ACTIVITY_LABELS[activity];
          const statusLabel = offline && hostsLastSeen
            ? hostsLastSeen
            : activityWord && queuedText ? `${activityWord} · ${queuedText}` : undefined;
          return (
            <SessionRow
              title={title}
              summary={summary}
              subtitle={subtitle}
              trailingMeta={[recency, activityWord ? undefined : queuedText].filter(Boolean).join(" · ")}
              status={activity}
              statusLabel={statusLabel}
              dimmed={offline || !host.attached}
              divider={index < section.data.length - 1}
              onPress={host.attached ? () => navigation.navigate("Conversation", { hostGeneration: host.hostGeneration }) : undefined}
              accessibilityLabel={[spokenTitle(title), summary ? `Last recap, ${summary}` : undefined, subtitle, statusLabel ?? activityWord, recency, activityWord ? undefined : queuedText].filter(Boolean).join(", ")}
            />
          );
        }
        const terminal = terminalsById.get(item.id);
        if (!terminal) return null;
        const ompHost = terminal.owner === "omp" ? hostInTerminal(terminal, hosts.items) : null;
        const bridge = terminal.bridge ? TERMINAL_BRIDGE_TEXT[terminal.bridge] : null;
        const subtitle = [
          ompHost ? hostTitle(ompHost, observations[ompHost.hostGeneration]) : bridge?.note,
          `${terminal.windows} ${terminal.windows === 1 ? "window" : "windows"}`,
          `${terminal.attachedClients} attached`,
        ].filter(Boolean).join(" · ");
        const owner = ownerLabel(terminal.owner);
        return (
          <SessionRow
            title={terminal.name}
            subtitle={subtitle}
            trailingMeta={owner}
            status={bridge ? { label: bridge.action, tone: "update" } : undefined}
            dimmed={offline}
            divider={index < section.data.length - 1}
            onPress={() => navigation.navigate("Terminal", { terminalId: terminal.terminalId, name: terminal.name })}
            accessibilityLabel={[terminal.name, subtitle, `owner ${owner}`, bridge ? `to use it from the phone, ${bridge.fix}` : null, offline ? "Offline" : null].filter(Boolean).join(", ")}
          />
        );
      }}
    />
  );
}

/** One offline banner above the stale lists, with an explicit retry (T3 floating-working-control retry). */
function OfflineBanner({ text, onRetry }: { readonly text: string; readonly onRetry: () => void }) {
  const theme = useTheme();
  return (
    <View
      accessibilityRole="alert"
      style={[
        styles.banner,
        {
          backgroundColor: theme.colors.warningSurface,
          marginHorizontal: theme.space[5],
          marginTop: theme.space[2],
          paddingLeft: theme.space[3],
          paddingVertical: theme.space[1.5],
          borderRadius: theme.radii.xl,
          gap: theme.space[2],
        },
      ]}
    >
      <Symbol name="wifi.slash" size={13} weight="semibold" tintColor={theme.colors.warningFg} />
      <AppText variant="footnote" weight="medium" tone="warning" style={styles.bannerText}>
        {`${text}. These rows may be out of date.`}
      </AppText>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Retry now"
        accessibilityHint="Reconnects to the companion on your Mac"
        hitSlop={8}
        onPress={onRetry}
        style={({ pressed }) => [
          styles.bannerAction,
          { paddingHorizontal: theme.space[3], opacity: pressed ? theme.motion.pressedOpacity : 1 },
        ]}
      >
        <AppText variant="footnote" weight="bold" tone="warning">
          Retry
        </AppText>
      </Pressable>
    </View>
  );
}

function ListNote({ text, tone = "muted" }: { readonly text: string; readonly tone?: "muted" | "danger" }) {
  const theme = useTheme();
  return (
    <AppText variant="footnote" tone={tone} style={{ paddingHorizontal: theme.space[5], paddingVertical: theme.space[2] }}>
      {text}
    </AppText>
  );
}

const styles = StyleSheet.create({
  headerTitle: { flexDirection: "row", alignItems: "center", gap: 8 },
  tight: { letterSpacing: -0.4 },
  grow: { flexGrow: 1 },
  center: { flex: 1, justifyContent: "center" },
  banner: { flexDirection: "row", alignItems: "center" },
  bannerText: { flex: 1 },
  bannerAction: { minHeight: 32, justifyContent: "center" },
});
