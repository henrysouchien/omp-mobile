import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  FlatList,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type RefreshControlProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { useTheme } from "../ThemeProvider";
import {
  highlightCodeProgressive,
  peekHighlightedCode,
  type HighlightScheme,
  type HighlightedCode,
} from "../markdown/highlight";
import { FONT_SCALE_CAPS } from "./AppText";
import { CODE_WRAP_END_PADDING, CodeLineRow, codeContentWidth, monoMetrics } from "./CodeLineRow";
import {
  measuredRowOffsets,
  openingScroll,
  revealRowOffset,
  wrappedRowOffsets,
  type OpeningScroll,
} from "./codeLinesLayout";
import { languageForPath } from "./diffSyntax";

/** A reader highlights whole files up to the companion's 1 MiB read cap (fences stop at 100 K). */
export const CODE_LINES_HIGHLIGHT_MAX_CHARS = 1 << 20;
/** Columns a tab advances on iOS's default 28pt tab stops at 12pt Menlo. */
const TAB_COLUMNS = 4;
/** How long after mount the opened line is kept whole on screen while rows measure; a drag ends it sooner. */
const REVEAL_WINDOW_MS = 2000;

export interface CodeLinesViewProps {
  /** Whole file text; CRLF is shown as LF. */
  readonly text: string;
  /** Picks the grammar (`languageForPath`). */
  readonly path: string;
  /** Shiki colors, delivered top-down as batches finish (default true). */
  readonly highlight?: boolean;
  /** 1-based line to open at; it is tinted and placed 30% down the viewport. */
  readonly initialLine?: number;
  /** Wrap long lines instead of scrolling sideways (rows then vary in height). */
  readonly wrap?: boolean;
  /**
   * Height the list will have on screen, known before it lays out (the window minus the navigation header). Places
   * a line near the end of the file at mount without a pull-back after layout. Defaults to the window height.
   */
  readonly viewportHeight?: number;
  readonly refreshControl?: ReactElement<RefreshControlProps>;
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
  readonly style?: StyleProp<ViewStyle>;
}

interface Line {
  readonly key: string;
  readonly number: number;
  readonly text: string;
}

/** Tokens per line so far: `undefined` while highlighting has not delivered, `null` when the file renders plain. */
function useProgressiveHighlight(
  text: string,
  language: string | null,
  scheme: HighlightScheme,
): HighlightedCode | null | undefined {
  const request = useMemo(() => ({ text, language, scheme }), [text, language, scheme]);
  const cached = useMemo(
    () =>
      request.language
        ? peekHighlightedCode(request.text, request.language, request.scheme, {
            maxChars: CODE_LINES_HIGHLIGHT_MAX_CHARS,
          })
        : null,
    [request],
  );
  const [delivered, setDelivered] = useState<{ readonly request: typeof request; readonly lines: HighlightedCode | null }>(
    { request, lines: null },
  );
  useEffect(() => {
    if (cached !== undefined) return;
    const progress = highlightCodeProgressive(
      request.text,
      request.language,
      request.scheme,
      (lines) => setDelivered({ request, lines }),
      { maxChars: CODE_LINES_HIGHLIGHT_MAX_CHARS },
    );
    void progress.done.then((lines) => {
      if (lines === null) setDelivered({ request, lines: null });
    });
    return progress.cancel;
  }, [request, cached]);
  if (cached !== undefined) return cached;
  return delivered.request === request ? delivered.lines : undefined;
}

/**
 * Rows `CodeLinesView` shows for `text`, without splitting it: CRLF and lone CR break like LF, and a final line
 * break ends the last line rather than starting an empty one ("a\nb\n" is 2 lines).
 */
export function codeLineCount(text: string): number {
  let breaks = 0;
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charCodeAt(at);
    if (char === 10 || (char === 13 && text.charCodeAt(at + 1) !== 10)) breaks += 1;
  }
  const last = text.charCodeAt(text.length - 1);
  return breaks > 0 && (last === 10 || last === 13) ? breaks : breaks + 1;
}

/**
 * Source view of one file (T3 `JavaScriptSourceFileSurface`): numbered rows in mono 12/22 behind a gutter,
 * Shiki colors that fill in top-down, long lines scrolling sideways together (or wrapping), the opened line
 * tinted. Virtualized at a fixed pitch (wrapped heights estimated, then measured as rows draw), so thousands of
 * lines scroll smoothly and an opened line is placed at mount and kept whole on screen.
 */
