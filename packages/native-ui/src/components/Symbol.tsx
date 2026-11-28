import type { ComponentType, ReactNode } from "react";
import {
  Platform,
  StyleSheet,
  Text,
  View,
  type ColorValue,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { useTheme } from "../ThemeProvider";

// Metro resolves `require` natively; declared locally so this package needs no Node typings.
declare const require: (id: string) => unknown;

export type SymbolWeight =
  | "ultraLight"
  | "thin"
  | "light"
  | "regular"
  | "medium"
  | "semibold"
  | "bold"
  | "heavy"
  | "black";

/** Structural subset of expo-symbols' SymbolView props used here. */
interface SymbolViewLikeProps {
  readonly name: string;
  readonly size?: number;
  readonly tintColor?: ColorValue;
  readonly type?: "monochrome";
  readonly weight?: SymbolWeight;
  readonly fallback?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

function loadSymbolView(): ComponentType<SymbolViewLikeProps> | null {
  if (Platform.OS !== "ios") return null;
  try {
    // Optional peer: Metro treats a require inside try/catch as an optional dependency.
    const mod = require("expo-symbols") as { SymbolView?: ComponentType<SymbolViewLikeProps> };
    return mod.SymbolView ?? null;
  } catch {
    return null;
  }
}

const NativeSymbolView = loadSymbolView();

/** Text glyphs used when SF Symbols are unavailable (Android, web, tests, missing module). */
export const SYMBOL_FALLBACK_GLYPHS: Readonly<Record<string, string>> = {
  "arrow.up": "↑",
  "arrow.down": "↓",
  "arrow.left": "←",
  "arrow.right": "→",
  "chevron.up": "⌃",
  "chevron.down": "⌄",
  "chevron.left": "‹",
  "chevron.right": "›",
  "stop.fill": "■",
  plus: "+",
  xmark: "×",
  checkmark: "✓",
  "exclamationmark.triangle": "!",
  "xmark.circle": "×",
  "ellipsis": "…",
  terminal: ">_",
  "doc.text": "≡",
  pencil: "✎",
  magnifyingglass: "⌕",
  wrench: "⚒",
  "wrench.and.screwdriver": "⚒",
  brain: "◌",
  paperclip: "+",
  "gearshape": "⚙",
  "keyboard": "⌨",
  "keyboard.chevron.compact.down": "⌄",
  "doc.on.clipboard": "⎘",
  "square.and.pencil": "✎",
  "circle.fill": "●",
};

export interface SymbolProps {
  /** SF Symbol name, e.g. "arrow.up", "chevron.right". */
  readonly name: string;
  readonly size?: number;
  /** Monochrome tint; defaults to the theme icon color. */
  readonly tintColor?: ColorValue;
  readonly weight?: SymbolWeight;
  /** Glyph used when SF Symbols are unavailable; defaults to a built-in mapping or "•". */
  readonly fallbackGlyph?: string;
  readonly accessibilityLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function Symbol({
  name,
  size = 16,
  tintColor,
  weight = "regular",
  fallbackGlyph,
  accessibilityLabel,
  style,
}: SymbolProps) {
  const theme = useTheme();
  const tint = tintColor ?? theme.colors.icon;
  const glyph = (
    <Text
      allowFontScaling={false}
      style={[
        styles.glyph,
        {
          color: tint,
          fontSize: Math.round(size * 0.9),
          lineHeight: size,
          fontWeight: weight === "semibold" || weight === "bold" ? "600" : "400",
        },
      ]}
    >
      {fallbackGlyph ?? SYMBOL_FALLBACK_GLYPHS[name] ?? "•"}
    </Text>
  );

  return (
    <View
      accessible={accessibilityLabel !== undefined}
      accessibilityLabel={accessibilityLabel}
      accessibilityElementsHidden={accessibilityLabel === undefined}
      importantForAccessibility={accessibilityLabel === undefined ? "no-hide-descendants" : "auto"}
      style={[styles.box, { width: size, height: size }, style]}
    >
      {NativeSymbolView ? (
        <NativeSymbolView
          name={name}
          size={size}
          tintColor={tint}
          type="monochrome"
          weight={weight}
          fallback={glyph}
          style={{ width: size, height: size }}
        />
      ) : (
        glyph
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: "center", justifyContent: "center" },
  glyph: { textAlign: "center", includeFontPadding: false },
});
