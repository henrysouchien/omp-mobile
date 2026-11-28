import type { ReactNode, Ref } from "react";
import { StyleSheet, View, type ColorValue, type ViewProps } from "react-native";

import { useTheme } from "../ThemeProvider";

export interface GlassSurfaceProps extends ViewProps {
  readonly ref?: Ref<View>;
  readonly children?: ReactNode;
  /**
   * Mirrors expo-glass-effect's `glassEffectStyle`. In this blur-free fallback,
   * `regular` uses the frosted fallback fill, `clear` the lighter glass fill,
   * and `none` no fill.
   */
  readonly glassEffectStyle?: "clear" | "regular" | "none";
  /** Tint layered over the surface fill. */
  readonly tintColor?: ColorValue;
  /** `none` drops the hairline border and shadow. */
  readonly chrome?: "default" | "none";
  /** Overrides the fill color chosen from `glassEffectStyle`. */
  readonly fallbackColor?: ColorValue;
  /** Corner radius; defaults to the composer card radius. */
  readonly radius?: number;
}

/**
 * Translucent surface with a hairline border. Prop shape matches T3's GlassSurface
 * so a native Liquid Glass implementation can replace this without touching callers.
 */
export function GlassSurface({
  ref,
  children,
  glassEffectStyle = "regular",
  tintColor,
  chrome = "default",
  fallbackColor,
  radius,
  style,
  ...props
}: GlassSurfaceProps) {
  const theme = useTheme();
  const fill =
    fallbackColor ??
    (glassEffectStyle === "regular"
      ? theme.colors.glassFallback
      : glassEffectStyle === "clear"
        ? theme.colors.glassSurface
        : "transparent");
  const withChrome = chrome !== "none";

  return (
    <View
      {...props}
      ref={ref}
      style={[
        {
          backgroundColor: fill,
          borderRadius: radius ?? theme.radii.composerExpanded,
          borderCurve: "continuous",
          borderWidth: withChrome ? StyleSheet.hairlineWidth : 0,
          borderColor: withChrome ? theme.colors.composerBorder : "transparent",
        },
        withChrome ? theme.shadows.glass : null,
        style,
      ]}
    >
      {tintColor !== undefined ? (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: tintColor, borderRadius: radius ?? theme.radii.composerExpanded },
          ]}
        />
      ) : null}
      {children}
    </View>
  );
}
