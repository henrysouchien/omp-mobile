import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, useColorScheme } from "react-native";

import { themeForScheme, type ColorScheme, type Theme } from "./theme";

const ThemeContext = createContext<Theme | null>(null);

export interface ThemeProviderProps {
  /** Force a scheme; defaults to the system appearance via `useColorScheme()`. */
  readonly scheme?: ColorScheme;
  /** Supply a fully custom theme; wins over `scheme`. */
  readonly theme?: Theme;
  readonly children: ReactNode;
}

export function ThemeProvider({ scheme, theme, children }: ThemeProviderProps) {
  const system = useColorScheme();
  const resolved = theme ?? themeForScheme(scheme ?? (system === "dark" ? "dark" : "light"));
  return <ThemeContext.Provider value={resolved}>{children}</ThemeContext.Provider>;
}

/**
 * Current theme. Outside a ThemeProvider it follows the system appearance,
 * so primitives render correctly in isolation.
 */
export function useTheme(): Theme {
  const provided = useContext(ThemeContext);
  const system = useColorScheme();
  return provided ?? themeForScheme(system === "dark" ? "dark" : "light");
}

/** Tracks the iOS Reduce Motion setting; shimmer, pulse, and composer morph honor it. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled().then(
      (value) => {
        if (active) setReduced(value);
      },
      () => undefined,
    );
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
  return reduced;
}
