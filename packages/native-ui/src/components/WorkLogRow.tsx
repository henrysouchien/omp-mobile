import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ColorValue,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  LinearTransition,
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { useReducedMotion, useTheme } from "../ThemeProvider";
import { motion } from "../theme";
import { AppText, FONT_SCALE_CAPS } from "./AppText";
import { COPY_FEEDBACK_MS, copyToClipboard } from "./CodeBlock";
import { SelectableText } from "./SelectableText";
import { Symbol } from "./Symbol";

// T3 thread-work-log.tsx: disclosure 180ms, detail fades in over 140ms and out over 120ms.
export const WORK_LOG_LAYOUT_TRANSITION = LinearTransition.duration(motion.disclosure);
export const WORK_LOG_DETAIL_ENTER = FadeIn.duration(140);
export const WORK_LOG_DETAIL_EXIT = FadeOut.duration(120);
/** Icon slot (24) + gap (≈6) that precede a shimmering label. */
const SHIMMER_ICON_AND_GAP = 30;
/** Detail inset: under the label, past the 24pt icon slot (T3 `ml-7`). */
export const WORK_DETAIL_INSET = 24.5;

/** Semantic work-row icon; mirrors `WorkIconKind` in @omp-mobile/client-core's feed presenter. */
export type WorkIconKind =
  | "command"
  | "read"
  | "directory"
  | "write"
  | "edit"
  | "search"
  | "files"
  | "web"
  | "code"
  | "todo"
  | "question"
  | "agent"
  | "tool"
  | "thought";

/** SF Symbol + text fallback per icon kind (T3 `workRowSymbolName`). */
export const WORK_ICON_SYMBOLS: Readonly<Record<WorkIconKind, { readonly name: string; readonly glyph: string }>> = {
  command: { name: "terminal", glyph: ">_" },
  read: { name: "doc.text", glyph: "≡" },
  directory: { name: "folder", glyph: "▤" },
  write: { name: "doc.badge.plus", glyph: "+" },
  edit: { name: "square.and.pencil", glyph: "✎" },
  search: { name: "magnifyingglass", glyph: "⌕" },
  files: { name: "doc.text.magnifyingglass", glyph: "⌕" },
  web: { name: "globe", glyph: "◍" },
  code: { name: "chevron.left.forwardslash.chevron.right", glyph: "</>" },
  todo: { name: "checklist", glyph: "☑" },
  question: { name: "questionmark.bubble", glyph: "?" },
  agent: { name: "sparkles", glyph: "✦" },
  tool: { name: "wrench", glyph: "⚒" },
  thought: { name: "brain", glyph: "◌" },
};

export interface WorkIconProps {
  readonly kind?: WorkIconKind;
  /** Raw SF Symbol name; wins over `kind`. */
  readonly name?: string;
  readonly color: ColorValue;
}

/** 14pt monochrome work icon, centered in the caller's 24pt slot. */
export function WorkIcon({ kind = "tool", name, color }: WorkIconProps) {
  const symbol = WORK_ICON_SYMBOLS[kind];
  return (
    <Symbol
      name={name ?? symbol.name}
      size={14}
      weight="medium"
      tintColor={color}
      fallbackGlyph={name ? undefined : symbol.glyph}
    />
  );
}

export interface DisclosureChevronProps {
  readonly expanded: boolean;
  /** `down` rotates 180° when open (work rows); `right` rotates 90° (reasoning). */
  readonly collapsedDirection?: "right" | "down";
  readonly size?: number;
  readonly color: ColorValue;
}

