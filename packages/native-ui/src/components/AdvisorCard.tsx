import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import type { ThemeColors } from "../theme";
import { AppText, type TextTone } from "./AppText";
import { Symbol } from "./Symbol";
import { DisclosureChevron, WORK_LOG_LAYOUT_TRANSITION } from "./WorkLogRow";

export type AdvisorSeverity = "nit" | "concern" | "blocker";

/** OMP `AdvisorNote` (tui/src/chat/messages.ts). */
export interface AdvisorCardNote {
  readonly note: string;
  readonly severity?: AdvisorSeverity;
  /** Named advisor; the implicit `default` advisor is unlabeled. */
  readonly advisor?: string;
}

export interface AdvisorCardProps {
  readonly notes: readonly AdvisorCardNote[];
  readonly expanded: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** OMP `COLLAPSED_NOTES` (advisor-message.ts): the card shows three notes until expanded. */
export const ADVISOR_COLLAPSED_NOTES = 3;

/** OMP severity colors: blocker = error, concern = warning, anything else = muted. */
const RAIL: Record<AdvisorSeverity | "none", keyof ThemeColors> = {
  blocker: "errorFg",
  concern: "warningFg",
  nit: "textMuted",
  none: "border",
};
const BADGE_TONE: Record<AdvisorSeverity, TextTone> = { blocker: "danger", concern: "warning", nit: "muted" };

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`;
}

/**
 * OMP `createAdvisorMessageCard` (advisor-message.ts:140-176) in T3's card chrome: `Advisor · N notes · K blockers`,
 * one severity rail per note, three notes until expanded. Reads only the structured notes, never the model-facing
 * `<advisory>` XML, and is styled apart from thinking so a note never reads as the model's own reasoning.
 */
export const AdvisorCard = memo(function AdvisorCard({ notes, expanded, onExpandedChange, style }: AdvisorCardProps) {
  const { colors, space, radii, layout } = useTheme();
  const blockers = notes.filter((note) => note.severity === "blocker").length;
  const hiddenCount = Math.max(0, notes.length - ADVISOR_COLLAPSED_NOTES);
  const canExpand = hiddenCount > 0 && onExpandedChange !== undefined;
  const shown = expanded || !canExpand ? notes : notes.slice(0, ADVISOR_COLLAPSED_NOTES);
  const summary = [plural(notes.length, "note"), blockers > 0 ? plural(blockers, "blocker") : null].filter(Boolean).join(", ");

  return (
    <Animated.View layout={WORK_LOG_LAYOUT_TRANSITION} style={[{ marginBottom: space[2] }, style]}>
      <Pressable
        accessibilityRole={canExpand ? "button" : "summary"}
        accessibilityLabel={`Advisor, ${summary}`}
        accessibilityState={canExpand ? { expanded } : undefined}
        accessibilityHint={canExpand ? `Double tap to ${expanded ? "hide" : "show"} all notes.` : undefined}
        disabled={!canExpand}
        onPress={canExpand ? () => onExpandedChange(!expanded) : undefined}
        style={({ pressed }) => ({
          borderRadius: radii.xl,
          borderCurve: "continuous",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.separator,
          backgroundColor: pressed ? colors.rowHover : colors.surface,
          paddingHorizontal: space[2.5],
          paddingVertical: space[2],
          gap: space[2],
        })}
      >
        <View style={[styles.row, { gap: space[2] }]}>
          <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
            <Symbol name="info.circle" size={14} tintColor={colors.iconMuted} fallbackGlyph="ℹ" />
          </View>
          <AppText variant="footnote" numberOfLines={1} style={styles.fill}>
            <AppText variant="footnote" weight="medium">
              Advisor
            </AppText>
            <AppText variant="footnote" tone="muted">
              {` · ${plural(notes.length, "note")}`}
            </AppText>
            {blockers > 0 ? (
              <AppText variant="footnote" tone="danger">
                {` · ${plural(blockers, "blocker")}`}
              </AppText>
            ) : null}
          </AppText>
          {canExpand ? <DisclosureChevron expanded={expanded} color={colors.chevron} /> : null}
        </View>
        <View style={{ gap: space[2], marginLeft: layout.iconSlot + space[2] }}>
          {shown.map((note, index) => (
            <View key={index} style={[styles.note, { gap: space[2.5] }]}>
              <View style={[styles.rail, { backgroundColor: colors[RAIL[note.severity ?? "none"]] }]} />
              <AppText variant="footnote" style={styles.fill}>
                {note.severity ? (
                  <AppText variant="footnote" weight="medium" tone={BADGE_TONE[note.severity]}>
                    {`${note.severity} `}
                  </AppText>
                ) : null}
                {note.advisor && note.advisor !== "default" ? (
                  <AppText variant="footnote" tone="muted">{`[${note.advisor}] `}</AppText>
                ) : null}
                {note.note}
              </AppText>
            </View>
          ))}
          {canExpand && !expanded ? (
            <AppText variant="caption" tone="muted">
              {`+${plural(hiddenCount, "more note")}`}
            </AppText>
          ) : null}
        </View>
      </Pressable>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  fill: { flex: 1, minWidth: 0 },
  note: { flexDirection: "row", alignItems: "stretch" },
  rail: { width: 2.5, borderRadius: 999, flexShrink: 0 },
});
