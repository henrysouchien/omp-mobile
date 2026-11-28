import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { SelectableText } from "./SelectableText";
import { Symbol } from "./Symbol";
import { DisclosureChevron, WORK_LOG_LAYOUT_TRANSITION } from "./WorkLogRow";

/** OMP IRC custom types: `irc:incoming` / `irc:autoreply` / `irc:relay` / `irc:workpool`. */
export type IrcDirection = "incoming" | "autoreply" | "relay" | "workpool";

export interface IrcCardProps {
  readonly direction: IrcDirection;
  readonly from?: string;
  readonly to?: string;
  readonly pool?: string;
  /** Workpool delivery mode. */
  readonly mode?: string;
  readonly body: string;
  /** The message answers an earlier one. */
  readonly reply?: boolean;
  readonly expanded: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** Body lines while collapsed. */
const COLLAPSED_LINES = 2;
/** Roughly two phone lines of caption text; longer bodies can expand. */
const COLLAPSED_CHARS = 110;

/** OMP `createIrcMessageCard` titles (tools/wait.ts:528-536). */
export function ircTitle({ direction, from, to, pool }: Pick<IrcCardProps, "direction" | "from" | "to" | "pool">): string {
  const sender = from?.trim() || "?";
  const target = to?.trim() || "?";
  switch (direction) {
    case "incoming":
      return `IRC ← ${sender}`;
    case "autoreply":
      return `IRC → ${target}`;
    case "workpool":
      return `Pool ${pool?.trim() || "?"} → ${target}`;
    case "relay":
      return `IRC ${sender} → ${target}`;
  }
}

/**
 * OMP's IRC card in T3's card chrome: `IRC ← from` title with dim meta (auto / mode / reply), body clamped to two
 * lines until expanded. The body is the peer's message, not the model-facing envelope around it.
 */
export const IrcCard = memo(function IrcCard({
  direction,
  from,
  to,
  pool,
  mode,
  body,
  reply = false,
  expanded,
  onExpandedChange,
  style,
}: IrcCardProps) {
  const { colors, space, radii, layout } = useTheme();
  const title = ircTitle({ direction, from, to, pool });
  const meta = [direction === "autoreply" ? "auto" : null, direction === "workpool" ? mode : null, reply ? "reply" : null]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" · ");
  const text = body.trim();
  const canExpand =
    onExpandedChange !== undefined && (text.split("\n").length > COLLAPSED_LINES || text.length > COLLAPSED_CHARS);

  return (
    <Animated.View layout={WORK_LOG_LAYOUT_TRANSITION} style={[{ marginBottom: space[2] }, style]}>
      <Pressable
        accessibilityRole={canExpand ? "button" : "text"}
        accessibilityLabel={`${title}${meta ? `, ${meta}` : ""}. ${text}`}
        accessibilityState={canExpand ? { expanded } : undefined}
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
          gap: space[1],
        })}
      >
        <View style={[styles.row, { gap: space[2] }]}>
          <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
            <Symbol name="bubble.left.and.bubble.right" size={14} tintColor={colors.iconMuted} fallbackGlyph="#" />
          </View>
          <AppText variant="footnote" weight="medium" numberOfLines={1} style={styles.shrink}>
            {title}
          </AppText>
          {meta ? (
            <AppText variant="caption" tone="muted" numberOfLines={1} style={styles.noShrink}>
              {meta}
            </AppText>
          ) : null}
          <View style={styles.fill} />
          {canExpand ? <DisclosureChevron expanded={expanded} color={colors.chevron} /> : null}
        </View>
        {text ? (
          expanded ? (
            <SelectableText variant="caption" style={{ color: colors.textSecondary, marginLeft: layout.iconSlot + space[2] }}>
              {text}
            </SelectableText>
          ) : (
            <AppText
              variant="caption"
              tone="secondary"
              numberOfLines={COLLAPSED_LINES}
              style={{ marginLeft: layout.iconSlot + space[2] }}
            >
              {text}
            </AppText>
          )
        ) : null}
      </Pressable>
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  shrink: { flexShrink: 1, minWidth: 0 },
  noShrink: { flexShrink: 0 },
  fill: { flex: 1 },
});
