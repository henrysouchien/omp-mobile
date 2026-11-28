import { memo, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import {
  highlightCode,
  peekHighlightedCode,
  resolveHighlightLanguage,
  type HighlightScheme,
  type HighlightedCode,
  type HighlightToken,
} from "../markdown/highlight";
import { AppText } from "./AppText";
import { codeTextChunks } from "./codeTextChunks";
import { SelectableSpan, SelectableText } from "./SelectableText";
import { Symbol } from "./Symbol";

// Metro resolves `require` natively; declared locally so this package needs no Node typings.
declare const require: (id: string) => unknown;

type CopyText = (text: string) => Promise<void>;

/** Optional peers: Metro treats a `require` inside try/catch as an optional dependency. */
function loadClipboardCopy(): CopyText | null {
  let clipboard: unknown;
  try {
    clipboard = require("expo-clipboard");
  } catch {
    return null;
  }
  if (!clipboard || typeof clipboard !== "object" || !("setStringAsync" in clipboard)) return null;
  const setStringAsync = clipboard.setStringAsync;
  if (typeof setStringAsync !== "function") return null;
  let haptics: unknown = null;
  try {
    haptics = require("expo-haptics");
  } catch {
    haptics = null;
  }
  const impact =
    haptics && typeof haptics === "object" && "impactAsync" in haptics && typeof haptics.impactAsync === "function"
      ? haptics.impactAsync
      : null;
  return async (text) => {
    await setStringAsync(text);
    // "light" is expo-haptics' ImpactFeedbackStyle.Light; T3 pairs copy with a light tap.
    if (impact) void Promise.resolve(impact("light")).catch(() => undefined);
  };
}

/** expo-clipboard write + light haptic; `null` when expo-clipboard isn't installed. */
export const copyToClipboard: ((text: string) => Promise<void>) | null = loadClipboardCopy();
/** How long a Copy control shows its "copied" checkmark (T3 CopyTextButton). */
export const COPY_FEEDBACK_MS = 1200;

export interface CodeBlockProps {
  readonly code: string;
  /** Fence language; drives the header label and highlighting. */
  readonly language?: string | null;
  /** False while a streaming fence is still open: the body stays plain until it closes. */
  readonly closed?: boolean;
  /** Shiki highlighting (T3 enables it for assistant fences, not user bubbles). Default true. */
  readonly highlight?: boolean;
  /** `userBubble` draws on the user bubble fill instead of the canvas. */
  readonly tone?: "canvas" | "userBubble";
  /** Copy handler; defaults to expo-clipboard when installed. Without either, no Copy button. */
  readonly onCopy?: (code: string) => void | Promise<void>;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Fenced code card (T3 `NativeCodeBlock`, NativeMarkdownBlock.tsx:149-216): uppercased language
 * header with Copy, horizontally scrolling selectable mono body, Shiki token colors once settled.
 */
export const CodeBlock = memo(function CodeBlock({
  code,
  language = null,
  closed = true,
  highlight = true,
  tone = "canvas",
  onCopy,
  style,
}: CodeBlockProps) {
  const theme = useTheme();
  const { colors, fonts, markdown } = theme;
  const onUser = tone === "userBubble";
  const textColor = onUser ? colors.userBubbleForeground : colors.codeFg;
  const mutedColor = onUser ? colors.userBubbleForegroundMuted : colors.textMuted;
  const borderColor = onUser ? colors.userInlineCodeBg : colors.markdownRule;
  const label = language ? language.toUpperCase() : "CODE";
  const lines = useHighlightedCode(code, language, theme.scheme, highlight && closed);
  const rows = useMemo(() => codeTextChunks(code, lines), [code, lines]);
  const copy = onCopy ?? copyToClipboard;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: onUser ? colors.userFenceBg : colors.codeBg, borderColor },
        style,
      ]}
    >
      <View style={[styles.header, { borderBottomColor: borderColor }]}>
        <AppText
          numberOfLines={1}
          style={[styles.label, { color: mutedColor, fontFamily: fonts.mono, fontSize: markdown.codeFontSize }]}
        >
          {label}
        </AppText>
        {copy ? (
          <CopyButton
            text={code}
            copy={copy}
            accessibilityLabel={language ? `Copy ${language.toLowerCase()} code` : "Copy code"}
            tint={mutedColor}
            copiedTint={onUser ? colors.userBubbleForeground : colors.markdownLink}
            borderColor={borderColor}
          />
        ) : null}
      </View>
      <ScrollView
        horizontal
        bounces={false}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.body}
      >
        <View>
          {rows.map((row, rowIndex) => (
            <View key={rowIndex} style={[styles.chunkRow, { minHeight: markdown.codeLineHeight }]}>
              {row.map((chunk, chunkIndex) => (
                <SelectableText
                  key={chunkIndex}
                  style={{
                    color: textColor,
                    fontFamily: fonts.mono,
                    fontSize: markdown.codeFontSize,
                    lineHeight: markdown.codeLineHeight,
                  }}
                >
                  {chunk.tokens ? tokenRuns(chunk.tokens) : chunk.text}
                </SelectableText>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
});

function tokenRuns(tokens: readonly HighlightToken[]): ReactNode[] {
  return tokens.map((token, tokenIndex) => {
    const italic = (token.fontStyle & 1) === 1;
    const bold = (token.fontStyle & 2) === 2;
    if (token.color === null && !italic && !bold) return token.content;
    return (
      <SelectableSpan
        key={tokenIndex}
        style={{
          ...(token.color ? { color: token.color } : null),
          ...(italic ? { fontStyle: "italic" as const } : null),
          ...(bold ? { fontWeight: "bold" as const } : null),
        }}
      >
        {token.content}
      </SelectableSpan>
    );
  });
}

/**
 * Tokens for a settled fence. Cached results paint in the same render (no plain flash on remount or
 * list recycle); otherwise the body is plain until the deferred highlight job resolves.
 */
function useHighlightedCode(
  code: string,
  language: string | null,
  scheme: HighlightScheme,
  enabled: boolean,
): HighlightedCode | null {
  const cached = enabled && resolveHighlightLanguage(language) ? peekHighlightedCode(code, language, scheme) : null;
  const pending = cached === undefined;
  const [, settled] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!pending) return;
    let live = true;
    void highlightCode(code, language, scheme).then(() => {
      if (live) settled();
    });
    return () => {
      live = false;
    };
  }, [pending, code, language, scheme]);
  return cached ?? null;
}

function CopyButton(props: {
  readonly text: string;
  readonly copy: (text: string) => void | Promise<void>;
  readonly accessibilityLabel: string;
  readonly tint: string;
  readonly copiedTint: string;
  readonly borderColor: string;
}) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const reset = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      clearTimeout(reset.current ?? undefined);
    },
    [],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={copied ? "Copied" : props.accessibilityLabel}
      disabled={props.text.length === 0}
      hitSlop={8}
      onPress={async () => {
        try {
          await props.copy(props.text);
        } catch {
          return;
        }
        setCopied(true);
        clearTimeout(reset.current ?? undefined);
        reset.current = setTimeout(() => {
          setCopied(false);
          reset.current = null;
        }, COPY_FEEDBACK_MS);
      }}
      style={({ pressed }) => [
        styles.copy,
        { borderColor: props.borderColor, opacity: pressed ? theme.motion.pressedOpacity : 1 },
      ]}
    >
      <Symbol
        name={copied ? "checkmark" : "doc.on.doc"}
        fallbackGlyph={copied ? "✓" : "⧉"}
        size={14}
        tintColor={copied ? props.copiedTint : props.tint}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    alignSelf: "stretch",
    borderWidth: 1,
    borderRadius: 10,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  header: {
    minHeight: 42,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: 1,
    paddingLeft: 14,
    paddingRight: 6,
  },
  label: { flex: 1 },
  copy: {
    width: 34,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 9,
    borderCurve: "continuous",
    borderWidth: 1,
  },
  body: { paddingHorizontal: 14, paddingVertical: 12 },
  chunkRow: { flexDirection: "row", alignItems: "flex-start" },
});
