import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
  type LayoutAnimationFunction,
  type WithTimingConfig,
} from "react-native-reanimated";

import { useReducedMotion, useTheme } from "../ThemeProvider";
import { motion } from "../theme";
import { AppText, FONT_SCALE_CAPS } from "./AppText";
import { inputAssistOff, type ComposerSelection } from "./composerInput";
import { GlassSurface } from "./GlassSurface";
import { SendStopButton, type SendStopMode } from "./SendStopButton";
import { Symbol } from "./Symbol";

/** Card inner padding above the input; the input keeps the same 10pt vertical padding in both shapes. */
const EXPANDED_PADDING_TOP = 4;
const EXPANDED_MIN_HEIGHT = 140;
const EXPANDED_INPUT_MAX_HEIGHT = 180;
/** Wrap probe height (in font sizes) above which the draft takes two lines: one line ≈ 1.2, two ≈ 2.4. */
const WRAP_LINE_FACTOR = 1.8;

const MORPH_TIMING = { duration: motion.composerMorph, reduceMotion: ReduceMotion.System } as const;
const SIDE_STOP_ENTERING = FadeIn.duration(motion.actionSwap).reduceMotion(ReduceMotion.System);
const SIDE_STOP_EXITING = FadeOut.duration(motion.actionSwap).reduceMotion(ReduceMotion.System);
/** One 60 Hz frame at the target after a layout animation arrives (see `withSettledTiming`). */
const LAYOUT_SETTLE_HOLD_MS = 16;

/**
 * `withTiming` for a layout animation, holding the target for one more frame. Reanimated 4.5 never mounts the frame
 * a layout animation ends on (LayoutAnimationsProxy_Legacy::addOngoingAnimations skips an animation that settled
 * before the flush, together with its pending update), so the view rests one frame short of its target until an
 * unrelated React commit re-mounts it: the dock settled 3.7 pt low after the question card expanded and snapped up
 * ≈1.2 s later. With the hold the dropped frame repeats the target.
 */
export function withSettledTiming(target: number, config: WithTimingConfig) {
  "worklet";
  return withSequence(
    withTiming(target, config),
    withTiming(target, { duration: LAYOUT_SETTLE_HOLD_MS, reduceMotion: config.reduceMotion }),
  );
}

/**
 * Capsule ↔ card morph (T3 `composerHeightTransition`): originY and height ease over 220ms while
 * x/width snap, so a bottom-anchored dock grows upward without exposing its final-size content.
 * Screens that bottom-anchor the dock in their own wrapper apply this to that wrapper too.
 */
export const COMPOSER_LAYOUT_TRANSITION: LayoutAnimationFunction = (values) => {
  "worklet";
  return {
    initialValues: {
      originX: values.targetOriginX,
      originY: values.currentOriginY,
      width: values.targetWidth,
      height: values.currentHeight,
    },
    animations: {
      originX: values.targetOriginX,
      originY: withSettledTiming(values.targetOriginY, MORPH_TIMING),
      width: values.targetWidth,
      height: withSettledTiming(values.targetHeight, MORPH_TIMING),
    },
  };
};

const AnimatedGlassSurface = Animated.createAnimatedComponent(GlassSurface);

