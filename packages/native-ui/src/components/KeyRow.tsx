import { useState, type ReactNode } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";

export type TerminalKeyCode =
  | "esc"
  | "tab"
  | "ctrl"
  | "up"
  | "down"
  | "left"
  | "right"
  | "ctrl-c"
  | "ctrl-d"
  | "ctrl-z"
  | "ctrl-l"
  | "paste";

export interface TerminalKeySpec {
  readonly code: TerminalKeyCode;
  readonly label: string;
  readonly accessibilityLabel: string;
}

export const DEFAULT_TERMINAL_KEYS: readonly TerminalKeySpec[] = [
  { code: "esc", label: "Esc", accessibilityLabel: "Escape" },
  { code: "tab", label: "Tab", accessibilityLabel: "Tab" },
  { code: "ctrl", label: "Ctrl", accessibilityLabel: "Control modifier" },
  { code: "ctrl-c", label: "^C", accessibilityLabel: "Control C, interrupt" },
  { code: "up", label: "↑", accessibilityLabel: "Up arrow" },
  { code: "down", label: "↓", accessibilityLabel: "Down arrow" },
  { code: "left", label: "←", accessibilityLabel: "Left arrow" },
  { code: "right", label: "→", accessibilityLabel: "Right arrow" },
  { code: "ctrl-d", label: "^D", accessibilityLabel: "Control D, end of input" },
  { code: "ctrl-z", label: "^Z", accessibilityLabel: "Control Z, suspend" },
  { code: "ctrl-l", label: "^L", accessibilityLabel: "Control L, clear screen" },
  { code: "paste", label: "Paste", accessibilityLabel: "Paste clipboard" },
];

/**
 * First-screen chips; every other key sits behind the trailing 'More' chip. ^C comes before the arrows
 * and chips are tight so all eight fit a 390pt phone beside the 44pt keyboard show/dismiss slot.
 */
export const DEFAULT_PRIMARY_TERMINAL_KEY_CODES: readonly TerminalKeyCode[] = [
  "esc",
  "tab",
  "ctrl",
  "ctrl-c",
  "up",
  "down",
  "left",
  "right",
];

/** T3 ComposerToolbarScroller edge fade. */
const FADE_WIDTH = 18;
const SCROLL_EPSILON = 4;

interface KeyFrame {
  readonly x: number;
  readonly width: number;
}

export interface KeyRowProps {
  readonly onKey: (code: TerminalKeyCode) => void;
  readonly keys?: readonly TerminalKeySpec[];
  /** Highlights the Ctrl chip while the modifier is latched. */
  readonly ctrlActive?: boolean;
  /** Codes shown before 'More' is expanded; the rest of `keys` follow when expanded. */
  readonly primaryKeyCodes?: readonly TerminalKeyCode[];
  /** Controlled 'More' state (persist it in the app); uncontrolled when omitted. */
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  /**
   * Draws a key with the app's own control instead of a chip (it sits in the same hit frame); undefined keeps
   * the chip. For a key only a native control can serve, e.g. iOS's paste button, which reads the clipboard
   * without the consent a chip's own read needs.
   */
  readonly renderKey?: (key: TerminalKeySpec) => ReactNode | undefined;
  /** Pinned right of the scrolling chips (after the fade), e.g. the keyboard show/dismiss chip. */
  readonly trailing?: ReactNode;
  /** Applied last to the outer row view. */
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Terminal extra-keys row: 36pt chips in 44pt hit frames, horizontally scrolling with edge fades
 * while overflowing, and a trailing 'More' chip revealing the secondary keys. Taps never dismiss
 * the keyboard.
 */
export function KeyRow({
  onKey,
  keys = DEFAULT_TERMINAL_KEYS,
  ctrlActive = false,
  primaryKeyCodes = DEFAULT_PRIMARY_TERMINAL_KEY_CODES,
  expanded,
  onExpandedChange,
  renderKey,
  trailing,
  style,
}: KeyRowProps) {
  const theme = useTheme();
  const { colors } = theme;
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const isExpanded = expanded ?? uncontrolledExpanded;
  const primary = keys.filter((key) => primaryKeyCodes.includes(key.code));
  const hasSecondary = primary.length < keys.length;
  const visible = isExpanded || !hasSecondary ? keys : primary;

  const [metrics, setMetrics] = useState({ contentWidth: 0, offsetX: 0, viewportWidth: 0 });
  // Content-space frames of keys drawn by `renderKey`. iOS ignores taps on a system control (the paste
  // button) that another view covers, so a fade is not drawn while it would lie over one of them.
  const [nativeKeyFrames, setNativeKeyFrames] = useState<Partial<Record<TerminalKeyCode, KeyFrame>>>({});
  const coversNativeKey = (start: number, end: number) =>
    visible.some((key) => {
      const frame = nativeKeyFrames[key.code];
      return frame !== undefined && frame.x < end && frame.x + frame.width > start;
    });
  const maxOffset = Math.max(0, metrics.contentWidth - metrics.viewportWidth);
  const viewportEnd = metrics.offsetX + metrics.viewportWidth;
  const showLeftFade =
    metrics.offsetX > SCROLL_EPSILON && !coversNativeKey(metrics.offsetX, metrics.offsetX + FADE_WIDTH);
  const showRightFade =
    metrics.offsetX < maxOffset - SCROLL_EPSILON && !coversNativeKey(viewportEnd - FADE_WIDTH, viewportEnd);
  const onLayout = (event: LayoutChangeEvent) => {
    const viewportWidth = event.nativeEvent.layout.width;
    setMetrics((current) =>
      current.viewportWidth === viewportWidth ? current : { ...current, viewportWidth },
    );
  };
  const onContentSizeChange = (contentWidth: number) => {
    setMetrics((current) =>
      current.contentWidth === contentWidth ? current : { ...current, contentWidth },
    );
  };
  // Also on drag and momentum end: throttled scroll events can drop the last offset, leaving a fade drawn
  // over the chips at the position the row comes to rest.
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offsetX = event.nativeEvent.contentOffset.x;
    setMetrics((current) =>
      Math.abs(current.offsetX - offsetX) < 1 ? current : { ...current, offsetX },
    );
  };
  const onNativeKeyLayout = (code: TerminalKeyCode, event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    setNativeKeyFrames((current) => {
      const frame = current[code];
      return frame?.x === x && frame.width === width ? current : { ...current, [code]: { x, width } };
    });
  };

