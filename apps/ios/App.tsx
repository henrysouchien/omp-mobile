import { useRef } from "react";
import { useWindowDimensions } from "react-native";
import { StatusBar } from "expo-status-bar";
import {
  DarkTheme,
  DefaultTheme,
  NavigationContainer,
  type NavigationState,
  type Theme as NavigationTheme,
} from "@react-navigation/native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { ThemeProvider, useTheme } from "@omp-mobile/native-ui";

import { ClientProvider } from "./src/client/ClientProvider";
import { PairLinkProvider } from "./src/client/PairLinkProvider";
import { RootNavigator } from "./src/navigation/RootNavigator";

/** React Navigation chrome in T3 tokens: canvas background, hairline borders, blue only for primary. */
function ThemedNavigation() {
  const theme = useTheme();
  // RN 0.86 Fabric re-measures text when Dynamic Type changes, but the next React commit reuses React's
  // pre-change shadow nodes, so rows snap back to their old-size layout under larger text. Keying
  // the navigator on the font scale remounts the screens at the new size; the stack is restored.
  const { fontScale } = useWindowDimensions();
  const navigationState = useRef<NavigationState | undefined>(undefined);
  const base = theme.scheme === "dark" ? DarkTheme : DefaultTheme;
  const navigationTheme: NavigationTheme = {
    ...base,
    colors: {
      ...base.colors,
      primary: theme.colors.primary,
      background: theme.colors.canvas,
      card: theme.colors.canvas,
      text: theme.colors.text,
      border: theme.colors.border,
      notification: theme.colors.error,
    },
  };
  return (
    <NavigationContainer
      key={fontScale}
      theme={navigationTheme}
      initialState={navigationState.current}
      onStateChange={(state) => {
        navigationState.current = state;
      }}
    >
      <StatusBar style={theme.scheme === "dark" ? "light" : "dark"} />
      <RootNavigator />
    </NavigationContainer>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <SafeAreaProvider>
        <KeyboardProvider>
          <ClientProvider>
            <PairLinkProvider>
              <ThemedNavigation />
            </PairLinkProvider>
          </ClientProvider>
        </KeyboardProvider>
      </SafeAreaProvider>
    </ThemeProvider>
  );
}