export interface ComposerDockProps {
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly onSend: () => void;
  readonly onStop?: () => void;
  readonly placeholder?: string;
  /** An agent turn is running: Stop replaces Send while the draft is empty and sits beside it otherwise. */
  readonly running?: boolean;
  /** Text for the send action (e.g. "Steer" while running); defaults to the arrow circle. */
  readonly sendLabel?: string;
  /** Long-press on the send action (alternate delivery). */
  readonly onLongPressSend?: () => void;
  /** Accessibility label of a small chevron control after Send that opens more send options. */
  readonly sendOptionsLabel?: string;
  readonly onPressSendOptions?: () => void;
  /** Blocks sending a non-empty draft (e.g. not paired): Send is greyed. */
  readonly sendDisabled?: boolean;
  /** A tap on the greyed Send while `sendDisabled` blocks a non-empty draft, e.g. to say why. */
  readonly onPressSendDisabled?: () => void;
  readonly editable?: boolean;
  /** Leading attach control (rendered in a 44pt slot). */
  readonly attachSlot?: ReactNode;
  /** Inline model/mode control shown in the expanded toolbar. */
  readonly controlLabel?: string;
  /** Muted until a non-default value is selected. */
  readonly controlSelected?: boolean;
  readonly onPressControl?: () => void;
  /** Small muted line above the composer, e.g. "Offline — 2 queued". */
  readonly statusLabel?: string;
  /** Force capsule (false) or card (true); defaults to card when the draft has a newline or wraps past one line. */
  readonly expanded?: boolean;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly onFocus?: () => void;
  /** Controlled selection forwarded to the input, e.g. to put the cursor after an inserted mention. */
  readonly selection?: ComposerSelection;
  /** The input's selection (cursor) after every change; also drives `inputAssistOff` for `@` mentions. */
  readonly onSelectionChange?: (selection: ComposerSelection) => void;
  readonly onBlur?: () => void;
  /** Safe-area bottom inset supplied by the app (see README: KeyboardStickyView wrapping). */
  readonly bottomInset?: number;
  /**
   * Settled outer dock height (status line + surface + bottomInset). Fires on mount and whenever the
   * morph, a new line, or the status line changes it — the target height, at the start of the morph.
   */
  readonly onHeightChange?: (height: number) => void;
  readonly inputRef?: Ref<TextInput>;
  readonly style?: StyleProp<ViewStyle>;
}

