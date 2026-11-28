import { useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { AppText, Symbol, useTheme } from "@omp-mobile/native-ui";

import { copyText } from "./copyText";

const COPIED_MS = 1200;
const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** Copy icon that briefly turns into a checkmark (T3 `CopyTextButton`: 28pt frame, 13pt glyph, 8pt slop). */
function CopyButton({ text }: { readonly text: string }) {
  const theme = useTheme();
  // Time of the last successful copy; the checkmark shows until COPIED_MS after it.
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const copied = copiedAt !== null;
  useEffect(() => {
    if (copiedAt === null) return;
    const timer = setTimeout(() => setCopiedAt(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copiedAt]);
  const copy = async () => {
    if (await copyText(text)) setCopiedAt(Date.now());
  };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copied ? "Copied" : "Copy message"}
      hitSlop={8}
      onPress={() => void copy()}
      style={({ pressed }) => [styles.copy, { opacity: pressed ? theme.motion.pressedOpacity : 1 }]}
    >
      <Symbol name={copied ? "checkmark" : "doc.on.doc"} size={13} tintColor={theme.colors.iconMuted} />
    </Pressable>
  );
}

/**
 * Time and copy under a user bubble (right-aligned: time, copy) or a settled assistant turn (left: copy,
 * time), as T3 does. `at` is OMP's own time for the message when the bridge sends one, else when this phone
 * saw it arrive (see `arrivalTimes.ts`); `null` hides the time because it is not known.
 */
export function MessageMeta({
  text,
  at,
  align,
}: {
  readonly text: string;
  readonly at: number | null;
  readonly align: "start" | "end";
}) {
  const theme = useTheme();
  const time =
    at === null ? null : (
      <AppText variant="label" weight="medium" tone="secondary" style={styles.tabular}>
        {TIME_FORMAT.format(at)}
      </AppText>
    );
  const copy = text.trim().length > 0 ? <CopyButton text={text} /> : null;
  return (
    <View
      style={[
        styles.row,
        { gap: theme.space[1], marginTop: theme.space[1] },
        align === "end" ? { justifyContent: "flex-end", paddingRight: theme.space[0.5] } : null,
      ]}
    >
      {align === "end" ? time : copy}
      {align === "end" ? copy : time}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  copy: { width: 28, height: 28, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  tabular: { fontVariant: ["tabular-nums"] },
});