export function CodeLinesView({
  text,
  path,
  highlight = true,
  initialLine,
  wrap = false,
  viewportHeight,
  refreshControl,
  contentContainerStyle,
  style,
}: CodeLinesViewProps) {
  const theme = useTheme();
  const { colors, codeSurface: code } = theme;
  const { width: screenWidth, height: screenHeight, fontScale } = useWindowDimensions();
  const metrics = monoMetrics(theme, fontScale);
  const normalized = useMemo(() => text.replace(/\r\n?/g, "\n"), [text]);
  const lines = useMemo((): readonly Line[] => {
    const all = normalized.split("\n");
    // A final newline ends the last line rather than starting an empty one (`codeLineCount`).
    if (all.length > 1 && all[all.length - 1] === "") all.pop();
    return all.map((line, index) => ({ key: String(index), number: index + 1, text: line }));
  }, [normalized]);
  const tokens = useProgressiveHighlight(normalized, highlight ? languageForPath(path) : null, theme.scheme);

  const gutterWidth = useMemo(() => {
    const digits = String(lines.length).length;
    const numberCharWidth = (metrics.charWidth * code.lineNumberFontSize) / code.fontSize;
    return Math.max(code.gutterWidth, Math.ceil(digits * numberCharWidth) + code.padding * 2);
  }, [lines.length, metrics.charWidth, code]);
  const width = useMemo(() => {
    let maxColumns = 0;
    for (const line of lines) {
      let columns = line.text.length;
      for (let at = line.text.indexOf("\t"); at >= 0; at = line.text.indexOf("\t", at + 1)) columns += TAB_COLUMNS - 1;
      if (columns > maxColumns) maxColumns = columns;
    }
    return codeContentWidth(maxColumns, theme, screenWidth, metrics.charWidth, 0, gutterWidth);
  }, [lines, theme, screenWidth, metrics.charWidth, gutterWidth]);

  // Wrapped rows vary in height: estimate each from its monospace columns, so the list mounts at the target like
  // the fixed-pitch one. The wrapped list spans the window; text line height scales like the font (capped).
  const wrapEstimate = useMemo(() => {
    if (!wrap) return undefined;
    const textWidth = screenWidth - gutterWidth - code.padding - CODE_WRAP_END_PADDING;
    return wrappedRowOffsets(
      lines,
      Math.floor(textWidth / metrics.charWidth),
      TAB_COLUMNS,
      metrics.pitch,
      code.lineHeight * Math.min(fontScale, FONT_SCALE_CAPS.mono),
    );
  }, [wrap, lines, screenWidth, gutterWidth, code, metrics.pitch, metrics.charWidth, fontScale]);
  // The text view can break a line differently from the estimate: each drawn row reports its height, and the
  // offsets use it from the next frame on, so rows after it start where it ends and the scroll extent is real. Rows
  // on screen keep their place while rows above them are corrected (`maintainVisibleContentPosition`).
  const measured = useRef({ estimate: wrapEstimate, heights: new Map<number, number>() });
  if (measured.current.estimate !== wrapEstimate) measured.current = { estimate: wrapEstimate, heights: new Map() };
  const [measuredVersion, setMeasuredVersion] = useState(0);
  const versionFrame = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (versionFrame.current !== null) cancelAnimationFrame(versionFrame.current);
    },
    [],
  );
  // `measuredVersion` marks new heights in `measured`.
  const wrapOffsets = useMemo(
    () => (wrapEstimate ? measuredRowOffsets(wrapEstimate, measured.current.heights) : undefined),
    [wrapEstimate, measuredVersion],
  );
  // One stable handler per row, so a re-measure does not re-render the memoized rows.
  const rowLayouts = useRef(new Map<number, (event: LayoutChangeEvent) => void>());
  const rowLayout = (index: number) => {
    let handler = rowLayouts.current.get(index);
    if (handler === undefined) {
      handler = (event: LayoutChangeEvent) => {
        const { estimate, heights } = measured.current;
        if (estimate === undefined || index + 1 >= estimate.length) return;
        const height = event.nativeEvent.layout.height;
        const known = heights.get(index) ?? estimate[index + 1]! - estimate[index]!;
        if (Math.abs(height - known) < 0.5) return;
        heights.set(index, height);
        versionFrame.current ??= requestAnimationFrame(() => {
          versionFrame.current = null;
          setMeasuredVersion((version) => version + 1);
        });
      };
      rowLayouts.current.set(index, handler);
    }
    return handler;
  };

  const targetIndex =
    initialLine !== undefined && initialLine >= 1 ? Math.min(Math.floor(initialLine), lines.length) - 1 : undefined;
  // Open with the target already 30% down (or the last screen showing), no scroll pass after layout. The native
  // view applies `contentOffset` at mount; with `initialScrollIndex` alone the list scrolls only after its content
  // size arrives, so a push would show the rows unscrolled first. The index picks the first rows rendered.
  // Fixed per wrap mode once placed: a refresh, rotation or Dynamic Type change must not jump the reader.
  const openings = useRef(new Map<boolean, OpeningScroll | undefined>());
  if (!openings.current.has(wrap)) {
    openings.current.set(
      wrap,
      targetIndex === undefined
        ? undefined
        : openingScroll(
            targetIndex,
            (index) => (wrapOffsets ? wrapOffsets[index]! : index * metrics.pitch),
            lines.length,
            viewportHeight ?? screenHeight,
          ),
    );
  }
  const opening = openings.current.get(wrap);
  const initialOffset = useMemo(() => (opening ? { x: 0, y: opening.offset } : undefined), [opening]);

  // The opened line must end up whole on screen: the mount offset comes from estimates and from a viewport
  // that a notice above the list shrinks, so once the rows, the list and its content have real sizes the
  // line is scrolled into view, bottom-aligned (the last line with the padding below it). Only until the reader
  // scrolls by hand, and only while the opening settles.
  const listRef = useRef<FlatList<Line>>(null);
  const view = useRef({ y: initialOffset?.y ?? 0, viewport: 0, content: 0 });
  const [revealing, setRevealing] = useState(targetIndex !== undefined);
  useEffect(() => {
    if (!revealing) return;
    const timer = setTimeout(() => setRevealing(false), REVEAL_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [revealing]);
  const reveal = useCallback(() => {
    const { viewport, content, y } = view.current;
    if (!revealing || targetIndex === undefined || viewport <= 0 || content <= 0) return;
    const rowTop = (index: number) => (wrapOffsets ? wrapOffsets[index]! : index * metrics.pitch);
    const last = targetIndex === lines.length - 1;
    const offset = revealRowOffset(
      rowTop(targetIndex),
      last ? content : rowTop(targetIndex + 1),
      y,
      viewport,
      content,
    );
    if (offset === null) return;
    view.current.y = offset;
    listRef.current?.scrollToOffset({ offset, animated: false });
  }, [revealing, targetIndex, wrapOffsets, metrics.pitch, lines.length]);
  useEffect(reveal, [reveal]);
  const stopRevealing = useCallback(() => setRevealing(false), []);
  const onListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      view.current.viewport = event.nativeEvent.layout.height;
      reveal();
    },
    [reveal],
  );
  const onContentSizeChange = useCallback(
    (_: number, height: number) => {
      view.current.content = height;
      reveal();
    },
    [reveal],
  );
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    view.current.y = event.nativeEvent.contentOffset.y;
  }, []);

  const list = (
    <FlatList
      ref={listRef}
      data={lines}
      extraData={tokens}
      style={wrap ? [styles.fill, style] : { width }}
      contentContainerStyle={contentContainerStyle}
      refreshControl={refreshControl}
      keyExtractor={(line) => line.key}
      renderItem={({ item, index }) => (
        <CodeLineRow
          text={item.text}
          tokens={tokens?.[index]}
          lineNumber={item.number}
          lineNumberColor={colors.textMuted}
          gutterWidth={gutterWidth}
          pitch={metrics.pitch}
          width={width}
          backgroundColor={index === targetIndex ? colors.primarySelectedSurface : undefined}
          wrap={wrap}
          selectable
          onLayout={wrap ? rowLayout(index) : undefined}
          accessibilityLabel={`Line ${item.number}: ${item.text}`}
        />
      )}
      getItemLayout={(_, index) =>
        wrapOffsets
          ? { length: wrapOffsets[index + 1]! - wrapOffsets[index]!, offset: wrapOffsets[index]!, index }
          : { length: metrics.pitch, offset: metrics.pitch * index, index }
      }
      initialScrollIndex={opening?.index}
      contentOffset={initialOffset}
      // Rows above the first rendered one are estimates while wrapping; when they render and measure, keep the rows
      // on screen in place rather than shifting them by the estimate's error.
      maintainVisibleContentPosition={wrap ? KEEP_VISIBLE_ROWS : undefined}
      onLayout={onListLayout}
      onContentSizeChange={onContentSizeChange}
      onScroll={onScroll}
      scrollEventThrottle={16}
      onScrollBeginDrag={revealing ? stopRevealing : undefined}
      onScrollToTop={revealing ? stopRevealing : undefined}
      initialNumToRender={60}
      maxToRenderPerBatch={40}
      windowSize={11}
      directionalLockEnabled
    />
  );
  if (wrap) return list;
  return (
    <ScrollView
      horizontal
      directionalLockEnabled
      showsHorizontalScrollIndicator={false}
      style={[styles.fill, style]}
    >
      {list}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});

const KEEP_VISIBLE_ROWS = { minIndexForVisible: 0 };
