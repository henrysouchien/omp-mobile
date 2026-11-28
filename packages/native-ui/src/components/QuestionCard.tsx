import type { PendingQuestion } from "@omp-mobile/contracts";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { type LayoutChangeEvent, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import Animated, {
  Easing,
  FadeInUp,
  FadeOutDown,
  ReduceMotion,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type LayoutAnimationFunction,
} from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { motion } from "../theme";
import { AppText, FONT_SCALE_CAPS } from "./AppText";
import { withSettledTiming } from "./ComposerDock";
import {
  buildQuestionCardView,
  QUESTION_CARD_MAX_HEIGHT,
  type QuestionCardAction,
  type QuestionDraft,
  type QuestionOptionView,
  type QuestionView,
} from "./questionCardModel";
import { StatusPill } from "./StatusPill";
import { Symbol } from "./Symbol";

export type QuestionCardProps = {
  questions: PendingQuestion[];
  /** Drafts by question id; update them with `selectQuestionOption` / `changeQuestionCustomInput`. */
  drafts: Record<string, QuestionDraft>;
  /** Toggles for multi-select, replaces for single-select (`selectQuestionOption`). */
  onSelectOption(questionId: string, label: string): void;
  onChangeCustomInput(questionId: string, text: string): void;
  onSubmit(): void;
  /** OMP's user cancel (aborts the turn like Esc); the Cancel button renders only when set. */
  onCancel?(): void;
  /** T3 `onStopThread`: a Stop pill on the collapsed bar; renders only when set. */
  onStop?(): void;
  /** "Sending…" state: every control is disabled. */
  submitting: boolean;
  collapsed: boolean;
  onToggleCollapsed(): void;
  /** Read-only mode: the questions stay listed, the controls are replaced by this terminal instruction. */
  disabledReason?: string;
  /** Expanded card cap (T3 `derivePendingUserInputMaxHeight`); defaults to 560. */
  maxHeight?: number;
  testID?: string;
};

/**
 * T3 `USER_INPUT_TOGGLE_DURATION_MS`, on the clock of the host dock's `COMPOSER_LAYOUT_TRANSITION` (same duration,
 * `withTiming`'s default easing): the dock moves the footprint while the card slides, and the clip window's bottom
 * edge and the bar only stay put on screen if both run in lockstep.
 */
const TOGGLE_DURATION_MS = motion.composerMorph;
const TOGGLE_EASING = Easing.out(Easing.cubic);
const TOGGLE_TIMING = { duration: TOGGLE_DURATION_MS, reduceMotion: ReduceMotion.System };
/** The prompt arriving or leaving (the whole card mounts or unmounts). */
const CARD_ENTERING = FadeInUp.duration(TOGGLE_DURATION_MS).easing(TOGGLE_EASING).reduceMotion(ReduceMotion.System);
const CARD_EXITING = FadeOutDown.duration(TOGGLE_DURATION_MS).easing(TOGGLE_EASING).reduceMotion(ReduceMotion.System);
const CARD_LAYOUT_TIMING = { duration: 200, reduceMotion: ReduceMotion.System } as const;
/**
 * Smooths discrete max-height corrections of the expanded card (T3 `CARD_LAYOUT_TRANSITION`, a linear transition of
 * frame and size), settling exactly on the target (`withSettledTiming`).
 */
const CARD_LAYOUT: LayoutAnimationFunction = (values) => {
  "worklet";
  return {
    initialValues: {
      originX: values.currentOriginX,
      originY: values.currentOriginY,
      width: values.currentWidth,
      height: values.currentHeight,
    },
    animations: {
      originX: withSettledTiming(values.targetOriginX, CARD_LAYOUT_TIMING),
      originY: withSettledTiming(values.targetOriginY, CARD_LAYOUT_TIMING),
      width: withSettledTiming(values.targetWidth, CARD_LAYOUT_TIMING),
      height: withSettledTiming(values.targetHeight, CARD_LAYOUT_TIMING),
    },
  };
};
/** T3 `ControlPill` `h-9 w-9` on the collapsed bar. */
const STOP_PILL_SIZE = 31.5;

/**
 * OMP `ask` on the phone: port of T3 `PendingUserInputCard` (apps/mobile/src/features/threads). An opaque card with
 * the "User input needed" eyebrow, every question stacked in a capped scroll (header, text, option rows with a
 * primary border when selected, "Recommended" badge, "Or type a custom answer" field), "Submit answer(s)" and
 * "Cancel". Collapsed, it is a single pill bar with the question count and an optional Stop pill.
 *
 * Like T3 on iOS, the bar and the card are both always mounted and never share a view: exactly one of them is in
 * flow (the footprint), the other is parked absolutely over the same top edge, so no layout transition ever morphs
 * one shape into the other and the card's ScrollView keeps its offset and the drafts across a toggle.
 * Both directions are T3's opaque clipped slide, done with transforms only: the card never
 * fades, it slides its full height through a clipping window whose bottom edge is the bar's bottom edge, and the
 * bar (held on that bottom edge) is masked, from the same clock, to exactly the rows the card's top edge has not
 * reached: collapsing reveals it where the card has left, expanding covers it as the card arrives, and it is never
 * drawn under or through the card. The host moves the footprint with `COMPOSER_LAYOUT_TRANSITION` (PendingUiDock);
 * the window and the bar counter-translate on the same clock so they stay still on screen while the footprint's top
 * edge glides.
 */
export function QuestionCard(props: QuestionCardProps) {
  const { colors, space, radii } = useTheme();
  const view = useMemo(
    () =>
      buildQuestionCardView({
        questions: props.questions,
        drafts: props.drafts,
        submitting: props.submitting,
        canCancel: props.onCancel !== undefined,
        canStop: props.onStop !== undefined,
        ...(props.disabledReason !== undefined ? { disabledReason: props.disabledReason } : {}),
      }),
    [props.questions, props.drafts, props.submitting, props.onCancel, props.onStop, props.disabledReason],
  );
  const collapsed = props.collapsed;

  /** 1 expanded → 0 collapsed; drives the card's slide, the clip window and the bar on the UI thread. */
  const progress = useSharedValue(collapsed ? 0 : 1);
  /** Measured card and bar heights (written from onLayout, not animated): the slide distances. */
  const cardHeight = useSharedValue(0);
  const barHeight = useSharedValue(0);
  /** The custom-answer field that has focus, so collapsing does not leave the keyboard up for a hidden field. */
  const focusedInput = useRef<TextInput | null>(null);
  // Layout effect: the clock starts in the commit that swaps the footprint, the same one the dock's layout
  // transition starts on.
  useLayoutEffect(() => {
    progress.value = withTiming(collapsed ? 0 : 1, TOGGLE_TIMING);
    if (collapsed) focusedInput.current?.blur();
  }, [collapsed, progress]);
  const onCardLayout = useCallback(
    (event: LayoutChangeEvent) => {
      cardHeight.value = event.nativeEvent.layout.height;
    },
    [cardHeight],
  );
  const onBarLayout = useCallback(
    (event: LayoutChangeEvent) => {
      barHeight.value = event.nativeEvent.layout.height;
    },
    [barHeight],
  );
  // Local coordinates, footprint top = 0: the dock slides that top by `travel` × (1 − progress) from where it was,
  // so a view translated by `travel × progress` (bar) or `−travel × (1 − progress)` (window) holds still on screen
  // at the footprint's fixed bottom edge. Unmeasured, nothing travels, so no view peeks out for a frame.
  const travel = useDerivedValue(() =>
    cardHeight.value > 0 && barHeight.value > 0 ? Math.max(0, cardHeight.value - barHeight.value) : 0,
  );
  // The card's top edge sits at `barHeight × (1 − progress)` and the bar's bottom edge at `barHeight + travel ×
  // progress`, so the card covers the bar's lowest `cardHeight × progress` points. The bar's mask moves up by that
  // much and its content back down, leaving only the uncovered top rows: none while expanded, all while collapsed.
  const barCovered = useDerivedValue(() =>
    cardHeight.value > 0 && barHeight.value > 0 ? Math.min(barHeight.value, cardHeight.value * progress.value) : 0,
  );
  const barMaskMotion = useAnimatedStyle(() => ({
    transform: [{ translateY: travel.value * progress.value - barCovered.value }],
  }));
  const barContentMotion = useAnimatedStyle(() => ({ transform: [{ translateY: barCovered.value }] }));
  const windowMotion = useAnimatedStyle(() => ({
    transform: [{ translateY: -travel.value * (1 - progress.value) }],
  }));
  // No opacity (T3): the card's top edge wipes past the bar instead of cross-fading over it. Before the first
  // measurement a collapsed card has no slide distance, so it is hidden outright rather than drawn over the bar.
  const cardMotion = useAnimatedStyle(() => ({
    opacity: cardHeight.value === 0 && progress.value < 1 ? 0 : 1,
    transform: [{ translateY: cardHeight.value * (1 - progress.value) }],
  }));
  const onInputFocusChange = useCallback((input: TextInput | null, focused: boolean) => {
    if (focused) focusedInput.current = input;
    else if (focusedInput.current === input) focusedInput.current = null;
  }, []);

  // T3 `bg-card-alt`: the white option rows need the off-white card behind them.
  const cardSurface = {
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceRaised,
  } as const;
  const stop = props.onStop !== undefined ? view.stop : undefined;

  return (
    <Animated.View testID={props.testID} entering={CARD_ENTERING} exiting={CARD_EXITING}>
      {/* Earlier in the tree than the card and masked to the rows the card has not reached; expanded it rests,
          fully masked, under the card's bottom edge (T3). */}
      <Animated.View
        onLayout={onBarLayout}
        pointerEvents={collapsed ? "auto" : "none"}
        accessibilityElementsHidden={!collapsed}
        importantForAccessibility={collapsed ? "auto" : "no-hide-descendants"}
        style={[styles.barMask, collapsed ? null : styles.parked, barMaskMotion]}
      >
        <Animated.View
          style={[
            styles.row,
            cardSurface,
            {
              borderRadius: radii.pill,
              paddingVertical: space[1.5],
              paddingLeft: space[4],
              paddingRight: space[1.5],
              gap: space[2],
            },
            barContentMotion,
          ]}
        >
          <Pressable
            testID={props.testID ? `${props.testID}-expand` : undefined}
            accessibilityRole="button"
            accessibilityLabel={view.expandAccessibilityLabel}
            accessibilityState={{ expanded: false }}
            onPress={props.onToggleCollapsed}
            style={({ pressed }) => [
              styles.row,
              styles.fill,
              { minHeight: 35, gap: space[2], opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <AppText variant="caption" weight="bold" tone="secondary" numberOfLines={1} style={styles.eyebrow}>
              {view.eyebrow}
            </AppText>
            <AppText variant="label" tone="muted" numberOfLines={1} style={styles.shrink}>
              {view.countLabel}
            </AppText>
            <View style={styles.fill} />
            <Symbol name="chevron.up" size={12} tintColor={colors.iconMuted} />
          </Pressable>
          {stop ? (
            <Pressable
              testID={props.testID ? `${props.testID}-stop` : undefined}
              accessibilityRole="button"
              accessibilityLabel={stop.accessibilityLabel}
              accessibilityHint={stop.accessibilityHint}
              accessibilityState={{ disabled: !stop.enabled }}
              disabled={!stop.enabled}
              onPress={props.onStop}
              style={({ pressed }) => [
                styles.center,
                styles.stopPill,
                { backgroundColor: colors.errorSurface, opacity: !stop.enabled ? 0.5 : pressed ? 0.7 : 1 },
              ]}
            >
              <Symbol name="stop.fill" size={12} weight="semibold" tintColor={colors.errorFg} />
            </Pressable>
          ) : null}
        </Animated.View>
      </Animated.View>
      {/* The slot swaps between footprint and parked and carries the counter-translation; it has no layout transition,
          because a layout animation re-applies the props of its starting commit every frame and would freeze the
          slide transform. */}
      <Animated.View
        pointerEvents={collapsed ? "none" : "box-none"}
        accessibilityElementsHidden={collapsed}
        importantForAccessibility={collapsed ? "no-hide-descendants" : "auto"}
        style={[collapsed ? styles.parked : null, windowMotion]}
      >
        {/* The clipping window: the card's frame exactly (its props never change on a toggle, so its layout
            transition only follows the card's max-height corrections), bottom edge on screen at the footprint's
            bottom edge; the card enters and exits through it. */}
        <Animated.View pointerEvents="box-none" layout={CARD_LAYOUT} style={styles.window}>
          {/* The slide rides a plain view, not the card: while a view runs a layout animation (a toggle can start the
              card's with a sub-point frame change), Reanimated holds its other animated props back to the
              animation's next frame, so the card rose a frame behind the bar's mask, leaving a ≈15 pt empty band
              under a straight mask edge. */}
          <Animated.View pointerEvents="box-none" style={cardMotion}>
            <Animated.View
              onLayout={onCardLayout}
              layout={CARD_LAYOUT}
              style={[
                styles.card,
                cardSurface,
                {
                  maxHeight: props.maxHeight ?? QUESTION_CARD_MAX_HEIGHT,
                  borderRadius: radii.requestCard,
                  padding: space[4],
                  gap: space[2.5],
                },
              ]}
            >
              {/* The whole header collapses on tap (T3); VoiceOver gets the title as a heading and the chevron as the button. */}
              <Pressable
                testID={props.testID ? `${props.testID}-collapse` : undefined}
                accessible={false}
                onPress={props.onToggleCollapsed}
                style={[styles.header, { gap: space[2] }]}
              >
                <View style={[styles.fill, { gap: space[2.5] }]}>
                  <AppText variant="caption" weight="bold" tone="secondary" style={styles.eyebrow}>
                    {view.eyebrow}
                  </AppText>
                  <AppText variant="headline" weight="bold" accessibilityRole="header">
                    {view.title}
                  </AppText>
                </View>
                <View
                  accessible
                  accessibilityRole="button"
                  accessibilityLabel={view.collapseAccessibilityLabel}
                  accessibilityState={{ expanded: true }}
                  onAccessibilityTap={props.onToggleCollapsed}
                  style={[styles.chevronCircle, { backgroundColor: colors.subtle }]}
                >
                  <Symbol name="chevron.down" size={13} tintColor={colors.iconMuted} />
                </View>
              </Pressable>
              {view.disabledReason !== undefined ? (
                <View
                  testID={props.testID ? `${props.testID}-disabled-reason` : undefined}
                  style={[styles.row, { gap: space[2] }]}
                >
                  <Symbol name="terminal" size={14} tintColor={colors.warningFg} fallbackGlyph="›_" />
                  <AppText variant="footnote" tone="warning" style={styles.fill}>
                    {view.disabledReason}
                  </AppText>
                </View>
              ) : null}
              <ScrollView
                bounces={false}
                keyboardShouldPersistTaps="handled"
                nestedScrollEnabled
                showsVerticalScrollIndicator
                style={styles.scroll}
                contentContainerStyle={{ gap: space[2.5], paddingBottom: space[1] }}
              >
                {view.questions.map((question) => (
                  <QuestionBlock
                    key={question.id}
                    question={question}
                    readOnly={view.readOnly}
                    disabled={props.submitting}
                    onSelectOption={props.onSelectOption}
                    onChangeCustomInput={props.onChangeCustomInput}
                    onInputFocusChange={onInputFocusChange}
                    testID={props.testID}
                  />
                ))}
              </ScrollView>
              {view.submit ? (
                <RequestActionButton
                  action={view.submit}
                  tone={view.submit.tone}
                  onPress={props.onSubmit}
                  testID={props.testID ? `${props.testID}-submit` : undefined}
                />
              ) : null}
              {view.cancel && props.onCancel ? (
                <Pressable
                  testID={props.testID ? `${props.testID}-cancel` : undefined}
                  accessibilityRole="button"
                  accessibilityLabel={view.cancel.accessibilityLabel}
                  accessibilityHint={view.cancel.accessibilityHint}
                  accessibilityState={{ disabled: !view.cancel.enabled }}
                  disabled={!view.cancel.enabled}
                  onPress={props.onCancel}
                  style={({ pressed }) => [
                    styles.center,
                    {
                      borderRadius: radii["2xl"],
                      paddingHorizontal: space[4],
                      paddingVertical: space[2.5],
                      opacity: !view.cancel?.enabled ? 0.5 : pressed ? 0.7 : 1,
                    },
                  ]}
                >
                  <AppText variant="footnote" weight="bold" tone="muted">
                    {view.cancel.label}
                  </AppText>
                </Pressable>
              ) : null}
            </Animated.View>
          </Animated.View>
        </Animated.View>
      </Animated.View>
    </Animated.View>
  );
}

function QuestionBlock({
  question,
  readOnly,
  disabled,
  onSelectOption,
  onChangeCustomInput,
  onInputFocusChange,
  testID,
}: {
  readonly question: QuestionView;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly onSelectOption: (questionId: string, label: string) => void;
  readonly onChangeCustomInput: (questionId: string, text: string) => void;
  readonly onInputFocusChange: (input: TextInput | null, focused: boolean) => void;
  readonly testID: string | undefined;
}) {
  const theme = useTheme();
  const { colors, space, radii } = theme;
  const inputRef = useRef<TextInput>(null);
  return (
    <View style={{ gap: space[2], paddingTop: space[1] }}>
      {question.header ? (
        // A heading, so the VoiceOver rotor jumps between questions.
        <AppText variant="label" weight="bold" tone="muted" accessibilityRole="header" style={styles.questionHeader}>
          {question.header}
        </AppText>
      ) : null}
      {question.context ? (
        <AppText variant="footnote" tone="secondary">
          {question.context}
        </AppText>
      ) : null}
      <AppText variant="body">{question.question}</AppText>
      {question.hint ? (
        <AppText variant="caption" tone="muted">
          {question.hint}
        </AppText>
      ) : null}
      <View accessibilityRole={question.multi ? undefined : "radiogroup"} style={{ gap: space[2] }}>
        {question.options.map((option) => (
          <OptionRow
            key={option.key}
            option={option}
            readOnly={readOnly}
            disabled={disabled}
            onPress={() => onSelectOption(question.id, option.label)}
            testID={testID ? `${testID}-option-${question.id}-${option.key}` : undefined}
          />
        ))}
      </View>
      {question.customInput ? (
        // T3's field: single line with the default "return" key, which submits and dismisses the keyboard.
        <TextInput
          ref={inputRef}
          testID={testID ? `${testID}-custom-${question.id}` : undefined}
          value={question.customInput.value}
          onChangeText={(text) => onChangeCustomInput(question.id, text)}
          onFocus={() => onInputFocusChange(inputRef.current, true)}
          onBlur={() => onInputFocusChange(inputRef.current, false)}
          editable={!disabled}
          placeholder={question.customInput.placeholder}
          placeholderTextColor={colors.placeholder}
          selectionColor={colors.focus}
          cursorColor={colors.focus}
          keyboardAppearance={theme.scheme}
          accessibilityLabel={question.customInput.accessibilityLabel}
          maxFontSizeMultiplier={FONT_SCALE_CAPS.prose}
          style={{
            minHeight: 54,
            borderRadius: radii["2xl"],
            borderCurve: "continuous",
            borderWidth: 1,
            borderColor: colors.inputBorder,
            backgroundColor: colors.inputBackground,
            paddingHorizontal: space[3.5],
            paddingVertical: space[3],
            color: colors.text,
            fontFamily: theme.fonts.sans,
            fontSize: theme.type.body.fontSize,
            opacity: disabled ? 0.5 : 1,
          }}
        />
      ) : null}
    </View>
  );
}

function OptionRow({
  option,
  readOnly,
  disabled,
  onPress,
  testID,
}: {
  readonly option: QuestionOptionView;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly testID: string | undefined;
}) {
  const { colors, space, radii } = useTheme();
  const content = (
    <View style={[styles.fill, { gap: space[0.5] }]}>
      <View style={[styles.row, { gap: space[2] }]}>
        <AppText
          variant="footnote"
          weight="bold"
          tone={option.selected ? "default" : "secondary"}
          style={styles.shrink}
        >
          {option.label}
        </AppText>
        {option.recommended ? <StatusPill label="Recommended" size="compact" style={styles.recommendedPill} /> : null}
      </View>
      {option.description ? (
        // T3 `text-sm leading-5`: 14 on a 17.5 line, tighter than the 19-pt footnote step.
        <AppText variant="footnote" tone="muted" style={{ lineHeight: space[5] }}>
          {option.description}
        </AppText>
      ) : null}
      {option.preview ? (
        <AppText variant="caption" tone="muted" mono numberOfLines={6}>
          {option.preview}
        </AppText>
      ) : null}
    </View>
  );
  const frame = {
    minHeight: 42,
    borderRadius: radii["2xl"],
    borderCurve: "continuous",
    borderWidth: 1,
    borderColor: option.selected ? colors.primary : colors.border,
    backgroundColor: option.selected ? colors.primarySelectedSurface : colors.inputBackground,
    paddingHorizontal: space[3.5],
    paddingVertical: space[3],
  } as const;
  if (readOnly) {
    return (
      <View
        testID={testID}
        accessible
        accessibilityLabel={option.accessibilityLabel}
        accessibilityState={{ disabled: true }}
        style={[styles.row, frame]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      testID={testID}
      accessibilityRole={option.role}
      accessibilityLabel={option.accessibilityLabel}
      accessibilityState={{ checked: option.selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, frame, { opacity: disabled ? 0.5 : pressed ? 0.7 : 1 }]}
    >
      {content}
    </Pressable>
  );
}

/** T3 `RequestActionButton` (large): the primary action of a card that replaces the composer. */
function RequestActionButton({
  action,
  tone,
  onPress,
  testID,
}: {
  readonly action: QuestionCardAction;
  readonly tone: "primary" | "secondary";
  readonly onPress: () => void;
  readonly testID: string | undefined;
}) {
  const { colors, space, radii } = useTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={action.accessibilityLabel}
      accessibilityHint={action.accessibilityHint}
      accessibilityState={{ disabled: !action.enabled }}
      disabled={!action.enabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.center,
        {
          borderRadius: radii["2xl"],
          borderCurve: "continuous",
          paddingHorizontal: space[4],
          paddingVertical: space[3.5],
          backgroundColor: tone === "primary" ? colors.primary : colors.grouped,
          opacity: !action.enabled ? 0.5 : pressed ? 0.7 : 1,
        },
      ]}
    >
      <AppText variant="footnote" weight={tone === "primary" ? "extrabold" : "bold"} tone={tone === "primary" ? "onPrimary" : "default"}>
        {action.label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  header: { flexDirection: "row", alignItems: "flex-start" },
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  card: { overflow: "hidden", borderCurve: "continuous" },
  /** The card's clipping window (T3's `overflow-hidden` slide window). */
  window: { overflow: "hidden" },
  /** The bar's mask: clips the rows the card's top edge has reached. */
  barMask: { overflow: "hidden" },
  scroll: { flexShrink: 1, minHeight: 0 },
  eyebrow: { textTransform: "uppercase", letterSpacing: 1.1 },
  questionHeader: { textTransform: "uppercase", letterSpacing: 1 },
  chevronCircle: { width: 28, height: 28, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  /** The bar or card slot that is not the footprint: absolute over the same top edge, so its frame never changes. */
  parked: { position: "absolute", top: 0, left: 0, right: 0 },
  stopPill: { width: STOP_PILL_SIZE, height: STOP_PILL_SIZE, borderRadius: 999 },
  /** The compact pill (16 + 2×3.5 = 23) overhangs the 19-pt label line by 2 each way, so it never grows the row. */
  recommendedPill: { marginVertical: -2 },
});
