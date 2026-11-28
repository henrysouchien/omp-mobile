import { useCallback, useRef, useState } from "react";
import { ActivityIndicator, AppState, Pressable, RefreshControl, SectionList, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";

import { ClientError, companionSupport, presentUsageMeter, usageAgeText, usageCapacityText } from "@omp-mobile/client-core";
import type { ClientState } from "@omp-mobile/client-core";
import type { UsageResponse } from "@omp-mobile/contracts";
import { AppText, EmptyState, SectionLabel, StatusPill, UsageMeterRow, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { useClientState } from "../client/useClientState";
import { GroupedCard } from "../ui/Grouped";

/** A result belongs to a paired device and endpoint, never merely to a mounted screen. */
function identityOf(state: ClientState): string | null {
  if (!state.environment || state.connection.kind === "revoked" || state.connection.kind === "unpaired") return null;
  return JSON.stringify([state.environment.baseUrl, state.environment.deviceId]);
}

function errorText(cause: unknown): string {
  if (cause instanceof ClientError) {
    if (cause.code === "usage-timeout") return "Checking usage took too long. Try again.";
    if (cause.code === "usage-unavailable") return "Usage is unavailable on this Mac. Check OMP on the Mac, then try again.";
    if (cause.code === "protocol-mismatch" || cause.code === "internal") return "This usage report could not be read. Check that OMP and the companion are up to date.";
  }
  return "Could not check usage. Check your connection to the Mac and try again.";
}

/** Read-only, global configured-profile capacity. No conversation/account-routing state is inferred here. */
export function UsageScreen() {
  const client = useClient();
  const theme = useTheme();
  const connection = useClientState((s) => s.connection);
  const identity = useClientState(identityOf);
  const support = companionSupport(connection, "usage.read").support;
  const [result, setResult] = useState<{ identity: string; snapshot: UsageResponse } | null>(null);
  const [error, setError] = useState<{ identity: string; text: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);
  const inFlight = useRef<Promise<void> | null>(null);
  const focused = useRef(false);

  const read = useCallback(() => {
    if (!focused.current || !identity || support !== "supported") return;
    setRefreshing(true);
    if (inFlight.current) return;
    const request = ++generation.current;
    const current = () => focused.current && generation.current === request && identityOf(client.store.getState()) === identity;
    const pending = client.usage.read().then(
      (snapshot) => {
        if (!current()) return;
        setResult({ identity, snapshot });
        setError(null);
        setNow(Date.now());
      },
      (cause: unknown) => {
        if (current()) setError({ identity, text: errorText(cause) });
      },
    ).finally(() => {
      if (generation.current !== request) return;
      inFlight.current = null;
      if (current()) setRefreshing(false);
    });
    inFlight.current = pending;
  }, [client, identity, support]);

  useFocusEffect(useCallback(() => {
    focused.current = true;
    // Old results are never rendered for a new device, even before this cleanup runs.
    setResult((previous) => previous?.identity === identity ? previous : null);
    setError((previous) => previous?.identity === identity ? previous : null);
    read();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") read();
    });
    // Local freshness/countdown updates only; this never fetches or fabricates replenished quota.
    const clock = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      focused.current = false;
      generation.current += 1;
      inFlight.current = null;
      setRefreshing(false);
      subscription.remove();
      clearInterval(clock);
    };
  }, [identity, read]));

  const snapshot = result?.identity === identity ? result.snapshot : null;
  const failure = error?.identity === identity ? error.text : null;
  const sections = snapshot?.sources.map((source) => ({ ...source, data: source.accounts })) ?? [];
  const padding = theme.space[5];

  const notice = support === "unsupported"
    ? { title: "Update the companion to view usage", detail: "This Mac does not advertise usage support yet." }
    : connection.kind !== "connected" && !snapshot
      ? { title: "Waiting for your Mac", detail: "Connect to the companion to check provider usage." }
      : failure && !snapshot
        ? { title: "Could not check usage", detail: failure }
        : !snapshot && !refreshing
          ? { title: "Usage", detail: "Check remaining provider capacity on your Mac." }
          : null;

  return (
    <SectionList
      style={{ flex: 1, backgroundColor: theme.colors.canvas }}
      contentContainerStyle={{ paddingBottom: theme.space[8] }}
      contentInsetAdjustmentBehavior="automatic"
      stickySectionHeadersEnabled={false}
      sections={notice ? [] : sections}
      keyExtractor={(account) => account.id}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={read} tintColor={theme.colors.primaryText} />}
      ListHeaderComponent={
        <View style={{ padding, gap: theme.space[2] }}>
          <AppText variant="footnote" tone="muted">Global accounts for OMP's configured profile on this Mac. Provider values may be cached by OMP.</AppText>
          {snapshot ? <AppText variant="caption" tone="muted" accessibilityLiveRegion="polite">{usageAgeText(snapshot.cachedAt, now, "Updated")} · {new Date(snapshot.cachedAt).toLocaleTimeString()}</AppText> : null}
          {failure && snapshot ? (
            <View style={{ gap: theme.space[1] }}>
              <AppText variant="footnote" tone="danger">{failure} Showing previous data.</AppText>
              <Pressable accessibilityRole="button" accessibilityLabel="Retry usage" onPress={read} style={{ minHeight: 44, justifyContent: "center" }}>
                <AppText variant="body" tone="primary">Retry</AppText>
              </Pressable>
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={notice ? (
        <EmptyState title={notice.title} detail={notice.detail} actionLabel={support === "supported" ? "Retry" : undefined} onAction={support === "supported" ? read : undefined} />
      ) : refreshing && !snapshot ? (
        <View style={{ padding, alignItems: "center", gap: theme.space[3] }}><ActivityIndicator color={theme.colors.primaryText} /><AppText variant="footnote" tone="muted">Checking provider usage…</AppText></View>
      ) : snapshot?.sources.length === 0 ? (
        <EmptyState title="No provider usage yet" detail="Sign in with OMP on this Mac." />
      ) : null}
      renderSectionHeader={({ section }) => (
        <View>
          <SectionLabel title={section.label} />
          {section.capacity.map((capacity) => (
            <View key={capacity.id} style={{ paddingHorizontal: padding, paddingBottom: theme.space[2] }}>
              <AppText variant="footnote" weight="medium">{capacity.label}</AppText>
              <AppText variant="caption" tone="muted">{usageCapacityText(capacity)}</AppText>
            </View>
          ))}
        </View>
      )}
      renderItem={({ item: account }) => (
        <GroupedCard style={{ marginTop: theme.space[2], marginBottom: theme.space[2] }}>
          <View style={{ padding, gap: theme.space[3] }}>
            <View style={{ gap: theme.space[1] }}>
              <AppText variant="headline" weight="medium" selectable>{account.label}</AppText>
              {account.plan ? <AppText variant="footnote" tone="muted">{account.plan}</AppText> : null}
              {account.availability !== "available" ? <StatusPill label={account.availability === "disabled" ? "Disabled" : "Unavailable"} tone="warning" size="compact" /> : null}
              {account.fetchedAt ? <AppText variant="caption" tone="muted">{usageAgeText(account.fetchedAt, now)} · {new Date(account.fetchedAt).toLocaleString()}</AppText> : null}
            </View>
            {account.notices.map((text, index) => <AppText key={index} variant="footnote" tone="muted">{text}</AppText>)}
            {account.meters.length === 0 && account.notices.length === 0 ? <AppText variant="footnote" tone="muted">This provider does not report remaining capacity.</AppText> : null}
            {account.meters.map((meter) => <UsageMeterRow key={meter.id} {...presentUsageMeter(meter, now)} />)}
          </View>
        </GroupedCard>
      )}
    />
  );
}
