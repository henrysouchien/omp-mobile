import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { useTheme } from "../ThemeProvider";
import { fileChipSymbol } from "../markdown/parse";
import { AppText } from "./AppText";
import { GlassSurface } from "./GlassSurface";
import { Symbol } from "./Symbol";

/** T3 `ComposerCommandPopover`: popover corner radius and the list's `max-h-[180px]`. */
const POPOVER_RADIUS = 16;
const LIST_MAX_HEIGHT = 180;

export interface MentionPopoverItem {
  /** Row identity; defaults to `label`. */
  readonly key?: string;
  /** Primary text, e.g. a path relative to the workspace root. */
  readonly label: string;
  /** Muted trailing text on the same line. */
  readonly detail?: string;
  readonly kind: "file" | "dir";
  /** VoiceOver name, e.g. "File docs/PLAN.md"; defaults to the kind, the label and the detail. */
  readonly accessibilityLabel?: string;
}

export interface MentionPopoverProps {
  /** Uppercased micro header, e.g. "Files". */
  readonly header: string;
  readonly items: readonly MentionPopoverItem[];
  readonly onPick: (item: MentionPopoverItem, index: number) => void;
  /** Menu label for VoiceOver; defaults to `header`. */
  readonly accessibilityLabel?: string;
}

/**
 * Suggestion list above the composer for an `@` mention (T3's composer popover): the command palette's glass card
 * (r=16, "FILES"-style micro header, list capped at 180 pt) with single-line rows between hairlines — a folder or
 * file-type glyph (the file chip's symbol), the label, and an optional muted detail. Rows are buttons at least 44 pt
 * tall under a header VoiceOver announces. Lays out at the phone gutter; renders nothing without items.
 */
export function MentionPopover({ header, items, onPick, accessibilityLabel }: MentionPopoverProps) {
  const theme = useTheme();
  const { colors, space, layout } = theme;
  if (items.length === 0) return null;
  return (
    <View style={{ paddingHorizontal: layout.gutterPhone }}>
      {/* The blur-free glass fallback's frosted fill keeps rows legible over the transcript. */}
      <GlassSurface
        radius={POPOVER_RADIUS}
        accessibilityRole="menu"
        accessibilityLabel={accessibilityLabel ?? header}
        style={styles.surface}
      >
        <AppText
          variant="micro"
          weight="bold"
          tone="muted"
          accessibilityRole="header"
          style={[styles.header, { paddingHorizontal: space[4], paddingTop: space[3], paddingBottom: space[1] }]}
        >
          {header}
        </AppText>
        <ScrollView
          style={{ maxHeight: LIST_MAX_HEIGHT }}
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
        >
          {items.map((item, index) => (
            <Pressable
              key={item.key ?? item.label}
              accessibilityRole="button"
              accessibilityLabel={
                item.accessibilityLabel ??
                `${item.kind === "dir" ? "Folder" : "File"} ${item.label}${item.detail ? `, ${item.detail}` : ""}`
              }
              onPress={() => onPick(item, index)}
              style={({ pressed }) => [
                styles.row,
                {
                  minHeight: layout.hit,
                  gap: space[3],
                  paddingHorizontal: space[4],
                  paddingVertical: space[2.5],
                  borderColor: colors.border,
                  borderBottomWidth: index === items.length - 1 ? 0 : StyleSheet.hairlineWidth,
                  opacity: pressed ? theme.motion.pressedOpacity : 1,
                },
              ]}
            >
              <Symbol
                name={item.kind === "dir" ? "folder" : fileChipSymbol(item.label)}
                size={14}
                tintColor={colors.iconMuted}
                fallbackGlyph={item.kind === "dir" ? "▤" : "≡"}
              />
              <AppText
                variant="body"
                weight="medium"
                numberOfLines={1}
                ellipsizeMode="head"
                style={item.detail ? styles.labelWithDetail : styles.label}
              >
                {item.label}
              </AppText>
              {item.detail ? (
                <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.detail}>
                  {item.detail}
                </AppText>
              ) : null}
            </Pressable>
          ))}
        </ScrollView>
      </GlassSurface>
    </View>
  );
}

const styles = StyleSheet.create({
  surface: { overflow: "hidden" },
  header: { textTransform: "uppercase", letterSpacing: 0.8 },
  row: { flexDirection: "row", alignItems: "center" },
  label: { flex: 1, minWidth: 0 },
  labelWithDetail: { flexShrink: 1, maxWidth: "70%" },
  detail: { flex: 1, minWidth: 0 },
});
