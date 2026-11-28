import { useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { Markdown } from "../markdown/Markdown";
import type { FileTarget } from "../markdown/model";
import { AppText } from "./AppText";
import { SkillChip } from "./SkillChip";
import { UserMessageReader } from "./UserMessageReader";
import { userMessagePreview } from "./userMessageText";

export interface UserBubbleProps {
  /** Message markdown (soft breaks kept, fences unhighlighted); use `children` for custom content. */
  readonly text?: string;
  readonly children?: ReactNode;
  /** Timestamp / status line rendered under the bubble in secondary text. */
  readonly meta?: string;
  /** Another participant wrote this prompt (OMP collab `«from» ›`); shown as the bubble's first line. */
  readonly author?: string;
  /** The prompt invoked a skill: its `/skill:name` chip heads the bubble. */
  readonly skill?: { readonly name: string; readonly lineCount?: number };
  /** File chip tap in `text`; without it chips are inert. */
  readonly onFilePress?: (target: FileTarget) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** Right-aligned user message: 85% max width, radius 20, userBubble fill (never primary). */
export function UserBubble({ text, children, meta, author, skill, onFilePress, style }: UserBubbleProps) {
  const theme = useTheme();
  const preview = useMemo(() => userMessagePreview(text ?? ""), [text]);
  const [readerOpen, setReaderOpen] = useState(false);
  return (
    <View style={[styles.column, { marginBottom: theme.space[5] }, style]}>
      <View
        style={{
          maxWidth: theme.layout.userBubbleMaxWidth,
          borderRadius: theme.radii.userBubble,
          borderCurve: "continuous",
          backgroundColor: theme.colors.userBubble,
          paddingHorizontal: 12,
          paddingVertical: 10,
        }}
      >
        {author ? (
          <AppText variant="caption" weight="bold" tone="primary" numberOfLines={1} style={{ marginBottom: theme.space[1] }}>
            {`«${author}» ›`}
          </AppText>
        ) : null}
        {skill ? (
          <SkillChip name={skill.name} lineCount={skill.lineCount} style={{ marginBottom: text ? theme.space[1.5] : 0 }} />
        ) : null}
        {text !== undefined && text.length > 0 ? (
          preview.collapsed ? (
            <View style={styles.text}>
              <AppText numberOfLines={8} style={{ color: theme.colors.userBubbleForeground }}>{preview.text}…</AppText>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show full message"
                accessibilityHint="Opens the complete message in a scrollable reader"
                accessibilityState={{ expanded: readerOpen }}
                onPress={() => setReaderOpen(true)}
                style={styles.disclosure}
              >
                <AppText style={{ color: theme.colors.userBubbleForeground }}>Show full message</AppText>
              </Pressable>
            </View>
          ) : <Markdown source={text} variant="user" onFilePress={onFilePress} style={styles.text} />
        ) : null}
        {children}
      </View>
      {meta ? (
        <AppText
          variant="label"
          tone="secondary"
          style={{ marginTop: theme.space[1.5], marginRight: theme.space[1] }}
        >
          {meta}
        </AppText>
      ) : null}
      {readerOpen && text !== undefined ? <UserMessageReader text={text} onClose={() => setReaderOpen(false)} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  column: { alignItems: "flex-end" },
  text: { gap: 6 },
  disclosure: { minHeight: 44, justifyContent: "center" },
});