/** T3 `ThreadDisclosureChevron`: rotates over the disclosure duration instead of swapping glyphs. */
export function DisclosureChevron({ expanded, collapsedDirection = "down", size = 11, color }: DisclosureChevronProps) {
  const reducedMotion = useReducedMotion();
  const openAngle = collapsedDirection === "right" ? 90 : 180;
  const rotation = useSharedValue(expanded ? openAngle : 0);
  useLayoutEffect(() => {
    const target = expanded ? openAngle : 0;
    rotation.value = reducedMotion ? target : withTiming(target, { duration: motion.disclosure });
  }, [expanded, openAngle, reducedMotion, rotation]);
  const rotationStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${rotation.value}deg` }] }));
  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[{ width: size, height: size }, rotationStyle]}
    >
      <Symbol
        name={collapsedDirection === "right" ? "chevron.right" : "chevron.down"}
        size={size}
        weight="semibold"
        tintColor={color}
      />
    </Animated.View>
  );
}

interface WorkContentProps {
  readonly label: string;
  readonly iconKind?: WorkIconKind;
  readonly iconName?: string;
  readonly showIcon: boolean;
  readonly compact: boolean;
  readonly highlighted: boolean;
  readonly onTextWidth?: (width: number) => void;
}

function WorkContent({ label, iconKind, iconName, showIcon, compact, highlighted, onTextWidth }: WorkContentProps) {
  const { colors, layout, space, type, fonts } = useTheme();
  return (
    <View style={[styles.row, { gap: space[1.5] }]}>
      {showIcon ? (
        <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
          <WorkIcon kind={iconKind} name={iconName} color={highlighted ? colors.text : colors.iconMuted} />
        </View>
      ) : null}
      <Text
        numberOfLines={1}
        maxFontSizeMultiplier={FONT_SCALE_CAPS.secondary}
        onTextLayout={onTextWidth ? (event) => onTextWidth(event.nativeEvent.lines[0]?.width ?? 0) : undefined}
        style={[
          compact ? type.caption : type.footnote,
          styles.shrink,
          { fontFamily: fonts.sans, color: highlighted ? colors.text : colors.textMuted },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

/** Soft sweep approximated by nested clip windows (no mask/SVG module needed): outer faint, core bright. */
const SHIMMER_BANDS = [
  { width: motion.shimmerWidth, opacity: 0.35 },
  { width: motion.shimmerWidth * 0.6, opacity: 0.55 },
  { width: motion.shimmerWidth * 0.3, opacity: 1 },
] as const;

function ShimmerBand({
  progress,
  width,
  opacity,
  contentWidth,
  availableWidth,
  children,
}: {
  readonly progress: SharedValue<number>;
  readonly width: number;
  readonly opacity: number;
  readonly contentWidth: number;
  readonly availableWidth: number;
  readonly children: ReactNode;
}) {
  const inset = (motion.shimmerWidth - width) / 2;
  const sweep = useAnimatedStyle(() => ({
    transform: [
      { translateX: -motion.shimmerWidth + inset + progress.value * (contentWidth + motion.shimmerWidth) },
    ],
  }));
  const counter = useAnimatedStyle(() => ({
    transform: [
      { translateX: motion.shimmerWidth - inset - progress.value * (contentWidth + motion.shimmerWidth) },
    ],
  }));
  return (
    <Animated.View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.band, { width, opacity }, sweep]}
    >
      <Animated.View style={[{ width: availableWidth }, counter]}>{children}</Animated.View>
    </Animated.View>
  );
}

export interface ShimmeringWorkContentProps {
  readonly label: string;
  readonly iconKind?: WorkIconKind;
  readonly iconName?: string;
  /** Secondary line: no icon slot, caption size. */
  readonly compact?: boolean;
  readonly showIcon?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * T3 `ShimmeringWorkContent`: the muted label with a brighter copy sweeping across it
 * (1350ms sweep, 1450ms pause). Static under Reduce Motion and while the app is backgrounded.
 */
export function ShimmeringWorkContent({
  label,
  iconKind,
  iconName,
  compact = false,
  showIcon = true,
  style,
}: ShimmeringWorkContentProps) {
  const reducedMotion = useReducedMotion();
  const [availableWidth, setAvailableWidth] = useState(0);
  const [textWidth, setTextWidth] = useState(0);
  const [appActive, setAppActive] = useState(AppState.currentState === "active");
  const progress = useSharedValue(0);
  const contentWidth = Math.min(availableWidth, (showIcon ? SHIMMER_ICON_AND_GAP : 0) + Math.ceil(textWidth));
  const animate = !reducedMotion && appActive && contentWidth > 0;

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setAppActive(state === "active"));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    cancelAnimation(progress);
    progress.value = 0;
    if (!animate) return;
    progress.value = withRepeat(
      withSequence(
        withTiming(1, { duration: motion.shimmerSweep, easing: Easing.linear }),
        withDelay(motion.shimmerPause, withTiming(0, { duration: 0 })),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(progress);
  }, [animate, contentWidth, progress]);

  const content = { label, iconKind, iconName, showIcon, compact };
  return (
    <View
      style={[styles.shimmerBox, style]}
      onLayout={(event) => setAvailableWidth(event.nativeEvent.layout.width)}
    >
      <WorkContent {...content} highlighted={false} onTextWidth={setTextWidth} />
      {animate
        ? SHIMMER_BANDS.map((band) => (
            <ShimmerBand
              key={band.width}
              progress={progress}
              width={band.width}
              opacity={band.opacity}
              contentWidth={contentWidth}
              availableWidth={availableWidth}
            >
              <WorkContent {...content} highlighted />
            </ShimmerBand>
          ))
        : null}
    </View>
  );
}

/** Long-press copy with a transient "Copied" badge; `onCopy` overrides the clipboard default. */
export function useCopyFeedback(onCopy?: (text: string) => void | Promise<void>) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = onCopy ?? copyToClipboard;
  const run = copy
    ? (text: string) => {
        void Promise.resolve(copy(text)).then(
          () => {
            setCopied(true);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
          },
          () => undefined,
        );
      }
    : undefined;
  return { copied, copy: run };
}

export function CopiedBadge() {
  const { colors } = useTheme();
  return (
    <AppText variant="micro" weight="medium" style={{ color: colors.successFg, paddingRight: 3.5 }}>
      Copied
    </AppText>
  );
}

export interface WorkLogRowProps {
  /** One-line summary, e.g. "Read src/index.ts" or "npm test". */
  readonly label: string;
  /** Label while expanded (T3: a command's label becomes "Command"; its body moves into the detail). */
  readonly expandedLabel?: string;
  /**
   * Emphasised text after the label (T3 answer preview `  a · b`). Collapsed, it stays readable and the label
   * truncates first; VoiceOver reads `label: preview`.
   */
  readonly preview?: string;
  readonly iconKind?: WorkIconKind;
  /** Raw SF Symbol name; wins over `iconKind`. */
  readonly icon?: string;
  /** Custom icon node; wins over `icon`/`iconKind`. */
  readonly iconNode?: ReactNode;
  /** Monospace detail revealed when expanded. */
  readonly detail?: string;
  /** Custom expanded content (e.g. `<ToolDetail call={…} />`); wins over `detail`. */
  readonly children?: ReactNode;
  /** Controlled expansion; omit to let the row manage it. */
  readonly expanded?: boolean;
  readonly defaultExpanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  /** Work in progress: the label shimmers while collapsed. */
  readonly live?: boolean;
  /** Failed call: danger-tinted icon plus a trailing ×, label stays readable. */
  readonly failed?: boolean;
  /** Long-press copy payload; defaults to the label. */
  readonly copyText?: string;
  /** Copy handler; defaults to expo-clipboard (+ light haptic) when installed. */
  readonly onCopy?: (text: string) => void | Promise<void>;
  readonly style?: StyleProp<ViewStyle>;
}

/** T3 `ThreadWorkLogRow`: one tool call as a single line that expands in place. */
export const WorkLogRow = memo(function WorkLogRow({
  label,
  expandedLabel,
  preview,
  iconKind,
  icon,
  iconNode,
  detail,
  children,
  expanded,
  defaultExpanded = false,
  onExpandedChange,
  live = false,
  failed = false,
  copyText,
  onCopy,
  style,
}: WorkLogRowProps) {
  const theme = useTheme();
  const { colors, space, layout, radii } = theme;
  const [ownExpanded, setOwnExpanded] = useState(defaultExpanded);
  const { copied, copy } = useCopyFeedback(onCopy);
  const expandable = children !== undefined || detail !== undefined;
  const isExpanded = expandable && (expanded ?? ownExpanded);
  const shownLabel = isExpanded ? (expandedLabel ?? label) : label;
  const spoken = preview ? `${label}: ${preview}` : label;

  const toggle = () => {
    const next = !isExpanded;
    if (expanded === undefined) setOwnExpanded(next);
    onExpandedChange?.(next);
  };

  const hint = [
    expandable ? `Double tap to ${isExpanded ? "hide" : "show"} details.` : null,
    copy ? "Long press to copy." : null,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Animated.View layout={WORK_LOG_LAYOUT_TRANSITION} style={[styles.clip, style]}>
      <Pressable
        accessibilityRole={expandable ? "button" : "text"}
        accessibilityLabel={failed ? `${spoken}, tool call failed` : live ? `${spoken}, in progress` : spoken}
        accessibilityHint={hint || undefined}
        accessibilityState={expandable ? { expanded: isExpanded } : undefined}
        hitSlop={4}
        onPress={expandable ? toggle : undefined}
        onLongPress={copy ? () => copy(copyText ?? label) : undefined}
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
        {live && !isExpanded ? (
          <ShimmeringWorkContent label={shownLabel} iconKind={iconKind} iconName={icon} />
        ) : (
          <>
            <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
              {iconNode ?? <WorkIcon kind={iconKind} name={icon} color={failed ? colors.errorFg : colors.iconMuted} />}
            </View>
            {preview && !isExpanded ? (
              <View style={styles.labelRow}>
                <AppText variant="footnote" numberOfLines={1} style={[styles.shrink, { color: colors.textMuted }]}>
                  {shownLabel}
                </AppText>
                <AppText variant="footnote" numberOfLines={1} style={[styles.preview, { color: colors.text, marginLeft: space[1.5] }]}>
                  {preview}
                </AppText>
              </View>
            ) : (
              <AppText
                variant="footnote"
                numberOfLines={isExpanded ? undefined : 1}
                style={[styles.label, { color: colors.textMuted }]}
              >
                {shownLabel}
                {preview ? `  ${preview}` : null}
              </AppText>
            )}
          </>
        )}
        <View style={styles.trailing}>
          {copied ? <CopiedBadge /> : null}
          {failed ? <Symbol name="xmark" size={11} tintColor={colors.errorFg} style={{ opacity: 0.6 }} /> : null}
          <View style={styles.chevronSlot}>
            {expandable ? <DisclosureChevron expanded={isExpanded} color={colors.chevron} /> : null}
          </View>
        </View>
      </Pressable>
      {isExpanded ? (
        <Animated.View
          entering={WORK_LOG_DETAIL_ENTER}
          exiting={WORK_LOG_DETAIL_EXIT}
          layout={WORK_LOG_LAYOUT_TRANSITION}
          style={{
            marginLeft: WORK_DETAIL_INSET,
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderLeftColor: colors.border,
            paddingLeft: space[3],
            paddingTop: space[0.5],
            paddingBottom: space[1],
          }}
        >
          {children ?? (
            <ScrollView nestedScrollEnabled directionalLockEnabled style={{ maxHeight: WORK_DETAIL_MAX_HEIGHT }}>
              <SelectableText
                mono
                variant="caption"
                style={{ color: colors.textMuted, lineHeight: theme.codeSurface.blockLineHeight }}
              >
                {detail}
              </SelectableText>
            </ScrollView>
          )}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
});

/** T3 `max-h-60` detail pane (60 × 3.5pt). */
export const WORK_DETAIL_MAX_HEIGHT = 210;

const styles = StyleSheet.create({
  clip: { overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  label: { flex: 1, minWidth: 0 },
  labelRow: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center" },
  /** The answer wins the width; a very long one still leaves room for the start of the label. */
  preview: { flexShrink: 0, maxWidth: "60%" },
  shrink: { flexShrink: 1, minWidth: 0 },
  trailing: { flexDirection: "row", alignItems: "center", gap: 1, flexShrink: 0 },
  chevronSlot: { width: 16, height: 16, alignItems: "center", justifyContent: "center" },
  shimmerBox: { flex: 1, minWidth: 0, overflow: "hidden" },
  band: { position: "absolute", top: 0, bottom: 0, left: 0, overflow: "hidden" },
});
