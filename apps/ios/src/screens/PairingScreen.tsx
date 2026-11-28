import { useEffect, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import * as Device from "expo-device";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";

import { ClientError } from "@omp-mobile/client-core";
import { AppText, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { usePairLink } from "../client/PairLinkProvider";
import { PillButton } from "../ui/Buttons";
import { TextField } from "../ui/TextField";

const DEFAULT_BASE_URL = "http://127.0.0.1:47831";

export function describePairError(error: unknown): string {
  if (!(error instanceof ClientError)) return error instanceof Error ? error.message : String(error);
  if (error.code === "client.network") {
    return "Could not reach the companion. Check that it is running on the Mac and the URL is right.";
  }
  if (error.status === 401 || error.status === 403 || error.status === 404) {
    return "That code was not accepted. Codes work once and expire; run the pair command again.";
  }
  return error.message;
}

export function PairingScreen() {
  const theme = useTheme();
  const client = useClient();
  const [baseUrl, setBaseUrl] = useState(DEFAULT_BASE_URL);
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(Device.modelName ?? "iPhone");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmedUrl = baseUrl.trim().replace(/\/+$/, "");
  const urlValid = /^https?:\/\/[^\s/]+/.test(trimmedUrl);
  const canPair = urlValid && code.trim().length > 0 && deviceName.trim().length > 0 && !busy;

  const pair = async (url: string, oneTimeCode: string) => {
    setBusy(true);
    setError(null);
    try {
      await client.pair(url, oneTimeCode.trim(), deviceName.trim());
      // The navigator swaps to Home as soon as credentials land; the socket comes up in the background.
      client.connect().catch(() => undefined);
    } catch (cause) {
      setError(describePairError(cause));
      setBusy(false);
    }
  };

  // An ompmobile://pair link fills the form (cold start or while this screen is open) and pairs only after the
  // user confirms the companion URL: a link alone must never send a pairing request to an unseen host.
  const { pending, consume } = usePairLink();
  useEffect(() => {
    if (!pending) return;
    const { id, link } = pending;
    consume(id);
    setBaseUrl(link.baseUrl);
    setCode(link.code);
    Alert.alert(
      "Pair with this companion?",
      `Send a pairing code to ${link.baseUrl}?`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Pair", onPress: () => void pair(link.baseUrl, link.code) },
      ],
      { cancelable: false },
    );
  }, [pending]);

  return (
    <KeyboardAwareScrollView
      bottomOffset={24}
      keyboardShouldPersistTaps="handled"
      contentInsetAdjustmentBehavior="automatic"
      style={{ backgroundColor: theme.colors.canvas }}
      contentContainerStyle={{
        paddingHorizontal: theme.space[5],
        paddingTop: theme.space[4],
        paddingBottom: theme.space[8],
        gap: theme.space[5],
      }}
    >
      <View style={{ gap: theme.space[2] }}>
        <AppText variant="largeTitle" weight="bold" style={styles.tight}>
          Connect to OMP
        </AppText>
        <AppText tone="muted">
          On your Mac, run{" "}
          <AppText mono variant="footnote" style={{ backgroundColor: theme.colors.inlineCodeBg }}>
            omp-mobile-companion pair
          </AppText>{" "}
          and enter the one-time code it prints. The code works once and expires after a few minutes.
        </AppText>
      </View>

      <TextField
        label="Companion URL"
        value={baseUrl}
        onChangeText={setBaseUrl}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        textContentType="URL"
        returnKeyType="next"
        mono
        hint={urlValid ? undefined : "Use an http:// or https:// address."}
      />
      <TextField
        label="Pairing code"
        value={code}
        onChangeText={setCode}
        autoCapitalize="characters"
        autoCorrect={false}
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        placeholder="Code from the Mac"
        returnKeyType="next"
        mono
      />
      <TextField
        label="Device name"
        value={deviceName}
        onChangeText={setDeviceName}
        autoCorrect={false}
        returnKeyType="go"
        onSubmitEditing={() => {
          if (canPair) void pair(trimmedUrl, code);
        }}
        hint="Shown in the companion's device list."
      />

      {error ? (
        <AppText variant="footnote" tone="danger" accessibilityRole="alert">
          {error}
        </AppText>
      ) : null}

      <PillButton
        label={busy ? "Pairing…" : "Pair"}
        onPress={() => void pair(trimmedUrl, code)}
        disabled={!canPair}
        busy={busy}
      />
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  tight: { letterSpacing: -0.4 },
});
