import { memo, useEffect, useMemo, useState } from "react";
import {
  FlatList,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { useTheme } from "../ThemeProvider";
import {
  highlightCode,
  peekHighlightedCode,
  type HighlightScheme,
  type HighlightToken,
  type HighlightedCode,
} from "../markdown/highlight";
import { type ColorScheme, type Theme } from "../theme";
import { AppText, FONT_SCALE_CAPS } from "./AppText";
import { CodeLineRow, codeContentWidth, monoMetrics } from "./CodeLineRow";
import { planDiffSyntax, type DiffSyntaxPlan } from "./diffSyntax";
import { buildDiffRows, parseUnifiedDiff, type DiffRow, type DiffViewFile } from "./ToolDetail/model";

/** T3 native review metrics (nativeReviewDiffAdapter.ts:75-85). */
const CHANGE_BAR_WIDTH = 4;
const FILE_HEADER_HEIGHT = 56;
const FILE_HEADER_PADDING = 10;
const FILE_HEADER_COUNT_GAP = 4;

type DiffPalette = {
  readonly addRow: string;
  readonly delRow: string;
  /** Line numbers and header counts. */
  readonly addText: string;
  readonly delText: string;
  readonly addBar: string;
  readonly delBar: string;
  /** Word-level highlight: the bar color at 28% (T3ReviewDiffView.swift:2334, 2431). */
  readonly addWord: string;
  readonly delWord: string;
};

/** `#rrggbb` at `alpha`. */
function tint(color: string, alpha: number): string {
  const value = Number.parseInt(color.slice(1), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function reviewPalette(colors: Omit<DiffPalette, "addWord" | "delWord">): DiffPalette {
  return { ...colors, addWord: tint(colors.addBar, 0.28), delWord: tint(colors.delBar, 0.28) };
}

/** T3 native review palette (nativeReviewDiffAdapter.ts:188-221); the delete bar is Pierre terminal red. */
const PALETTES: Readonly<Record<ColorScheme, DiffPalette>> = {
  light: reviewPalette({
    addRow: "#e5f8f5",
    delRow: "#ffe6e7",
    addText: "#199F43",
    delText: "#D52C36",
    addBar: "#00cab1",
    delBar: "#ff2e3f",
  }),
  dark: reviewPalette({
    addRow: "#0d2f28",
    delRow: "#391415",
    addText: "#5ECC71",
    delText: "#FF6762",
    addBar: "#00cab1",
    delBar: "#ff2e3f",
  }),
};

type SyntaxBlocks = readonly (HighlightedCode | null | undefined)[];

/**
 * Tokens per plan block. Cached blocks paint in the first render; the rest render plain until their
 * deferred job settles (same font and metrics, so only colors change). `priorityPath` tokenizes first.
 */
function useSyntaxBlocks(plan: DiffSyntaxPlan, scheme: HighlightScheme, priorityPath?: string): SyntaxBlocks {
  const cached = useMemo(
    () => plan.blocks.map((block) => peekHighlightedCode(block.code, block.language, scheme)),
    [plan, scheme],
  );
  const [settled, setSettled] = useState<{ readonly source: SyntaxBlocks; readonly blocks: SyntaxBlocks }>({
    source: cached,
    blocks: cached,
  });
  useEffect(() => {
    const pending = cached.flatMap((hit, index) => (hit === undefined ? [index] : []));
    if (pending.length === 0) return;
    const first = (index: number) => (plan.blocks[index]!.path === priorityPath ? 0 : 1);
    pending.sort((a, b) => first(a) - first(b));
    let live = true;
    for (const index of pending) {
      const block = plan.blocks[index]!;
      void highlightCode(block.code, block.language, scheme).then((lines) => {
        if (!live) return;
        setSettled((previous) => {
          const blocks = [...(previous.source === cached ? previous.blocks : cached)];
          blocks[index] = lines;
          return { source: cached, blocks };
        });
      });
    }
    return () => {
      live = false;
    };
  }, [cached, plan, scheme, priorityPath]);
  return settled.source === cached ? settled.blocks : cached;
}

function lineTokens(plan: DiffSyntaxPlan, blocks: SyntaxBlocks, row: DiffRow): readonly HighlightToken[] | undefined {
  const ref = plan.lines.get(row.key);
  return ref ? blocks[ref.block]?.[ref.line] : undefined;
}

function rowHeight(row: DiffRow, pitch: number): number {
  return row.kind === "file" ? FILE_HEADER_HEIGHT : pitch;
}

/** Deleted rows' change bar is 1pt stripes every 2pt (T3ReviewDiffView.swift:2483-2490). */
const DeleteStripes = memo(function DeleteStripes({ color, height }: { readonly color: string; readonly height: number }) {
  return Array.from({ length: Math.ceil(height / 2) }, (_, index) => (
    <View key={index} style={[styles.stripe, { top: index * 2, backgroundColor: color }]} />
  ));
});

const DiffRowView = memo(function DiffRowView({
  row,
  width,
  headerWidth,
  palette,
  tokens,
  pitch,
}: {
  readonly row: DiffRow;
  /** Content width: rows span the widest line so tints reach the scroll extent. */
  readonly width: number;
  /** File headers stay viewport-wide so the path truncates and the counts stay on screen. */
  readonly headerWidth: number;
  readonly palette: DiffPalette;
  readonly tokens: readonly HighlightToken[] | undefined;
  /** Line/hunk row height at the current text size (`monoMetrics`). */
  readonly pitch: number;
}) {
  const theme = useTheme();
  const { colors, codeSurface: code, fonts } = theme;
  if (row.kind === "file") {
    const path = row.sourcePath ? `${row.sourcePath} → ${row.path}` : row.path;
    const count = { fontSize: 10, lineHeight: 14 };
    return (
      <View
        accessible
        accessibilityRole="header"
        accessibilityLabel={`${path}, ${row.additions} added, ${row.deletions} removed lines`}
        style={[
          styles.row,
          {
            width: headerWidth,
            height: FILE_HEADER_HEIGHT,
            gap: FILE_HEADER_COUNT_GAP,
            paddingHorizontal: FILE_HEADER_PADDING,
            backgroundColor: colors.codeBg,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.border,
          },
        ]}
      >
        <AppText variant="micro" weight="bold" numberOfLines={1} ellipsizeMode="middle" style={styles.path}>
          {path}
        </AppText>
        <AppText variant="micro" weight="bold" style={[count, { color: palette.addText }]}>
          +{row.additions}
        </AppText>
        <AppText variant="micro" weight="bold" style={[count, { color: palette.delText }]}>
          −{row.deletions}
        </AppText>
      </View>
    );
  }
  const mono = { fontFamily: fonts.mono, fontSize: code.fontSize, lineHeight: code.lineHeight };
  const codeStart = CHANGE_BAR_WIDTH + code.gutterWidth + code.padding;
  if (row.kind === "hunk" || row.kind === "note") {
    return (
      <View style={[styles.row, { minWidth: width, height: pitch, backgroundColor: colors.subtle }]}>
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={FONT_SCALE_CAPS.mono}
          style={[
            mono,
            row.kind === "hunk"
              ? { fontSize: 11, fontWeight: theme.fontWeights.medium, color: colors.text }
              : { color: colors.textMuted },
            { paddingLeft: codeStart },
          ]}
        >
          {row.kind === "hunk" ? row.header : row.text}
        </Text>
      </View>
    );
  }
  const add = row.change === "add";
  const del = row.change === "del";
  const lineNumber = row.newLine ?? row.oldLine;
  return (
    <CodeLineRow
      text={row.text}
      tokens={tokens}
      ranges={row.ranges}
      changedBackground={add ? palette.addWord : palette.delWord}
      lineNumber={lineNumber}
      lineNumberColor={add ? palette.addText : del ? palette.delText : colors.textMuted}
      gutterWidth={code.gutterWidth}
      pitch={pitch}
      width={width}
      backgroundColor={add ? palette.addRow : del ? palette.delRow : undefined}
      leading={
        <View style={{ width: CHANGE_BAR_WIDTH, height: pitch, backgroundColor: add ? palette.addBar : undefined }}>
          {del ? <DeleteStripes color={palette.delBar} height={pitch} /> : null}
        </View>
      }
      accessibilityLabel={`${add ? "Added" : del ? "Removed" : "Unchanged"} line ${lineNumber ?? ""}: ${row.text}`}
    />
  );
});

function contentWidth(rows: readonly DiffRow[], theme: Theme, minWidth: number, charWidth: number): number {
  let maxChars = 0;
  for (const row of rows) {
    const length = row.kind === "line" ? row.text.length : row.kind === "hunk" ? row.header.length : 0;
    if (length > maxChars) maxChars = length;
  }
  return codeContentWidth(maxChars, theme, minWidth, charWidth, CHANGE_BAR_WIDTH);
}

export interface DiffViewProps {
  /** One entry per file; `ChangedFile` rows from the feed fit directly. */
  readonly files: readonly DiffViewFile[];
  /** Opens scrolled to this file's header. */
  readonly initialPath?: string;
  readonly style?: StyleProp<ViewStyle>;
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
}

/**
 * Turn diff screen body (T3 `ReviewSheet` native review surface, drawn in JS): 56pt file headers with the
 * full path and -/+ counts, hunk headers, a 4pt change bar and T3 row tints on changed lines, line numbers
 * colored by change, Shiki syntax colors per side of each file, word-level highlights on paired lines.
 * Mono 12/22 with a 46pt gutter. Virtualized; long lines scroll sideways.
 */
export function DiffView({ files, initialPath, style, contentContainerStyle }: DiffViewProps) {
  const theme = useTheme();
  const palette = PALETTES[theme.scheme];
  const { width: screenWidth, fontScale } = useWindowDimensions();
  const metrics = monoMetrics(theme, fontScale);
  const rows = useMemo(() => buildDiffRows(files), [files]);
  const plan = useMemo(() => planDiffSyntax(rows), [rows]);
  const syntax = useSyntaxBlocks(plan, theme.scheme, initialPath);
  const width = useMemo(
    () => contentWidth(rows, theme, screenWidth, metrics.charWidth),
    [rows, theme, screenWidth, metrics.charWidth],
  );
  const offsets = useMemo(() => {
    const result: number[] = [];
    let offset = 0;
    for (const row of rows) {
      result.push(offset);
      offset += rowHeight(row, metrics.pitch);
    }
    return result;
  }, [rows, metrics.pitch]);
  const initialIndex = initialPath ? rows.findIndex((row) => row.kind === "file" && row.path === initialPath) : -1;

  return (
    <ScrollView horizontal directionalLockEnabled showsHorizontalScrollIndicator={false} style={style}>
      <FlatList
        data={rows}
        extraData={syntax}
        style={{ width }}
        contentContainerStyle={contentContainerStyle}
        keyExtractor={(row) => row.key}
        renderItem={({ item }) => (
          <DiffRowView
            row={item}
            width={width}
            headerWidth={screenWidth}
            palette={palette}
            tokens={lineTokens(plan, syntax, item)}
            pitch={metrics.pitch}
          />
        )}
        getItemLayout={(_, index) => ({
          length: rows[index] ? rowHeight(rows[index], metrics.pitch) : 0,
          offset: offsets[index] ?? 0,
          index,
        })}
        initialScrollIndex={initialIndex > 0 ? initialIndex : undefined}
        initialNumToRender={40}
        windowSize={11}
        directionalLockEnabled
      />
    </ScrollView>
  );
}

export interface DiffLinesProps {
  /** Unified hunks of one file. */
  readonly diff: string;
  /** The file's repo-relative path; picks the syntax grammar. */
  readonly path?: string;
  /** Collapsed budget (OMP `DIFF_COLLAPSED_LINES` = 40); omitted shows everything. */
  readonly maxLines?: number;
  readonly style?: StyleProp<ViewStyle>;
}

/** Inline, non-virtualized diff for a tool detail pane. */
export function DiffLines({ diff, path, maxLines, style }: DiffLinesProps) {
  const theme = useTheme();
  const palette = PALETTES[theme.scheme];
  const metrics = monoMetrics(theme, useWindowDimensions().fontScale);
  const rows = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const plan = useMemo(() => planDiffSyntax(rows, path), [rows, path]);
  const syntax = useSyntaxBlocks(plan, theme.scheme);
  const shown = maxLines !== undefined ? rows.slice(0, maxLines) : rows;
  const width = useMemo(
    () => contentWidth(shown, theme, 0, metrics.charWidth),
    [shown, theme, metrics.charWidth],
  );
  const hidden = rows.length - shown.length;
  return (
    <View style={style}>
      <ScrollView
        horizontal
        directionalLockEnabled
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.grow}
      >
        <View style={[styles.grow, { minWidth: width }]}>
          {shown.map((row) => (
            <DiffRowView
              key={row.key}
              row={row}
              width={width}
              headerWidth={width}
              palette={palette}
              tokens={lineTokens(plan, syntax, row)}
              pitch={metrics.pitch}
            />
          ))}
        </View>
      </ScrollView>
      {hidden > 0 ? (
        <AppText variant="caption" tone="muted" style={{ paddingTop: theme.space[1] }}>
          {hidden} more {hidden === 1 ? "line" : "lines"}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  path: { flex: 1, minWidth: 0, marginRight: 8 },
  stripe: { position: "absolute", left: 0, right: 0, height: 1 },
  grow: { flexGrow: 1 },
});
