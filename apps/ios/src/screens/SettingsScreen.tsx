import { useState } from "react";
import { Alert, ScrollView } from "react-native";
import Constants from "expo-constants";

import { AppText, SectionLabel, StatusPill, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { connectionBadge } from "../client/presentation";
import { useClientState } from "../client/useClientState";
import { GroupedCard, GroupedRow } from "../ui/Grouped";
import type { ScreenProps } from "../navigation/types";

function grantLabel(granted: boolean | undefined): string {
  if (granted === undefined) return "Unknown until connected";
  return granted ? "Allowed" : "Not allowed";
}

/** The commit this app was built from (`app.config.ts` `extra.buildId`); "Unknown" when built outside git. */
const APP_BUILD: string = (() => {
  const buildId: unknown = Constants.expoConfig?.extra?.buildId;
  return typeof buildId === "string" ? buildId : "Unknown";
})();

export function SettingsScreen({ navigation }: ScreenProps<"Settings">) {
  const theme = useTheme();
  const client = useClient();
  const connection = useClientState((s) => s.connection);
  const environment = useClientState((s) => s.environment);
  const [busy, setBusy] = useState(false);

  const grants = connection.kind === "connected" ? connection.grants : undefined;
  const badge = connectionBadge(connection, false);

  const confirmForget = () => {
    Alert.alert(
      "Forget this Mac?",
      "Removes the saved pairing from this phone. The Mac keeps the device listed until you revoke it there.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Forget", style: "destructive", onPress: () => void client.forget() },
      ],
    );
  };

  const confirmRevoke = () => {
    Alert.alert(
      "Revoke this device?",
      "The companion stops accepting this phone immediately and closes its connections. You will need a new pairing code.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Revoke",
          style: "destructive",
          onPress: () => {
            setBusy(true);
            client
              .revokeSelf()
              .catch((cause: unknown) => {
                Alert.alert("Revoke failed", cause instanceof Error ? cause.message : String(cause));
              })
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.colors.canvas }}
      contentContainerStyle={{ paddingBottom: theme.space[8] }}
    >
      <SectionLabel title="Companion" />
      <GroupedCard>
        <GroupedRow
          title="Status"
          trailing={<StatusPill label={badge.label} tone={badge.tone} size="compact" />}
          trailingLabel={badge.label}
        />
        <GroupedRow title="URL" value={environment?.baseUrl ?? "—"} mono />
        <GroupedRow title="Device ID" value={environment?.deviceId ?? "—"} mono />
      </GroupedCard>

      <SectionLabel title="Providers" />
      <GroupedCard>
        <GroupedRow title="Usage" detail="Remaining account capacity and reset times" disclosure onPress={() => navigation.navigate("Usage")} />
      </GroupedCard>

      <SectionLabel title="Access" />
      <GroupedCard>
        <GroupedRow title="Observe OMP" value={grantLabel(grants?.ompObserve)} />
        <GroupedRow title="Terminals" value={grantLabel(grants?.terminal)} />
      </GroupedCard>
      <AppText
        variant="caption"
        tone="muted"
        style={{ paddingHorizontal: theme.space[8], paddingTop: theme.space[2] }}
      >
        Grants are set on the Mac. OMP's questions (its ask tool) can be answered from the phone when that OMP runs the
        current OMP Mobile extension; tool approvals and other prompts are answered in the terminal.
      </AppText>

      <SectionLabel title="Device" />
      <GroupedCard>
        <GroupedRow title="Forget this Mac" destructive onPress={busy ? undefined : confirmForget} />
        <GroupedRow
          title={busy ? "Revoking…" : "Revoke this device"}
          detail="Also signs this phone out on the Mac."
          destructive
          onPress={busy || connection.kind === "revoked" ? undefined : confirmRevoke}
        />
      </GroupedCard>

      <SectionLabel title="About" />
      <GroupedCard>
        <GroupedRow title="App build" value={APP_BUILD} mono />
      </GroupedCard>
    </ScrollView>
  );
}
