import { memo } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";

export interface RecapRowProps {
  readonly text: string;
  readonly style?: StyleProp<ViewStyle>;
}

/** Quiet plain-text context, separate from transcript turns and notices. */
export const RecapRow = memo(function RecapRow({ text, style }: RecapRowProps) {
  const { space } = useTheme();
  return (
    <View style={[{ paddingVertical: space[3], paddingHorizontal: space[1] }, style]}>
      <AppText variant="footnote" tone="muted" style={styles.text} selectable>
        {`※ recap: ${text}`}
      </AppText>
    </View>
  );
});

const styles = StyleSheet.create({
  text: { fontStyle: "italic" },
});
