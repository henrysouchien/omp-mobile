import { View } from "react-native";
import { createNativeStackNavigator, type NativeStackNavigationOptions } from "@react-navigation/native-stack";

import { useTheme } from "@omp-mobile/native-ui";

import { useClientState } from "../client/useClientState";
import { ModelPickerSheet } from "../conversation/ModelPickerSheet";
import { AgentsScreen } from "../screens/AgentsScreen";
import { ConversationScreen } from "../screens/ConversationScreen";
import { DiffScreen } from "../screens/DiffScreen";
import { FileScreen } from "../screens/FileScreen";
import { HomeScreen } from "../screens/HomeScreen";
import { LaunchScreen } from "../screens/LaunchScreen";
import { PairingScreen } from "../screens/PairingScreen";
import { SettingsScreen } from "../screens/SettingsScreen";
import { SwitchSessionScreen } from "../screens/SwitchSessionScreen";
import { SubagentConversationScreen } from "../screens/SubagentConversationScreen";
import { TerminalScreen } from "../screens/TerminalScreen";
import { UsageScreen } from "../screens/UsageScreen";
import type { RootStackParamList } from "./types";

const Stack = createNativeStackNavigator<RootStackParamList>();

/** Pairing until the client holds credentials; the paired stack otherwise (including `revoked`, shown on Home). */
export function RootNavigator() {
  const theme = useTheme();
  const { colors } = theme;
  const credentialsLoaded = useClientState((s) => s.credentialsLoaded);
  const unpaired = useClientState((s) => s.connection.kind === "unpaired");

  if (!credentialsLoaded) {
    // Keychain read in flight: plain canvas so neither Pairing nor Home flashes.
    return <View style={{ flex: 1, backgroundColor: colors.canvas }} />;
  }

  const screenOptions: NativeStackNavigationOptions = {
    headerTransparent: true,
    headerBlurEffect: theme.scheme === "dark" ? "systemChromeMaterialDark" : "systemChromeMaterialLight",
    headerStyle: { backgroundColor: colors.header },
    headerShadowVisible: false,
    headerTintColor: colors.icon,
    headerTitleStyle: { fontSize: theme.type.headline.fontSize, fontWeight: "700", color: colors.text },
    headerBackButtonDisplayMode: "minimal",
    contentStyle: { backgroundColor: colors.canvas },
  };

  return (
    <Stack.Navigator screenOptions={screenOptions}>
      {unpaired ? (
        <Stack.Screen name="Pairing" component={PairingScreen} options={{ headerShown: false }} />
      ) : (
        <>
          <Stack.Screen name="Home" component={HomeScreen} options={{ title: "OMP" }} />
          <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: "Settings" }} />
          <Stack.Screen
            name="Usage"
            component={UsageScreen}
            options={{ title: "Usage", headerTransparent: false, headerStyle: { backgroundColor: colors.canvas } }}
          />
          <Stack.Screen name="Conversation" component={ConversationScreen} options={{ title: "" }} />
          {/* Solid header like T3's Review screen: the diff's file headers must not slide under a blur. */}
          <Stack.Screen
            name="Diff"
            component={DiffScreen}
            options={{ title: "", headerTransparent: false, headerStyle: { backgroundColor: colors.canvas } }}
          />
          {/* Same solid header as Diff: a file's first lines must not slide under a blur. */}
          <Stack.Screen
            name="File"
            component={FileScreen}
            options={{ title: "", headerTransparent: false, headerStyle: { backgroundColor: colors.canvas } }}
          />
          <Stack.Screen name="Agents" component={AgentsScreen} options={{ title: "Agents" }} />
          <Stack.Screen name="SubagentConversation" component={SubagentConversationScreen} options={{ title: "Agent" }} />
          <Stack.Screen
            name="Launch"
            component={LaunchScreen}
            options={{ presentation: "modal", title: "New OMP session" }}
          />
          <Stack.Screen
            name="SwitchSession"
            component={SwitchSessionScreen}
            options={{ presentation: "modal", title: "Switch session" }}
          />
          <Stack.Screen
            name="ModelPicker"
            component={ModelPickerSheet}
            options={{ presentation: "modal", title: "Model" }}
          />
          <Stack.Screen
            name="Terminal"
            component={TerminalScreen}
            options={{
              headerTransparent: false,
              headerStyle: { backgroundColor: colors.terminalBg },
              contentStyle: { backgroundColor: colors.terminalBg },
            }}
          />
        </>
      )}
    </Stack.Navigator>
  );
}
