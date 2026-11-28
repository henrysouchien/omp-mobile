import { useMemo, type ReactElement, type ReactNode } from "react";
import { StyleSheet, View, type RefreshControlProps, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { MarkdownDocumentView } from "../markdown/Markdown";
import type { FileTarget } from "../markdown/model";
import { markdownBlockIndexAtLine, parseMarkdownChunked } from "../markdown/parse";
import { CodeLinesView } from "./CodeLinesView";
import { isMarkdownPath } from "./diffSyntax";

/** T3 `FileMarkdownPreview`: 18pt padding, text column capped at 760pt. */
const RENDERED_PADDING = 18;
const RENDERED_MAX_WIDTH = 760;

export type ReaderMode = "rendered" | "raw";

export interface ReaderViewProps {
  /** The file's path as the host names it; picks the grammar and whether `rendered` applies. */
  readonly path: string;
  readonly text: string;
  /**
   * `raw`: the source with line numbers and syntax colors (T3 "Source", the default). `rendered`: Markdown files
   * render as a document (T3 "Preview"); other files show the source either way.
   */
  readonly mode: ReaderMode;
  /** 1-based line to open at: tinted in the source; in a rendered document, the block holding it. */
  readonly initialLine?: number;
  /** Source view wraps long lines instead of scrolling sideways. */
  readonly wrap?: boolean;
  /** Height of the body on screen before layout (window minus navigation header); see `CodeLinesView`. */
  readonly viewportHeight?: number;
  /** Link tap inside a rendered document (in-document `#anchor`s scroll by themselves). */
  readonly onLinkPress?: (href: string) => void;
  /** File chip tap inside a rendered document; the path is as authored, relative to this file's directory. */
  readonly onFilePress?: (target: FileTarget) => void;
  readonly onCopyCode?: (code: string) => void | Promise<void>;
  /** Pull-to-refresh on the body's vertical list. */
  readonly refreshControl?: ReactElement<RefreshControlProps>;
  /** Shown above the body, viewport-wide and fixed (the source view scrolls sideways): e.g. a truncation notice. */
  readonly header?: ReactNode;
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * File reader body: plain strings in, no host types. Markdown in `rendered` mode is a virtualized document
 * (`MarkdownDocumentView` over `parseMarkdownChunked`); everything else is `CodeLinesView`.
 */
export function ReaderView({
  path,
  text,
  mode,
  initialLine,
  wrap,
  viewportHeight,
  onLinkPress,
  onFilePress,
  onCopyCode,
  refreshControl,
  header,
  contentContainerStyle,
  style,
}: ReaderViewProps) {
  const rendered = mode === "rendered" && isMarkdownPath(path);
  return (
    <View style={[styles.fill, style]}>
      {header}
      {rendered ? (
        <RenderedMarkdown
          text={text}
          initialLine={initialLine}
          onLinkPress={onLinkPress}
          onFilePress={onFilePress}
          onCopyCode={onCopyCode}
          refreshControl={refreshControl}
          contentContainerStyle={contentContainerStyle}
        />
      ) : (
        <CodeLinesView
          text={text}
          path={path}
          initialLine={initialLine}
          wrap={wrap}
          viewportHeight={viewportHeight}
          refreshControl={refreshControl}
          contentContainerStyle={contentContainerStyle}
        />
      )}
    </View>
  );
}

function RenderedMarkdown({
  text,
  initialLine,
  onLinkPress,
  onFilePress,
  onCopyCode,
  refreshControl,
  contentContainerStyle,
}: {
  readonly text: string;
  readonly initialLine: number | undefined;
  readonly onLinkPress: ((href: string) => void) | undefined;
  readonly onFilePress: ((target: FileTarget) => void) | undefined;
  readonly onCopyCode: ((code: string) => void | Promise<void>) | undefined;
  readonly refreshControl: ReactElement<RefreshControlProps> | undefined;
  readonly contentContainerStyle: StyleProp<ViewStyle>;
}) {
  const { space } = useTheme();
  const document = useMemo(() => parseMarkdownChunked(text), [text]);
  const initialBlockKey =
    initialLine === undefined ? undefined : document.blocks[markdownBlockIndexAtLine(document, initialLine)]?.key;
  return (
    <MarkdownDocumentView
      document={document}
      initialBlockKey={initialBlockKey}
      onLinkPress={onLinkPress}
      onFilePress={onFilePress}
      onCopyCode={onCopyCode}
      refreshControl={refreshControl}
      style={styles.fill}
      contentContainerStyle={[
        styles.renderedColumn,
        { padding: RENDERED_PADDING, paddingBottom: RENDERED_PADDING + space[6] },
        contentContainerStyle,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  renderedColumn: { width: "100%", maxWidth: RENDERED_MAX_WIDTH, alignSelf: "center" },
});
