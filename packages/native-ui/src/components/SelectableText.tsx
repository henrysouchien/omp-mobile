import { UITextView } from "@bsky.app/react-native-uitextview";
import type { ComponentProps } from "react";

import { useTheme } from "../ThemeProvider";
import { textStyleFor, type AppTextProps } from "./AppText";

/**
 * AppText backed by a native UITextView on iOS, so a long press selects a word with handles and the
 * user can copy any range. RN `<Text selectable>` is UILabel-like: it only copies the whole block.
 * Styled runs inside it must be `SelectableSpan`s (not RN `Text`). UITextView ignores `maxFontSizeMultiplier`,
 * so selectable prose scales with Dynamic Type uncapped; keep it in layouts that grow.
 */
export function SelectableText({
  variant = "body",
  tone = "default",
  weight = "regular",
  mono = false,
  style,
  ...props
}: Omit<AppTextProps, "selectable">) {
  const theme = useTheme();
  return (
    <UITextView
      {...props}
      selectable
      uiTextView
      style={[textStyleFor(theme, variant, tone, weight, mono), style]}
    />
  );
}

/** A styled run inside `SelectableText`; inherits the enclosing style and overrides with its own. */
export function SelectableSpan(props: Omit<ComponentProps<typeof UITextView>, "selectable" | "uiTextView">) {
  return <UITextView {...props} selectable uiTextView />;
}
