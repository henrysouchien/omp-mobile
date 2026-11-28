import { memo, useState } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import type { ThemeColors } from "../theme";
import { AppText } from "./AppText";
import { Symbol } from "./Symbol";
import { DisclosureChevron } from "./WorkLogRow";

export type StatusRowTone = "success" | "failure" | "neutral";

export interface StatusRowProps {
  /** What happened: `Tangent dispatched`, `Supervised process failed`. */
  readonly label: string;
  readonly tone: StatusRowTone;
  /** Bracketed kind after the label, e.g. `[task]`. */
  readonly tag?: string;
  /** The thing it happened to (job id, process name), emphasized. */
  readonly subject?: string;
  /** Trailing dim detail after a dash: the dispatched work's preview. */
  readonly detail?: string;
  /** Process exit code, shown as `(exit N)`. */
  readonly exitCode?: number;
  /** Formatted duration, shown last in parentheses. */
  readonly duration?: string;
  /** SF Symbol overriding the tone's glyph. */
  readonly icon?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const TONE: Record<StatusRowTone, { readonly fg: keyof ThemeColors; readonly icon: string; readonly glyph: string }> = {
  success: { fg: "successFg", icon: "checkmark.circle", glyph: "✓" },
  failure: { fg: "errorFg", icon: "xmark.circle", glyph: "×" },
  neutral: { fg: "iconMuted", icon: "arrow.up.forward.circle", glyph: "↗" },
};

/**
 * OMP's transcript status line (`TranscriptStatusBlock`: `✓ Supervised process completed <name> (exit 0) (4s)`,
 * `Tangent dispatched [task] <id> — work`) as a T3 work-log-height row: tone glyph in the icon slot, muted label,
 * emphasized subject, dim exit/duration, and the work preview on up to two lines under it. Tapping wraps the
 * headline and shows the whole preview. The model-facing notice behind it is not shown.
 */
export const StatusRow = memo(function StatusRow({
  label,
  tone,
  tag,
  subject,
  detail,
  exitCode,
  duration,
  icon,
  style,
}: StatusRowProps) {
  const { colors, space, layout, radii } = useTheme();
  const [expanded, setExpanded] = useState(false);
  const glyph = TONE[tone];
  const exit = exitCode === undefined ? undefined : `(exit ${exitCode})`;
  const facts = [tag, subject, exit, duration ? `(${duration})` : undefined].filter(
    (part): part is string => part !== undefined && part.length > 0,
  );
  const work = detail?.trim();
  // Anything past the label can be cut by a narrow phone; tapping wraps the whole line and the full work.
  const canExpand = facts.length > 0 || (work !== undefined && work.length > 0);
  return (
    <Pressable
      accessibilityRole={canExpand ? "button" : "text"}
      accessibilityLabel={[label, ...facts, work ? `— ${work}` : undefined].filter(Boolean).join(" ")}
      accessibilityState={canExpand ? { expanded } : undefined}
      disabled={!canExpand}
      hitSlop={4}
      onPress={() => setExpanded((open) => !open)}
      style={({ pressed }) => [
        {
          minHeight: layout.workRowMin,
          paddingHorizontal: space[0.5],
          marginBottom: space[2],
          borderRadius: radii.sm,
          backgroundColor: pressed ? colors.rowHover : "transparent",
        },
        style,
      ]}
    >
      <View style={[styles.row, { minHeight: layout.workRowMin, gap: space[1.5] }]}>
        <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
          <Symbol
            name={icon ?? glyph.icon}
            size={14}
            tintColor={colors[glyph.fg]}
            fallbackGlyph={icon ? undefined : glyph.glyph}
          />
        </View>
        {/* Exit code and duration sit on the headline, before the work preview, so a long preview never hides them. */}
        <AppText variant="footnote" numberOfLines={expanded ? undefined : 1} style={styles.fill}>
          <AppText variant="footnote" tone={tone === "failure" ? "danger" : "muted"}>
            {label}
          </AppText>
          {tag ? <AppText variant="footnote" tone="muted">{` ${tag}`}</AppText> : null}
          {subject ? <AppText variant="footnote">{` ${subject}`}</AppText> : null}
          {exit ? <AppText variant="footnote" tone="muted">{` ${exit}`}</AppText> : null}
          {duration ? <AppText variant="footnote" tone="muted">{` (${duration})`}</AppText> : null}
        </AppText>
        {canExpand ? (
          <View style={styles.chevronSlot}>
            <DisclosureChevron expanded={expanded} color={colors.chevron} />
          </View>
        ) : null}
      </View>
      {work ? (
        <AppText
          variant="caption"
          tone="muted"
          numberOfLines={expanded ? undefined : 2}
          style={{ marginLeft: layout.iconSlot + space[1.5], marginBottom: space[1] }}
        >
          {work}
        </AppText>
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  fill: { flex: 1, minWidth: 0 },
  chevronSlot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
});
