import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText, FONT_SCALE_CAPS } from "./AppText";
import { Symbol } from "./Symbol";

export interface SkillChipProps {
  /** Skill name; the chip reads `/skill:<name>` like OMP's composer token. */
  readonly name: string;
  /** Lines of the loaded SKILL.md prompt. */
  readonly lineCount?: number;
  readonly style?: StyleProp<ViewStyle>;
}

/** OMP's skill soft-pill chip (`skillChipLabel`, skill-message.ts) for a user bubble that invoked a skill. */
export function SkillChip({ name, lineCount, style }: SkillChipProps) {
  const { colors, space } = useTheme();
  const label = `/skill:${name}`;
  const lines = lineCount === undefined ? undefined : `${lineCount} ${lineCount === 1 ? "line" : "lines"}`;
  return (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={lines ? `Skill ${name}, ${lines}` : `Skill ${name}`}
      style={[styles.row, { gap: space[1.5] }, style]}
    >
      <View
        style={[
          styles.pill,
          { backgroundColor: colors.markdownFileChipBg, paddingHorizontal: space[2], paddingVertical: 2, gap: space[1] },
        ]}
      >
        <Symbol name="sparkles" size={11} tintColor={colors.markdownFileChipFg} fallbackGlyph="✦" />
        <AppText
          variant="caption"
          weight="medium"
          numberOfLines={1}
          maxFontSizeMultiplier={FONT_SCALE_CAPS.pill}
          style={{ color: colors.markdownFileChipFg }}
        >
          {label}
        </AppText>
      </View>
      {lines ? (
        <AppText variant="micro" numberOfLines={1} style={{ color: colors.userBubbleForegroundMuted }}>
          {lines}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start" },
  pill: { flexDirection: "row", alignItems: "center", borderRadius: 999 },
});
