import type { StyleProp, ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { Markdown } from "../markdown/Markdown";
import type { FileTarget } from "../markdown/model";

export interface AssistantTextProps {
  /** GFM markdown; may be a streaming prefix. */
  readonly text: string;
  /** Link tap; defaults to opening http(s)/mailto/tel URLs externally. */
  readonly onLinkPress?: (href: string) => void;
  /** File chip tap; without it chips are inert. */
  readonly onFilePress?: (target: FileTarget) => void;
  /** Code-block Copy; defaults to expo-clipboard when installed. */
  readonly onCopyCode?: (code: string) => void | Promise<void>;
  readonly style?: StyleProp<ViewStyle>;
}

/** Flat assistant copy on canvas: full column width, no bubble, no avatar. */
export function AssistantText({ text, onLinkPress, onFilePress, onCopyCode, style }: AssistantTextProps) {
  const theme = useTheme();
  return (
    <Markdown
      source={text}
      variant="assistant"
      onLinkPress={onLinkPress}
      onFilePress={onFilePress}
      onCopyCode={onCopyCode}
      style={[{ marginBottom: theme.space[1] }, style]}
    />
  );
}
