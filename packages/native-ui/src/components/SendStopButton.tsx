import { Pressable, StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import Animated, { FadeIn, FadeOut, LayoutAnimationConfig, ReduceMotion } from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { motion } from "../theme";
import { AppText } from "./AppText";
import { Symbol } from "./Symbol";

// Send ↔ steer ↔ stop ↔ disabled swap: the outgoing face fades out while the incoming one fades in.
const FACE_ENTERING = FadeIn.duration(motion.actionSwap).reduceMotion(ReduceMotion.System);
const FACE_EXITING = FadeOut.duration(motion.actionSwap).reduceMotion(ReduceMotion.System);
/** The disabled button's dimming, on top of its muted face. */
const DISABLED_OPACITY = 0.5;

export type SendStopMode = "send" | "stop" | "disabled";

export interface SendStopButtonProps {
  readonly mode: SendStopMode;
  readonly onSend?: () => void;
  readonly onStop?: () => void;
  /** Long-press on the send action (e.g. alternate delivery); ignored in stop mode. */
  readonly onLongPressSend?: () => void;
  /** Tap on the disabled face (e.g. say why sending is refused); without it a disabled button takes no taps. */
  readonly onPressDisabled?: () => void;
  /** Text for the send action (e.g. "Steer"); renders a 30pt capsule instead of the arrow circle. */
  readonly sendLabel?: string;
  readonly accessibilityLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 30pt circle (or labelled capsule) inside a 44pt hit target: primary send, danger stop, or muted
 * disabled. Mode changes cross-fade over 160ms; the first mount (and a move between composer rows) does not.
 * Disabled also dims the hit target itself, outside the cross-fade, so a send face still fading out (or stuck)
 * never reads as an enabled Send.
 */
export function SendStopButton({
  mode,
  onSend,
  onStop,
  onLongPressSend,
  onPressDisabled,
  sendLabel,
  accessibilityLabel,
  style,
}: SendStopButtonProps) {
  const theme = useTheme();
  const { colors, layout, space } = theme;
  const fill =
    mode === "send" ? colors.primary : mode === "stop" ? colors.errorSurface : colors.grouped;
  const tint =
    mode === "send" ? colors.primaryForeground : mode === "stop" ? colors.errorFg : colors.iconMuted;
  const labelled = sendLabel !== undefined && mode !== "stop";
  const face = labelled ? `${mode}:${sendLabel}` : mode;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? (mode === "stop" ? "Stop" : (sendLabel ?? "Send"))}
      accessibilityState={{ disabled: mode === "disabled" }}
      disabled={mode === "disabled" && onPressDisabled === undefined}
      onPress={mode === "stop" ? onStop : mode === "disabled" ? onPressDisabled : onSend}
      onLongPress={mode === "send" ? onLongPressSend : undefined}
      style={({ pressed }) => [
        styles.hit,
        {
          minWidth: layout.hit,
          height: layout.hit,
          opacity: (mode === "disabled" ? DISABLED_OPACITY : 1) * (pressed ? theme.motion.pressedOpacity : 1),
        },
        style,
      ]}
    >
      <LayoutAnimationConfig skipEntering>
        <Animated.View
          key={face}
          entering={FACE_ENTERING}
          exiting={FACE_EXITING}
          style={[
            styles.circle,
            labelled
              ? { height: layout.sendButton, paddingHorizontal: space[3], backgroundColor: fill }
              : { width: layout.sendButton, height: layout.sendButton, backgroundColor: fill },
          ]}
        >
          {labelled ? (
            <AppText variant="label" weight="bold" style={{ color: tint }}>
              {sendLabel}
            </AppText>
          ) : (
            <Symbol
              name={mode === "stop" ? "stop.fill" : "arrow.up"}
              size={mode === "stop" ? 12 : 15}
              weight="semibold"
              tintColor={tint}
            />
          )}
        </Animated.View>
      </LayoutAnimationConfig>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  hit: { alignItems: "center", justifyContent: "center" },
  circle: { borderRadius: 999, alignItems: "center", justifyContent: "center" },
});
