import { StyleSheet, View, type ColorValue, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";

export interface DividerProps {
  /** Leading inset (horizontal) or top inset (vertical). */
  readonly inset?: number;
  readonly vertical?: boolean;
  /** Defaults to the theme separator (border @ 55%). */
  readonly color?: ColorValue;
  readonly style?: StyleProp<ViewStyle>;
}

/** Hairline separator. */
export function Divider({ inset = 0, vertical = false, color, style }: DividerProps) {
  const theme = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={[
        { backgroundColor: color ?? theme.colors.separator },
        vertical
          ? { width: StyleSheet.hairlineWidth, alignSelf: "stretch", marginTop: inset }
          : { height: StyleSheet.hairlineWidth, marginLeft: inset },
        style,
      ]}
    />
  );
}