/** Docked glass composer: capsule for single-line drafts, card once the draft is multiline (220ms Reanimated morph). */
export function ComposerDock({
  value,
  onChangeText,
  onSend,
  onStop,
  placeholder = "Message",
  running = false,
  sendLabel,
  onLongPressSend,
  sendOptionsLabel,
  onPressSendOptions,
  sendDisabled = false,
  onPressSendDisabled,
  editable = true,
  attachSlot,
  controlLabel,
  controlSelected = false,
  onPressControl,
  statusLabel,
  expanded,
  onExpandedChange,
  onFocus,
  selection,
  onSelectionChange,
  onBlur,
  bottomInset = 0,
  onHeightChange,
  inputRef,
  style,
}: ComposerDockProps) {
  const theme = useTheme();
  const { colors, space, radii, layout } = theme;
  // The draft is body prose: it scales with Dynamic Type up to the prose cap, and the capsule's one-line
  // bounds grow with it so the placeholder and text are never clipped.
  const inputScale = Math.min(useWindowDimensions().fontScale, FONT_SCALE_CAPS.prose);
  const capsuleInputMaxHeight = Math.max(layout.hit, Math.ceil(20 + theme.type.body.lineHeight * inputScale));
  const reducedMotion = useReducedMotion();
  // Draft length at which the capsule's text wrapped to a second line; the card stays until the draft
  // shrinks below it (the card is wider, so re-measuring there would flip back and forth).
  const [wrapLength, setWrapLength] = useState<number | null>(null);
  // An empty draft never counts as wrapped: iOS measures the placeholder, which may wrap on its own.
  const wrapped = wrapLength !== null && value.length > 0 && value.length >= wrapLength;

  const isExpanded = expanded ?? (value.includes("\n") || wrapped);

  // Capsule ↔ card: Reanimated layout transition on the dock, surface, and content (same curve) plus
  // an animated corner radius. Reduce Motion snaps both; the TextInput stays mounted throughout.
  const layoutTransition = reducedMotion ? undefined : COMPOSER_LAYOUT_TRANSITION;
  const targetRadius = isExpanded ? radii.composerExpanded : radii.composerCapsule;
  const radius = useSharedValue(targetRadius);
  useLayoutEffect(() => {
    radius.value = reducedMotion ? targetRadius : withTiming(targetRadius, MORPH_TIMING);
  }, [radius, reducedMotion, targetRadius]);
  const radiusStyle = useAnimatedStyle(() => ({ borderRadius: radius.value }));

  const lastHeight = useRef<number | null>(null);

  // The native cursor as last reported (the controlled `selection` until the input reports one).
  const [inputSelection, setInputSelection] = useState<ComposerSelection | undefined>(undefined);
  // Capitalization follows the cursor: off for a command draft (`/`, `!`, `$`) and inside an `@` mention. Autocorrect
  // and spell check stay on, as in T3's composer: turning them off on a focused field hides iOS's QuickType bar
  // yet iOS keeps correcting, so command drafts rely on tap-to-undo like T3's.
  const capitalizeOff = inputAssistOff(value, inputSelection ?? selection);

  const reportedExpanded = useRef(isExpanded);
  useEffect(() => {
    if (reportedExpanded.current === isExpanded) return;
    reportedExpanded.current = isExpanded;
    onExpandedChange?.(isExpanded);
  }, [isExpanded, onExpandedChange]);

  const oneLineMax = 20 + theme.type.body.lineHeight * 1.5 * inputScale;
  const onContentSizeChange = (height: number) => {
    if (isExpanded) return;
    if (height > oneLineMax && value.length > 0) setWrapLength(value.length);
    else if (wrapLength !== null) setWrapLength(null);
  };

  // Wrap detection before the mount: a hidden copy of the draft laid out at the capsule input's width is
  // measured synchronously in a layout effect, so the card state lands in the same mount as the keystroke
  // that wraps and morphs like a Return does. `onContentSizeChange` (a mount-time event, one commit later)
  // stays as the fallback for measurements that disagree at the edge.
  const [capsuleInputWidth, setCapsuleInputWidth] = useState<number | null>(null);
  const wrapProbe = useRef<Text>(null);
  const probing = !isExpanded && capsuleInputWidth !== null && value.length > 0;
  useLayoutEffect(() => {
    if (!probing) return;
    wrapProbe.current?.measure((_x, _y, _width, height) => {
      if (height > theme.type.body.fontSize * inputScale * WRAP_LINE_FACTOR) setWrapLength(value.length);
    });
  }, [probing, value, theme.type.body.fontSize, inputScale]);

  const hasDraft = value.trim().length > 0;
  const mode: SendStopMode =
    running && !hasDraft ? "stop" : hasDraft && !sendDisabled ? "send" : "disabled";
  const showOptions = mode === "send" && onPressSendOptions !== undefined;

  const sendButton = (
    <View style={styles.actions}>
      {running && hasDraft && onStop ? (
        <Animated.View entering={SIDE_STOP_ENTERING} exiting={SIDE_STOP_EXITING}>
          <SendStopButton mode="stop" onStop={onStop} />
        </Animated.View>
      ) : null}
      <SendStopButton
        mode={mode}
        onSend={onSend}
        onStop={onStop}
        onLongPressSend={onLongPressSend}
        onPressDisabled={mode === "disabled" && hasDraft ? onPressSendDisabled : undefined}
        sendLabel={mode === "stop" ? undefined : sendLabel}
      />
      {showOptions ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={sendOptionsLabel ?? "More send options"}
          hitSlop={{ top: 7, bottom: 7 }}
          onPress={onPressSendOptions}
          style={({ pressed }) => [
            styles.options,
            { height: layout.sendButton, marginLeft: -space[1.5], opacity: pressed ? theme.motion.pressedOpacity : 1 },
          ]}
        >
          <Symbol name="chevron.down" size={11} weight="semibold" tintColor={colors.iconMuted} />
        </Pressable>
      ) : null}
    </View>
  );
  const attach = attachSlot ? (
    <View style={[styles.slot, { width: layout.hit, height: layout.hit }]}>{attachSlot}</View>
  ) : null;

  return (
    <Animated.View
      layout={layoutTransition}
      onLayout={(event) => {
        const height = event.nativeEvent.layout.height;
        if (lastHeight.current === height) return;
        lastHeight.current = height;
        onHeightChange?.(height);
      }}
      style={[
        {
          backgroundColor: colors.composerPanel,
          paddingHorizontal: layout.gutterPhone,
          paddingTop: space[2],
          paddingBottom: bottomInset + space[2],
        },
        style,
      ]}
    >
      {statusLabel ? (
        <AppText
          variant="caption"
          tone="muted"
          numberOfLines={1}
          style={{ paddingHorizontal: space[4], paddingBottom: space[1.5] }}
        >
          {statusLabel}
        </AppText>
      ) : null}
      <AnimatedGlassSurface
        fallbackColor={colors.composerSurface}
        radius={targetRadius}
        layout={layoutTransition}
        style={[theme.shadows.composer, radiusStyle]}
      >
        <Animated.View
          collapsable={false}
          layout={layoutTransition}
          style={[
            styles.clip,
            radiusStyle,
            isExpanded
              ? {
                  minHeight: EXPANDED_MIN_HEIGHT,
                  paddingTop: EXPANDED_PADDING_TOP,
                  paddingBottom: 6,
                  justifyContent: "space-between",
                }
              : { paddingVertical: 2 },
          ]}
        >
          <View style={[styles.inputRow, { alignItems: isExpanded ? "flex-start" : "center" }]}>
            {!isExpanded ? (attach ?? <View style={{ width: space[4] }} />) : null}
            <TextInput
              maxFontSizeMultiplier={FONT_SCALE_CAPS.prose}
              ref={inputRef}
              value={value}
              onChangeText={onChangeText}
              editable={editable}
              multiline
              placeholder={placeholder}
              placeholderTextColor={colors.placeholder}
              selectionColor={colors.focus}
              cursorColor={colors.focus}
              keyboardAppearance={theme.scheme}
              // iOS defaults (autocorrect, spell check, sentence capitalization), as T3's composer. Only
              // capitalization turns off, for a command or shell draft (`/`, `!`, `$`) or an `@` mention at the cursor.
              autoCapitalize={capitalizeOff ? "none" : "sentences"}
              selection={selection}
              onSelectionChange={(event) => {
                const { start, end } = event.nativeEvent.selection;
                setInputSelection({ start, end });
                onSelectionChange?.({ start, end });
              }}
              accessibilityLabel={placeholder}
              onFocus={onFocus}
              onBlur={onBlur}
              onLayout={
                isExpanded ? undefined : (event) => setCapsuleInputWidth(event.nativeEvent.layout.width)
              }
              onContentSizeChange={(event) => onContentSizeChange(event.nativeEvent.contentSize.height)}
              style={[
                styles.input,
                {
                  color: colors.text,
                  fontFamily: theme.fonts.sans,
                  fontSize: theme.type.body.fontSize,
                  paddingTop: 10,
                  paddingBottom: 10,
                },
                isExpanded
                  ? { paddingHorizontal: space[4], maxHeight: EXPANDED_INPUT_MAX_HEIGHT }
                  : { paddingHorizontal: 0, maxHeight: capsuleInputMaxHeight },
              ]}
            />
            {!isExpanded ? sendButton : null}
          </View>
          {isExpanded ? (
            <View style={[styles.toolbar, { paddingHorizontal: space[1], gap: space[1] }]}>
              {attach}
              {controlLabel ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={controlLabel}
                  disabled={!onPressControl}
                  onPress={onPressControl}
                  style={({ pressed }) => [
                    styles.control,
                    {
                      height: layout.hit,
                      maxWidth: layout.composerControlMaxWidth,
                      paddingHorizontal: space[2],
                      gap: space[1],
                      opacity: pressed ? theme.motion.pressedOpacity : 1,
                    },
                  ]}
                >
                  <AppText
                    variant="label"
                    weight="medium"
                    tone={controlSelected ? "default" : "muted"}
                    numberOfLines={1}
                    style={styles.controlLabel}
                  >
                    {controlLabel}
                  </AppText>
                  <Symbol
                    name="chevron.down"
                    size={10}
                    weight="semibold"
                    tintColor={controlSelected ? colors.icon : colors.iconMuted}
                  />
                </Pressable>
              ) : null}
              <View style={styles.spacer} />
              {sendButton}
            </View>
          ) : null}
        </Animated.View>
      </AnimatedGlassSurface>
      {probing ? (
        <Text
          ref={wrapProbe}
          maxFontSizeMultiplier={FONT_SCALE_CAPS.prose}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[
            styles.wrapProbe,
            { width: capsuleInputWidth, fontFamily: theme.fonts.sans, fontSize: theme.type.body.fontSize },
          ]}
        >
          {value}
        </Text>
      ) : null}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  slot: { alignItems: "center", justifyContent: "center" },
  clip: { overflow: "hidden", borderCurve: "continuous" },
  inputRow: { flexDirection: "row" },
  input: { flex: 1, minWidth: 0, textAlignVertical: "top" },
  toolbar: { flexDirection: "row", alignItems: "center" },
  control: { flexDirection: "row", alignItems: "center", flexShrink: 1 },
  controlLabel: { flexShrink: 1 },
  spacer: { flex: 1 },
  actions: { flexDirection: "row", alignItems: "center" },
  options: { width: 24, alignItems: "center", justifyContent: "center" },
  wrapProbe: { position: "absolute", top: 0, left: 0, opacity: 0 },
});
