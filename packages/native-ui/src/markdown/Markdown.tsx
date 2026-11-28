import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  FlatList,
  Linking,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type AccessibilityActionEvent,
  type GestureResponderEvent,
  type RefreshControlProps,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";

import { useTheme } from "../ThemeProvider";
import { CodeBlock } from "../components/CodeBlock";
import { SelectableSpan, SelectableText } from "../components/SelectableText";
import { Symbol } from "../components/Symbol";
import { useScrollToIndex } from "../components/useScrollToIndex";
import type { Theme } from "../theme";
import type { FileTarget, MarkdownBlock, MarkdownInline, MarkdownListItem, MarkdownTopBlock, TableAlign } from "./model";
import { chipContains } from "./chipTouch";
import { inlineChunks, inlineText, MARKDOWN_TEXT_CHUNK_BUDGETS } from "./inlineChunks";
import {
  fileChipSymbol,
  inlinePlainText,
  markdownBlockIndexForAnchor,
  parseMarkdown,
  type MarkdownDocument,
} from "./parse";

export type MarkdownVariant = "assistant" | "user";

export interface MarkdownProps {
  /** GFM source; may be a streaming prefix (open fences render plain until closed). */
  readonly source: string;
  /**
   * `assistant`: canvas colors, soft breaks collapse to spaces, fences highlighted.
   * `user`: bubble colors, soft breaks kept, fences plain (T3 ThreadFeed.tsx:1264 vs 1298).
   */
  readonly variant?: MarkdownVariant;
  /** Link tap; defaults to opening http(s)/mailto/tel URLs externally. */
  readonly onLinkPress?: (href: string) => void;
  /** File chip tap with the authored path and cited position; without it chips are inert. */
  readonly onFilePress?: (target: FileTarget) => void;
  /** Code-block Copy; defaults to expo-clipboard when installed. */
  readonly onCopyCode?: (code: string) => void | Promise<void>;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Parses `source`, reusing the previous parse when the new source extends it (streaming), so only
 * the trailing block is re-lexed and unchanged blocks keep object identity.
 */
export function useMarkdownDocument(source: string): MarkdownDocument {
  const previous = useRef<MarkdownDocument | undefined>(undefined);
  return useMemo(() => (previous.current = parseMarkdown(source, previous.current)), [source]);
}

const EXTERNAL_HREF = /^(https?:|mailto:|tel:)/i;

/** UITextView maps numeric "700" to semibold; the keyword gives the true bold face T3 draws. */
const BOLD = "bold" as const;
/** Chip icon where SF Symbols are unavailable (no document glyph ships in iOS fonts; AppleSymbols has ▤). */
const FILE_GLYPH = "▤";
/**
 * T3ContextChip.h:102-158 in ems of the chip font: pill height, left inset to the icon, icon size, label start and
 * right inset. The label is measured content, so the pill is its width plus 2.5em.
 */
const CHIP_HEIGHT_EM = 1.41;
const CHIP_INSET_EM = 0.5;
const CHIP_ICON_EM = 1.17;
const CHIP_LABEL_START_EM = 2;
/** SF Pro ascender + descender (1950 − 494 of 2048 units): T3 centers the chip on this box of the run font. */
const SF_ASCENT_PLUS_DESCENT_EM = 0.711;

interface Palette {
  readonly text: string;
  readonly strong: string;
  readonly muted: string;
  readonly link: string;
  readonly linkUnderline: boolean;
  readonly inlineCodeFg: string;
  readonly quoteBorder: string;
  readonly rule: string;
  readonly tableHeaderBg: string;
}

interface RenderContext {
  readonly theme: Theme;
  readonly variant: MarkdownVariant;
  readonly palette: Palette;
  readonly openLink: (href: string) => void;
  readonly canOpen: (href: string) => boolean;
  readonly openFile: ((target: FileTarget) => void) | undefined;
  readonly copyCode: ((code: string) => void | Promise<void>) | undefined;
}

const MarkdownContext = createContext<RenderContext | null>(null);

function useRenderContext(): RenderContext {
  const context = useContext(MarkdownContext);
  if (!context) throw new Error("Markdown blocks must render inside <Markdown>");
  return context;
}

interface MarkdownHandlers {
  readonly onLinkPress: ((href: string) => void) | undefined;
  readonly onFilePress: ((target: FileTarget) => void) | undefined;
  readonly onCopyCode: ((code: string) => void | Promise<void>) | undefined;
}

/**
 * Render context shared by `Markdown` and `MarkdownDocumentView`. Handlers go through a ref so inline lambdas
 * from the caller don't invalidate every memoized block; only their presence is a dependency.
 */
function useMarkdownRenderContext(variant: MarkdownVariant, handlers: MarkdownHandlers): RenderContext {
  const theme = useTheme();
  const latest = useRef(handlers);
  latest.current = handlers;
  const hasLinkHandler = handlers.onLinkPress !== undefined;
  const hasFileHandler = handlers.onFilePress !== undefined;
  const hasCopyHandler = handlers.onCopyCode !== undefined;

  return useMemo((): RenderContext => {
    const { colors } = theme;
    const user = variant === "user";
    const palette: Palette = user
      ? {
          text: colors.userBubbleForeground,
          strong: colors.userBubbleForeground,
          muted: colors.userBubbleForegroundMuted,
          link: colors.userBubbleForeground,
          linkUnderline: true,
          inlineCodeFg: colors.userBubbleForegroundMuted,
          quoteBorder: colors.userBubbleForegroundMuted,
          rule: colors.userInlineCodeBg,
          tableHeaderBg: colors.userInlineCodeBg,
        }
      : {
          text: colors.text,
          strong: colors.text,
          muted: colors.textMuted,
          link: colors.markdownLink,
          linkUnderline: false,
          inlineCodeFg: colors.inlineCodeFg,
          quoteBorder: colors.markdownQuoteBorder,
          rule: colors.markdownRule,
          tableHeaderBg: colors.codeBg,
        };
    const openLink = (href: string) => {
      const custom = latest.current.onLinkPress;
      if (custom) custom(href);
      else if (EXTERNAL_HREF.test(href)) void Linking.openURL(href).catch(() => undefined);
    };
    return {
      theme,
      variant,
      palette,
      openLink,
      canOpen: (href) => hasLinkHandler || EXTERNAL_HREF.test(href),
      openFile: hasFileHandler ? (target) => latest.current.onFilePress?.(target) : undefined,
      copyCode: hasCopyHandler ? (code) => latest.current.onCopyCode?.(code) : undefined,
    };
  }, [theme, variant, hasLinkHandler, hasFileHandler, hasCopyHandler]);
}

/** GFM renderer mirroring T3's markdown styles (ThreadFeed.tsx `useMarkdownStyles`, NativeMarkdownBlock.tsx). */
export function Markdown({ source, variant = "assistant", onLinkPress, onFilePress, onCopyCode, style }: MarkdownProps) {
  const theme = useTheme();
  const document = useMarkdownDocument(source);
  const context = useMarkdownRenderContext(variant, { onLinkPress, onFilePress, onCopyCode });

  if (document.blocks.length === 0) return null;
  const blocks = document.blocks;
  return (
    <MarkdownContext.Provider value={context}>
      <View style={style}>
        {blocks.map((block, index) => {
          const previous = blocks[index - 1];
          return (
            <BlockView
              key={block.key}
              block={block}
              spaceBefore={previous ? blockSpacing(theme.markdown, previous, block) : 0}
              depth={0}
              richList={isRichBlock(block)}
            />
          );
        })}
      </View>
    </MarkdownContext.Provider>
  );
}

export interface MarkdownDocumentViewProps {
  /** A whole document (`parseMarkdownChunked` for long files). */
  readonly document: MarkdownDocument;
  /**
   * Link tap. An in-document `#anchor` that names a heading scrolls there instead; without a handler, other
   * links open externally when they are http(s)/mailto/tel.
   */
  readonly onLinkPress?: (href: string) => void;
  /** File chip tap with the path as authored in the document (relative paths are relative to it). */
  readonly onFilePress?: (target: FileTarget) => void;
  readonly onCopyCode?: (code: string) => void | Promise<void>;
  /** Opens scrolled to this top-level block (`MarkdownTopBlock.key`). */
  readonly initialBlockKey?: string;
  readonly ListHeaderComponent?: ReactElement | null;
  readonly refreshControl?: ReactElement<RefreshControlProps>;
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * A long Markdown document as a virtualized list of its top-level blocks: the same block views, spacing and
 * styles as `<Markdown variant="assistant">`, but only the blocks near the viewport are mounted.
 */
export function MarkdownDocumentView({
  document,
  onLinkPress,
  onFilePress,
  onCopyCode,
  initialBlockKey,
  ListHeaderComponent,
  refreshControl,
  contentContainerStyle,
  style,
}: MarkdownDocumentViewProps) {
  const theme = useTheme();
  const listRef = useRef<FlatList<MarkdownTopBlock>>(null);
  const initialIndex = initialBlockKey ? document.blocks.findIndex((block) => block.key === initialBlockKey) : -1;
  const { scrollTo, onScrollToIndexFailed } = useScrollToIndex(
    listRef,
    initialIndex > 0 ? { index: initialIndex, viewPosition: 0 } : undefined,
  );
  const current = useRef({ document, onLinkPress, scrollTo });
  current.current = { document, onLinkPress, scrollTo };
  // Always a handler, so every link is pressable: anchors resolve here, the rest go to the caller.
  const followLink = useMemo(
    () => (href: string) => {
      const { document: doc, onLinkPress: custom, scrollTo: scroll } = current.current;
      const heading = href.startsWith("#") ? markdownBlockIndexForAnchor(doc, href) : -1;
      if (heading >= 0) scroll({ index: heading, viewPosition: 0 }, true);
      else if (custom) custom(href);
      else if (EXTERNAL_HREF.test(href)) void Linking.openURL(href).catch(() => undefined);
    },
    [],
  );
  const context = useMarkdownRenderContext("assistant", { onLinkPress: followLink, onFilePress, onCopyCode });
  const blocks = document.blocks;

  return (
    <MarkdownContext.Provider value={context}>
      <FlatList
        ref={listRef}
        data={blocks}
        style={style}
        contentContainerStyle={contentContainerStyle}
        ListHeaderComponent={ListHeaderComponent}
        refreshControl={refreshControl}
        keyExtractor={(block) => block.key}
        renderItem={({ item, index }) => {
          const previous = blocks[index - 1];
          return (
            <BlockView
              block={item}
              spaceBefore={previous ? blockSpacing(theme.markdown, previous, item) : 0}
              depth={0}
              richList={isRichBlock(item)}
            />
          );
        }}
        onScrollToIndexFailed={onScrollToIndexFailed}
        initialNumToRender={12}
        maxToRenderPerBatch={8}
        windowSize={9}
      />
    </MarkdownContext.Provider>
  );
}

/**
 * T3 renders runs of text blocks (paragraphs, headings, plain lists) as one native attributed string and
 * everything else as views (nativeMarkdownText.ts:850-863). The two paths space and lay out lists differently.
 */
function isRichBlock(block: MarkdownBlock): boolean {
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return false;
    case "list":
      return block.items.some((item) => item.blocks.some(isRichBlock));
    default:
      return true;
  }
}

/**
 * Space above a top-level block. Inside a text run T3 inserts a spacer line (nativeMarkdownText.ts:768-775), plus
 * the last list item's paragraph spacing; between view chunks it pads (nativeMarkdownText.ts:922-943). The first
 * block gets none and the last adds none, so a message ends at its text.
 */
function blockSpacing(tokens: Theme["markdown"], previous: MarkdownBlock, current: MarkdownBlock): number {
  if (current.kind === "heading") return tokens.headingSpaceBefore;
  if (previous.kind === "heading") return tokens.headingSpaceAfter;
  if (!isRichBlock(previous) && !isRichBlock(current)) {
    return tokens.textBlockSpace + (previous.kind === "list" ? tokens.listItemSpace : 0);
  }
  if (previous.kind === "list" && current.kind === "list") return tokens.textBlockSpace;
  return tokens.richBlockSpace;
}

const BlockView = memo(function BlockView({
  block,
  spaceBefore,
  depth,
  richList,
}: {
  readonly block: MarkdownBlock;
  readonly spaceBefore: number;
  readonly depth: number;
  /** Lay lists out as T3's view lists (inside a rich block) rather than its attributed-text lists. */
  readonly richList: boolean;
}) {
  const context = useRenderContext();
  const { theme, palette, variant } = context;
  const spacing = spaceBefore > 0 ? { marginTop: spaceBefore } : undefined;

  switch (block.kind) {
    case "paragraph":
      return (
        <BoundedInlineText
          runs={block.inlines}
          textContext="prose"
          fontSize={theme.type.body.fontSize}
          lineHeight={theme.type.body.lineHeight}
          textStyle={{ color: palette.text }}
          style={spacing}
        />
      );
    case "heading": {
      const fontSize = theme.markdown.headingFontSizes[block.level - 1] ?? theme.type.body.fontSize;
      const lineHeight = Math.max(fontSize + 6, theme.type.body.lineHeight + 2);
      return (
        <BoundedInlineText
          runs={block.inlines}
          textContext="narrow"
          heading
          fontSize={fontSize}
          lineHeight={lineHeight}
          textStyle={{ color: palette.strong, fontSize, lineHeight, fontWeight: BOLD }}
          style={spacing}
        />
      );
    }
    case "code":
      return (
        <CodeBlock
          code={block.code}
          language={block.language}
          closed={block.closed}
          highlight={variant === "assistant"}
          tone={variant === "user" ? "userBubble" : "canvas"}
          onCopy={context.copyCode}
          style={spacing}
        />
      );
    case "list":
      return (
        <ListView
          ordered={block.ordered}
          start={block.start}
          items={block.items}
          depth={depth}
          rich={richList}
          style={spacing}
        />
      );
    case "blockquote":
      return (
        <View style={[styles.quote, { borderLeftColor: palette.quoteBorder }, spacing]}>
          <BlockList blocks={block.blocks} depth={depth} gap={6} richList />
        </View>
      );
    case "rule":
      return <View style={[styles.rule, { backgroundColor: palette.rule }, spacing]} />;
    case "table":
      return <TableView align={block.align} header={block.header} rows={block.rows} style={spacing} />;
    case "html":
      return (
        <BoundedInlineText
          runs={[{ kind: "text", text: block.text }]}
          textContext="prose"
          fontSize={theme.type.body.fontSize}
          lineHeight={theme.type.body.lineHeight}
          textStyle={{ color: palette.text }}
          style={spacing}
        />
      );
  }
});

/**
 * Bound every attributed native text surface, not just top-level Markdown blocks. Each continuation
 * keeps its inline styles, links and chip hit-testing; only the original block supplies spacing.
 */
function BoundedInlineText({
  runs,
  textContext,
  heading = false,
  variant = "body",
  fontSize,
  lineHeight,
  textStyle,
  style,
}: {
  readonly runs: readonly MarkdownInline[];
  readonly textContext: keyof typeof MARKDOWN_TEXT_CHUNK_BUDGETS;
  readonly heading?: boolean;
  readonly variant?: "body" | "footnote";
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly textStyle?: StyleProp<TextStyle>;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const context = useRenderContext();
  const { fontScale } = useWindowDimensions();
  // Keep ordinary prose in one drag-selectable view: at the 1.6× prose cap, 2,400 characters
  // at roughly 27 chars/line × 36pt is ~3,200pt. Headings/table cells need narrower budgets.
  const chunks = useMemo(
    () => inlineChunks(runs, context.variant, MARKDOWN_TEXT_CHUNK_BUDGETS[textContext]),
    [runs, context.variant, textContext],
  );
  return (
    <View style={style}>
      {chunks.map((chunk, index) => {
        // A trailing source newline already creates an empty final native line. Let the next
        // text view occupy that line, rather than drawing an extra blank line at each seam.
        const overlapsEmptyLine = index < chunks.length - 1 && inlineText(chunk, context.variant).endsWith("\n");
        const text = (
          <SelectableText
            variant={variant}
            style={[textStyle, overlapsEmptyLine ? { marginBottom: -lineHeight * fontScale } : undefined]}
          >
            {renderInlines(chunk, context, "", fontSize)}
          </SelectableText>
        );
        return heading || hasInteractiveInline(chunk) ? (
          <TextBlock key={index} runs={chunk} heading={heading}>
            {text}
          </TextBlock>
        ) : (
          <View key={index}>{text}</View>
        );
      })}
    </View>
  );
}

function BlockList({
  blocks,
  depth,
  gap,
  richList,
  nestedListInset = 0,
}: {
  readonly blocks: readonly MarkdownBlock[];
  readonly depth: number;
  readonly gap: number;
  readonly richList: boolean;
  /** Horizontal shift for a list nested directly in this block list. */
  readonly nestedListInset?: number;
}) {
  return (
    <View style={{ gap }}>
      {blocks.map((block) =>
        nestedListInset !== 0 && block.kind === "list" ? (
          <View key={block.key} style={{ marginLeft: nestedListInset }}>
            <BlockView block={block} spaceBefore={0} depth={depth} richList={richList} />
          </View>
        ) : (
          <BlockView key={block.key} block={block} spaceBefore={0} depth={depth} richList={richList} />
        ),
      )}
    </View>
  );
}

/** Filled dot, hollow ring, filled square by depth: T3's "•", "◦", "▪︎" (nativeMarkdownText.ts:657-669). */
type BulletShape = "dot" | "ring" | "square";
const BULLETS: readonly BulletShape[] = ["dot", "ring", "square"];

/**
 * Bullet sizes and horizontal centers measured from T3's DM Sans glyphs at the 16pt body (st01). Drawn as views
 * because the system font's "◦" is a 4pt speck; T3's reads at twice that.
 */
const BULLET_GEOMETRY: Record<BulletShape, { readonly size: number; readonly center: number }> = {
  dot: { size: 4, center: 2.5 },
  ring: { size: 6.5, center: 8 },
  square: { size: 4, center: 2.5 },
};
/** Drop from the line's middle to the lowercase x-height middle, where the glyph bullets sit. */
const BULLET_BASELINE_OFFSET = 1.5;

/** Text-list indent per nesting level, measured from the list's own left edge (nativeMarkdownText.ts:590). */
const TEXT_LIST_LEVEL_INDENT = 20;

/**
 * T3 has two list layouts. Plain lists are part of the attributed string: the marker sits at the level indent and a
 * tab stop starts the text at 24 (bullet), 28 (task) or 10 + 8 per marker character (ordered), and items are 2pt
 * apart (nativeMarkdownText.ts:583-687). Lists that hold code, quotes or tables are views with a centered marker
 * column and 5/3pt item gaps (NativeMarkdownBlock.tsx:415-493).
 */
function ListView({
  ordered,
  start,
  items,
  depth,
  rich,
  style,
}: {
  readonly ordered: boolean;
  readonly start: number;
  readonly items: readonly MarkdownListItem[];
  readonly depth: number;
  readonly rich: boolean;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const { theme, palette } = useRenderContext();
  const { fontSize, lineHeight } = theme.type.body;
  // Item text scales with Dynamic Type (RN scales font size and line height), so the marker column, bullet and row
  // must scale too, or an ordered marker like "1." clips at the accessibility sizes.
  const { fontScale } = useWindowDimensions();
  const rowHeight = lineHeight * fontScale;
  const markers = items.map((item, index) =>
    item.checked !== null ? (item.checked ? "☑︎" : "☐︎") : ordered ? `${start + index}.` : null,
  );
  const markerChars = ordered ? Math.max(0, ...markers.map((marker) => (marker ? Array.from(marker).length : 0))) : 0;
  return (
    <View style={[{ gap: rich ? (depth > 0 ? 3 : 5) : theme.markdown.listItemSpace }, style]}>
      {items.map((item, index) => {
        const task = item.checked !== null;
        const marker = markers[index] ?? null;
        const bullet = BULLETS[depth % BULLETS.length] ?? "dot";
        const baseColumn = rich ? (ordered ? 28 : task ? 20 : 18) + 6 : task ? 28 : ordered ? 10 + markerChars * 8 : 24;
        const column = baseColumn * fontScale;
        const text =
          marker !== null && ordered && !task && !rich
            ? `${"\u2007".repeat(Math.max(0, markerChars - Array.from(marker).length))}${marker}`
            : marker;
        return (
          <View key={item.key} style={styles.listRow}>
            <View
              style={[
                styles.marker,
                {
                  width: column,
                  minHeight: rowHeight,
                  paddingRight: rich ? 6 : 0,
                  alignItems: !rich ? "flex-start" : ordered && !task ? "flex-end" : "center",
                },
              ]}
            >
              {text === null ? (
                <BulletMarker
                  shape={bullet}
                  color={palette.text}
                  lineHeight={rowHeight}
                  scale={fontScale}
                  centered={rich}
                />
              ) : ordered && !task ? (
                // The item body is a UITextView, which sets its baseline differently from RN Text: the
                // number shares that view type and style so the two baselines agree.
                <SelectableText style={{ color: palette.text }}>{text}</SelectableText>
              ) : (
                <Text
                  style={{
                    color: palette.text,
                    fontFamily: theme.fonts.sans,
                    fontSize: rich ? 14 : fontSize,
                    lineHeight,
                    transform: rich ? [{ translateY: 3 }] : undefined,
                  }}
                >
                  {text}
                </Text>
              )}
            </View>
            <View style={styles.listBody}>
              <BlockList
                blocks={item.blocks}
                depth={depth + 1}
                gap={2}
                richList={rich}
                nestedListInset={rich ? 0 : (TEXT_LIST_LEVEL_INDENT - baseColumn) * fontScale}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

function BulletMarker({
  shape,
  color,
  lineHeight,
  scale,
  centered,
}: {
  readonly shape: BulletShape;
  readonly color: string;
  /** The row's line height, already scaled. */
  readonly lineHeight: number;
  /** Dynamic Type font scale: the glyph grows with the text beside it. */
  readonly scale: number;
  readonly centered: boolean;
}) {
  const size = BULLET_GEOMETRY[shape].size * scale;
  const center = BULLET_GEOMETRY[shape].center * scale;
  return (
    <View
      style={{
        width: size,
        height: size,
        marginTop: (lineHeight - size) / 2 + BULLET_BASELINE_OFFSET * scale,
        marginLeft: centered ? 0 : center - size / 2,
        borderRadius: shape === "square" ? 0 : size / 2,
        ...(shape === "ring" ? { borderWidth: scale, borderColor: color } : { backgroundColor: color }),
      }}
    />
  );
}

/** Rough SF Pro advances for content-sized columns: body rows at 14pt, the bold header at the 16pt body. */
const TABLE_CHAR_WIDTH = 7.4;
const TABLE_HEADER_CHAR_WIDTH = 8.8;
const TABLE_CELL_PADDING_X = 10;
/** Headroom on an estimated word width: a column a hair narrower than a word breaks it mid-word. */
const TABLE_WORD_MARGIN = 1.15;
/** Rough chip label advance in ems of the chip font (medium, mixed case and dots). */
const CHIP_CHAR_EM = 0.6;
/** Longest word a column widens for; longer tokens (hashes, URLs) wrap inside a column this wide. */
const TABLE_UNBREAKABLE_MAX = 320;

/**
 * Estimated width of a cell's content on one line, and of its widest piece that must not break: a word, or a file
 * chip (one inline view). Unscaled points; `chipFontSize` is the chip's font size.
 */
function cellExtent(
  runs: readonly MarkdownInline[],
  charWidth: number,
  chipFontSize: number,
): { natural: number; unbreakable: number } {
  let natural = 0;
  let unbreakable = 0;
  const visit = (items: readonly MarkdownInline[]) => {
    for (const run of items) {
      switch (run.kind) {
        case "file": {
          const chip = (run.label.length * CHIP_CHAR_EM + CHIP_LABEL_START_EM + CHIP_INSET_EM) * chipFontSize;
          natural += chip;
          unbreakable = Math.max(unbreakable, chip);
          break;
        }
        case "text":
        case "code":
        case "image": {
          const text = run.kind === "image" ? run.alt : run.text;
          natural += text.length * charWidth;
          for (const word of text.split(/\s+/)) {
            unbreakable = Math.max(unbreakable, word.length * charWidth * TABLE_WORD_MARGIN);
          }
          break;
        }
        case "softBreak":
        case "hardBreak":
          natural += charWidth;
          break;
        default:
          visit(run.children);
      }
    }
  };
  visit(runs);
  return { natural, unbreakable };
}

/**
 * T3 `NativeTable` (NativeMarkdownBlock.tsx:239-297): horizontal scroll, bold tinted header at body size, hairline
 * grid. Columns stay content-sized and body rows stay at 14pt: more of a table fits on a phone than T3's 160pt cells.
 */
function TableView({
  align,
  header,
  rows,
  style,
}: {
  readonly align: readonly TableAlign[];
  readonly header: readonly (readonly MarkdownInline[])[];
  readonly rows: readonly (readonly (readonly MarkdownInline[])[])[];
  readonly style?: StyleProp<ViewStyle>;
}) {
  const context = useRenderContext();
  const { theme, palette } = context;
  const { tableCellMinWidth, tableCellMaxWidth, fileChipFontSize } = theme.markdown;
  // Cell text is a UITextView, which scales with Dynamic Type uncapped: the estimates scale with it.
  const { fontScale } = useWindowDimensions();
  const widths = useMemo(
    () =>
      header.map((cell, column) => {
        let { natural, unbreakable } = cellExtent(cell, TABLE_HEADER_CHAR_WIDTH, fileChipFontSize);
        for (const row of rows) {
          const extent = cellExtent(row[column] ?? [], TABLE_CHAR_WIDTH, fileChipFontSize);
          natural = Math.max(natural, extent.natural);
          unbreakable = Math.max(unbreakable, extent.unbreakable);
        }
        const padding = TABLE_CELL_PADDING_X * 2;
        const floor = Math.max(tableCellMinWidth, Math.min(TABLE_UNBREAKABLE_MAX, unbreakable * fontScale + padding));
        return Math.ceil(Math.min(Math.max(tableCellMaxWidth, floor), Math.max(floor, natural * fontScale + padding)));
      }),
    [header, rows, tableCellMinWidth, tableCellMaxWidth, fileChipFontSize, fontScale],
  );
  const border = StyleSheet.hairlineWidth;

  const renderRow = (cells: readonly (readonly MarkdownInline[])[], rowIndex: number) => (
    <View
      key={rowIndex}
      style={[
        styles.tableRow,
        {
          backgroundColor: rowIndex === 0 ? palette.tableHeaderBg : "transparent",
          borderTopWidth: rowIndex === 0 ? 0 : border,
          borderTopColor: palette.rule,
        },
      ]}
    >
      {widths.map((width, column) => {
        const runs = cells[column] ?? [];
        const font = rowIndex === 0 ? theme.type.body : theme.type.footnote;
        const text = (
          <BoundedInlineText
            runs={runs}
            textContext="narrow"
            variant={rowIndex === 0 ? "body" : "footnote"}
            fontSize={font.fontSize}
            lineHeight={font.lineHeight}
            textStyle={{
              color: rowIndex === 0 ? palette.strong : palette.text,
              fontWeight: rowIndex === 0 ? BOLD : theme.fontWeights.regular,
              textAlign: align[column] ?? "left",
            }}
          />
        );
        return (
          <View
            key={column}
            style={[
              styles.tableCell,
              { width, borderLeftWidth: column === 0 ? 0 : border, borderLeftColor: palette.rule },
            ]}
          >
            {text}
          </View>
        );
      })}
    </View>
  );

  return (
    <ScrollView horizontal bounces={false} showsHorizontalScrollIndicator={false} style={style}>
      <View style={[styles.table, { borderColor: palette.rule, borderWidth: border }]}>
        {[header, ...rows].map(renderRow)}
      </View>
    </ScrollView>
  );
}

/**
 * Inline runs → children of one SelectableText (strings + SelectableSpans; no fragments). File chips are inline
 * views; `fontSize` is the enclosing text's, which they center on.
 */
function renderInlines(
  runs: readonly MarkdownInline[],
  context: RenderContext,
  prefix: string,
  fontSize: number,
): ReactNode[] {
  const { palette, theme, variant } = context;
  const nodes: ReactNode[] = [];
  runs.forEach((run, index) => {
    const key = `${prefix}${index}`;
    switch (run.kind) {
      case "text":
        nodes.push(run.text);
        return;
      case "softBreak":
        nodes.push(variant === "user" ? "\n" : " ");
        return;
      case "hardBreak":
        nodes.push("\n");
        return;
      case "strong":
        nodes.push(
          <SelectableSpan key={key} style={{ fontWeight: BOLD, color: palette.strong }}>
            {renderInlines(run.children, context, `${key}.`, fontSize)}
          </SelectableSpan>,
        );
        return;
      case "emphasis":
        nodes.push(
          <SelectableSpan key={key} style={styles.italic}>
            {renderInlines(run.children, context, `${key}.`, fontSize)}
          </SelectableSpan>,
        );
        return;
      case "strikethrough":
        nodes.push(
          <SelectableSpan key={key} style={styles.strike}>
            {renderInlines(run.children, context, `${key}.`, fontSize)}
          </SelectableSpan>,
        );
        return;
      case "code":
        // No fill: T3 sets only mono, body − 2 and foreground-secondary (NativeMarkdownSelectableText.tsx:137-162).
        nodes.push(
          <SelectableSpan
            key={key}
            style={{
              fontFamily: theme.fonts.mono,
              fontSize: theme.markdown.inlineCodeFontSize,
              color: palette.inlineCodeFg,
            }}
          >
            {run.text}
          </SelectableSpan>,
        );
        return;
      case "file": {
        // TextKit takes a paragraph's style (its line height) from the first character, and an inline view's
        // character carries none: a chip that starts a line gets a zero-width space ahead of it (T3ContextChip.h).
        const previous = nodes[nodes.length - 1];
        if (previous === undefined || (typeof previous === "string" && previous.endsWith("\n"))) nodes.push("\u200B");
        nodes.push(<FileChip key={key} run={run} fontSize={fontSize} />);
        return;
      }
      case "link": {
        const href = run.href;
        const pressable = context.canOpen(href);
        nodes.push(
          <SelectableSpan
            key={key}
            onPress={pressable ? () => context.openLink(href) : undefined}
            style={{
              color: palette.link,
              textDecorationLine: palette.linkUnderline ? "underline" : "none",
            }}
          >
            {renderInlines(run.children, context, `${key}.`, fontSize)}
          </SelectableSpan>,
        );
        return;
      }
      case "image": {
        const href = run.href;
        const pressable = context.canOpen(href);
        nodes.push(
          <SelectableSpan
            key={key}
            onPress={pressable ? () => context.openLink(href) : undefined}
            style={[styles.italic, { color: palette.muted }]}
          >
            {run.alt || run.title || "Image"}
          </SelectableSpan>,
        );
        return;
      }
    }
  });
  return nodes;
}

function fileTarget(run: Extract<MarkdownInline, { kind: "file" }>): FileTarget {
  return {
    path: run.path,
    ...(run.line === undefined ? null : { line: run.line }),
    ...(run.column === undefined ? null : { column: run.column }),
  };
}

/** A tappable file chip, as its `TextBlock` hit-tests it. */
interface ChipTouchTarget {
  readonly view: RefObject<View | null>;
  /** The chip's vertical transform, which layout measurement leaves out. */
  readonly shift: number;
  readonly open: () => void;
  readonly setPressed: (pressed: boolean) => void;
}

/** The chips inside the enclosing `TextBlock`. */
const ChipTouchContext = createContext<Set<ChipTouchTarget> | null>(null);

/**
 * T3's file chip (T3ContextChip.h:110-162): one atomic pill (an inline view in the UITextView, so it never breaks
 * across lines) with a 1pt accent border, a per-type icon, and a medium label that middle-truncates to the line.
 * The UITextView sits above its inline views and takes their touches, so the enclosing `TextBlock` hit-tests the
 * chip and opens it; the host adds T3's selection haptic.
 */
const FileChip = memo(function FileChip({
  run,
  fontSize,
}: {
  readonly run: Extract<MarkdownInline, { kind: "file" }>;
  /** The enclosing text's font size, before Dynamic Type. */
  readonly fontSize: number;
}) {
  const { theme, openFile } = useRenderContext();
  const touches = useContext(ChipTouchContext);
  const { colors } = theme;
  // UITextView scales the enclosing text uncapped; the chip scales with it.
  const { fontScale } = useWindowDimensions();
  const em = theme.markdown.fileChipFontSize * fontScale;
  const height = Math.ceil(em * CHIP_HEIGHT_EM);
  // An inline view sits on the baseline; T3 centers the pill on the run font's ascent + descent instead.
  const shift = (height - SF_ASCENT_PLUS_DESCENT_EM * fontSize * fontScale) / 2;
  const border = 1;
  const view = useRef<View>(null);
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    if (!touches || !openFile) return;
    const target: ChipTouchTarget = { view, shift, open: () => openFile(fileTarget(run)), setPressed };
    touches.add(target);
    return () => {
      touches.delete(target);
    };
  }, [touches, openFile, run, shift]);
  return (
    <View
      ref={view}
      style={{
        flexDirection: "row",
        alignItems: "center",
        height,
        borderRadius: (em * CHIP_HEIGHT_EM) / 2,
        borderCurve: "continuous",
        borderWidth: border,
        borderColor: colors.markdownFileChipBorder,
        backgroundColor: colors.markdownFileChipBg,
        paddingLeft: em * CHIP_INSET_EM - border,
        paddingRight: em * CHIP_INSET_EM - border,
        gap: em * (CHIP_LABEL_START_EM - CHIP_INSET_EM - CHIP_ICON_EM),
        opacity: pressed ? 0.6 : 1,
        transform: [{ translateY: shift }],
      }}
    >
      <Symbol
        name={fileChipSymbol(run.path)}
        size={em * CHIP_ICON_EM}
        weight="medium"
        tintColor={colors.markdownFileChipFg}
        fallbackGlyph={FILE_GLYPH}
      />
      <Text
        numberOfLines={1}
        ellipsizeMode="middle"
        allowFontScaling={false}
        style={{
          flexShrink: 1,
          color: colors.markdownFileChipFg,
          fontFamily: theme.fonts.sans,
          fontWeight: theme.fontWeights.medium,
          fontSize: em,
        }}
      >
        {run.label}
      </Text>
    </View>
  );
});

/** One VoiceOver custom action: a link, file chip or linked image inside a text block. */
interface InlineAction {
  readonly label: string;
  readonly run: () => void;
}

function collectInlineActions(runs: readonly MarkdownInline[], context: RenderContext, out: InlineAction[]): void {
  for (const run of runs) {
    switch (run.kind) {
      case "file": {
        const open = context.openFile;
        if (open) {
          // "src/app.ts:12" and "src/app.ts:60" in one block must announce apart.
          const column = run.column === undefined ? "" : `, column ${run.column}`;
          const at = run.line === undefined ? "" : `, line ${run.line}${column}`;
          out.push({ label: `Open file ${run.path}${at}`, run: () => open(fileTarget(run)) });
        }
        break;
      }
      case "link":
        if (context.canOpen(run.href)) {
          const href = run.href;
          out.push({ label: `Open ${inlinePlainText(run.children) || href}`, run: () => context.openLink(href) });
        }
        break;
      case "image":
        if (context.canOpen(run.href)) {
          const href = run.href;
          out.push({ label: `Open ${run.alt || run.title || "image"}`, run: () => context.openLink(href) });
        }
        break;
      case "strong":
      case "emphasis":
      case "strikethrough":
        collectInlineActions(run.children, context, out);
        break;
      default:
        break;
    }
  }
}

/** Whether a text block holds a link, linked image or file chip (and so needs a `TextBlock`). */
function hasInteractiveInline(runs: readonly MarkdownInline[]): boolean {
  return runs.some(
    (run) =>
      run.kind === "file" || run.kind === "link" || run.kind === "image" || ("children" in run && hasInteractiveInline(run.children)),
  );
}

/**
 * The view around a heading, or a text block with links or file chips.
 *
 * VoiceOver: UITextView runs can't be accessibility elements and the text view's own traits don't reach
 * VoiceOver, so the block is one element: its text, a header trait for headings, and each link or chip as a custom
 * action ("Open file docs/PLAN.md"); double-tap opens a lone one.
 *
 * Touch: chips are inline views under the UITextView, so a touch on one reaches the text view. This view
 * claims a touch that starts on a chip (the text view's origin is this view's) and opens it on release; any other
 * touch is left to the text view and its ancestors.
 */
function TextBlock({
  runs,
  heading,
  style,
  children,
}: {
  readonly runs: readonly MarkdownInline[];
  readonly heading: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly children: ReactNode;
}) {
  const context = useRenderContext();
  const container = useRef<View>(null);
  const [chips] = useState(() => new Set<ChipTouchTarget>());
  const active = useRef<ChipTouchTarget | null>(null);
  const actions = useMemo(() => {
    const out: InlineAction[] = [];
    collectInlineActions(runs, context, out);
    return out;
  }, [runs, context]);

  const chipAt = (event: GestureResponderEvent): ChipTouchTarget | null => {
    const node = container.current;
    if (!node) return null;
    const { locationX, locationY } = event.nativeEvent;
    let hit: ChipTouchTarget | null = null;
    for (const chip of chips) {
      // Fabric measures synchronously from the committed layout.
      chip.view.current?.measureLayout(node, (x, y, width, height) => {
        if (chipContains({ x, y, width, height, shift: chip.shift }, locationX, locationY)) hit = chip;
      });
      if (hit) return hit;
    }
    return null;
  };
  const release = () => {
    active.current?.setPressed(false);
    active.current = null;
  };

  return (
    <View
      ref={container}
      style={style}
      accessible
      accessibilityRole={heading ? "header" : undefined}
      accessibilityLabel={inlinePlainText(runs)}
      accessibilityActions={[
        ...(actions.length === 1 ? [{ name: "activate" }] : []),
        ...actions.map((action, index) => ({ name: `open-${index}`, label: action.label })),
      ]}
      onAccessibilityAction={(event: AccessibilityActionEvent) => {
        const name = event.nativeEvent.actionName;
        (name === "activate" ? actions[0] : actions[Number(name.slice("open-".length))])?.run();
      }}
      onStartShouldSetResponder={(event) => {
        active.current = chipAt(event);
        return active.current !== null;
      }}
      onResponderGrant={() => active.current?.setPressed(true)}
      onResponderRelease={(event) => {
        const chip = active.current;
        release();
        if (chip && chipAt(event) === chip) chip.open();
      }}
      onResponderTerminate={release}
    >
      <ChipTouchContext.Provider value={chips}>{children}</ChipTouchContext.Provider>
    </View>
  );
}

const styles = StyleSheet.create({
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  quote: { borderLeftWidth: 2, paddingLeft: 11, paddingVertical: 2 },
  rule: { height: 1 },
  listRow: { flexDirection: "row", alignItems: "flex-start" },
  marker: { justifyContent: "flex-start" },
  listBody: { flex: 1, minWidth: 0 },
  table: { borderRadius: 8, borderCurve: "continuous", overflow: "hidden" },
  tableRow: { flexDirection: "row" },
  tableCell: { paddingHorizontal: TABLE_CELL_PADDING_X, paddingVertical: 8 },
});
