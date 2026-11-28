import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { SelectableText } from "./SelectableText";
import { Symbol } from "./Symbol";
import {
  DisclosureChevron,
  WORK_DETAIL_INSET,
  WORK_LOG_DETAIL_ENTER,
  WORK_LOG_DETAIL_EXIT,
  WORK_LOG_LAYOUT_TRANSITION,
} from "./WorkLogRow";

/** One file of LSP diagnostics (OMP `LateDiagnosticsFile`). */
export interface DiagnosticsFile {
  readonly path: string;
  /** `2 errors, 1 warning`. */
  readonly summary?: string;
  readonly errored?: boolean;
  readonly messages?: readonly string[];
}

export interface DiagnosticsListProps {
  /** `Late diagnostics`. */
  readonly title: string;
  readonly files: readonly DiagnosticsFile[];
  readonly expanded: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * OMP's diagnostics tree (`formatDiagnostics`, late-diagnostics-message.ts) as a T3 work-log row: title and
 * file summaries collapsed, each file's messages under it when expanded. Error-level files tint the row.
 */
export const DiagnosticsList = memo(function DiagnosticsList({
  title,
  files,
  expanded,
  onExpandedChange,
  style,
}: DiagnosticsListProps) {
  const { colors, space, layout, radii, codeSurface } = useTheme();
  const errored = files.some((file) => file.errored);
  const tint = errored ? colors.errorFg : colors.warningFg;
  const canExpand = onExpandedChange !== undefined && files.some((file) => (file.messages?.length ?? 0) > 0);
  const summary = files
    .map((file) => file.summary)
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(", ");

  return (
    <Animated.View layout={WORK_LOG_LAYOUT_TRANSITION} style={[styles.clip, { marginBottom: space[2] }, style]}>
      <Pressable
        accessibilityRole={canExpand ? "button" : "text"}
        accessibilityLabel={summary ? `${title}, ${summary}` : title}
        accessibilityState={canExpand ? { expanded } : undefined}
        disabled={!canExpand}
        hitSlop={4}
        onPress={canExpand ? () => onExpandedChange(!expanded) : undefined}
        style={({ pressed }) => [
          styles.row,
          {
            minHeight: layout.workRowMin,
            gap: space[1.5],
            paddingHorizontal: space[0.5],
            borderRadius: radii.sm,
            backgroundColor: pressed ? colors.rowHover : "transparent",
          },
        ]}
      >
        <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
          <Symbol
            name={errored ? "xmark.octagon" : "exclamationmark.triangle"}
            size={14}
            tintColor={tint}
            fallbackGlyph={errored ? "×" : "!"}
          />
        </View>
        <AppText variant="footnote" numberOfLines={1} style={styles.fill}>
          <AppText variant="footnote" tone={errored ? "danger" : "warning"}>
            {title}
          </AppText>
          {summary ? <AppText variant="footnote" tone="muted">{` · ${summary}`}</AppText> : null}
        </AppText>
        <View style={styles.chevronSlot}>
          {canExpand ? <DisclosureChevron expanded={expanded} color={colors.chevron} /> : null}
        </View>
      </Pressable>
      <View
        style={{
          marginLeft: WORK_DETAIL_INSET,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderLeftColor: colors.border,
          paddingLeft: space[3],
          gap: space[1.5],
        }}
      >
        {files.map((file) => (
          <View key={file.path} style={{ gap: 2 }}>
            <AppText variant="caption" numberOfLines={1}>
              <AppText variant="caption" mono tone={file.errored ? "danger" : "default"}>
                {file.path}
              </AppText>
              {file.summary ? <AppText variant="caption" tone="muted">{`  ${file.summary}`}</AppText> : null}
            </AppText>
            {expanded && file.messages && file.messages.length > 0 ? (
              <Animated.View entering={WORK_LOG_DETAIL_ENTER} exiting={WORK_LOG_DETAIL_EXIT}>
                <SelectableText
                  mono
                  variant="micro"
                  style={{ color: colors.textMuted, lineHeight: codeSurface.blockLineHeight - 2 }}
                >
                  {file.messages.join("\n")}
                </SelectableText>
              </Animated.View>
            ) : null}
          </View>
        ))}
      </View>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  fill: { flex: 1, minWidth: 0 },
  chevronSlot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
});