  const toggleExpanded = () => {
    const next = !isExpanded;
    if (expanded === undefined) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };

  const opaque = colors.chrome;
  // Same color at alpha 0, so the fade never tints toward black.
  const clear = /^#[0-9a-f]{6}$/i.test(opaque) ? `${opaque}00` : "transparent";

  const chip = (
    id: string,
    label: string,
    accessibilityLabel: string,
    onPress: () => void,
    state: { selected?: boolean; expanded?: boolean } | undefined,
    latched: boolean,
    muted: boolean,
  ) => (
    <Pressable
      key={id}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={state}
      onPress={onPress}
      style={({ pressed }) => [
        styles.hit,
        { height: theme.layout.keyChipHit, opacity: pressed ? theme.motion.pressedOpacity : 1 },
      ]}
    >
      <View
        style={[
          styles.chip,
          {
            height: theme.layout.keyChipHeight,
            minWidth: theme.layout.keyChipHeight,
            paddingHorizontal: theme.space[2],
            borderRadius: theme.radii.control,
            backgroundColor: latched ? colors.text : colors.grouped,
          },
        ]}
      >
        <AppText
          variant="label"
          weight="medium"
          mono={!muted}
          style={{ color: latched ? colors.canvas : muted ? colors.textMuted : colors.text }}
        >
          {label}
        </AppText>
      </View>
    </Pressable>
  );

  return (
    <View
      style={[
        styles.row,
        {
          backgroundColor: colors.chrome,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: colors.border,
        },
        style,
      ]}
    >
      <View style={styles.viewport}>
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="always"
          showsHorizontalScrollIndicator={false}
          onLayout={onLayout}
          onContentSizeChange={onContentSizeChange}
          onScroll={onScroll}
          onScrollEndDrag={onScroll}
          onMomentumScrollEnd={onScroll}
          scrollEventThrottle={16}
          style={styles.scroller}
          contentContainerStyle={{
            paddingLeft: theme.layout.gutterPhone,
            // At least the fade's width, so the last chip at scroll end stays clear of it.
            paddingRight: Math.max(theme.layout.gutterPhone, FADE_WIDTH),
            gap: theme.space[1],
            alignItems: "center",
          }}
        >
          {visible.map((key) => {
            const custom = renderKey?.(key);
            if (custom !== undefined) {
              return (
                <View
                  key={key.code}
                  onLayout={(event) => onNativeKeyLayout(key.code, event)}
                  style={[styles.hit, { height: theme.layout.keyChipHit }]}
                >
                  {custom}
                </View>
              );
            }
            const isCtrl = key.code === "ctrl";
            const latched = isCtrl && ctrlActive;
            return chip(
              key.code,
              key.label,
              key.accessibilityLabel,
              () => onKey(key.code),
              isCtrl ? { selected: latched } : undefined,
              latched,
              false,
            );
          })}
          {hasSecondary
            ? chip(
                "more",
                isExpanded ? "Less" : "More",
                isExpanded ? "Fewer keys" : "More keys",
                toggleExpanded,
                { expanded: isExpanded },
                false,
                true,
              )
            : null}
        </ScrollView>
        {showLeftFade ? (
          <View
            pointerEvents="none"
            style={[
              styles.fade,
              {
                left: 0,
                experimental_backgroundImage: `linear-gradient(to right, ${opaque} 0%, ${clear} 100%)`,
              },
            ]}
          />
        ) : null}
        {showRightFade ? (
          <View
            pointerEvents="none"
            style={[
              styles.fade,
              {
                right: 0,
                experimental_backgroundImage: `linear-gradient(to right, ${clear} 0%, ${opaque} 100%)`,
              },
            ]}
          />
        ) : null}
      </View>
      {trailing ? <View style={{ paddingRight: theme.layout.gutterPhone }}>{trailing}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  viewport: { flex: 1, minWidth: 0, position: "relative" },
  scroller: { flexGrow: 0 },
  hit: { alignItems: "center", justifyContent: "center" },
  chip: { alignItems: "center", justifyContent: "center", borderCurve: "continuous" },
  fade: { position: "absolute", top: 0, bottom: 0, width: FADE_WIDTH },
});
