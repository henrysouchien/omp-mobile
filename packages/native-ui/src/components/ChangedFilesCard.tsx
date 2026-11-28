import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated from "react-native-reanimated";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { Symbol } from "./Symbol";
import { buildFileTree, type FileStat, type FileTreeNode } from "./ToolDetail/model";
import { DisclosureChevron, WORK_LOG_LAYOUT_TRANSITION } from "./WorkLogRow";

export interface ChangedFilesCardProps {
  readonly files: readonly FileStat[];
  /** Turn totals; summed from `files` when omitted. */
  readonly additions?: number;
  readonly deletions?: number;
  /** Opens the turn diff, scrolled to `path` when a file row was tapped. */
  readonly onOpenDiff: (path?: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** Per-level indent of the folder tree. */
const TREE_INDENT = 14;

export function DiffCounts({
  additions,
  deletions,
  maxFontSizeMultiplier,
}: {
  readonly additions: number;
  readonly deletions: number;
  /** Dynamic Type cap override, e.g. in the navigation bar; defaults to the mono cap. */
  readonly maxFontSizeMultiplier?: number;
}) {
  const { colors, space } = useTheme();
  return (
    <View style={[styles.row, { gap: space[1] }]}>
      <AppText
        variant="caption"
        mono
        maxFontSizeMultiplier={maxFontSizeMultiplier}
        style={{ color: colors.diffAdditionFg }}
      >
        +{additions}
      </AppText>
      <AppText
        variant="caption"
        mono
        maxFontSizeMultiplier={maxFontSizeMultiplier}
        style={{ color: colors.diffDeletionFg }}
      >
        −{deletions}
      </AppText>
    </View>
  );
}

function TreeRows({
  nodes,
  depth,
  openDirs,
  onToggleDir,
  onOpenFile,
}: {
  readonly nodes: readonly FileTreeNode[];
  readonly depth: number;
  readonly openDirs: ReadonlySet<string>;
  readonly onToggleDir: (path: string) => void;
  readonly onOpenFile: (path: string) => void;
}) {
  const { colors, space, radii } = useTheme();
  return nodes.map((node) => {
    const open = node.type === "dir" && openDirs.has(node.path);
    return (
      <View key={`${node.type}:${node.path}`}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            node.type === "dir"
              ? `${node.name} folder, ${node.additions} added, ${node.deletions} removed`
              : `${node.path}, ${node.additions} added, ${node.deletions} removed`
          }
          accessibilityState={node.type === "dir" ? { expanded: open } : undefined}
          accessibilityHint={node.type === "dir" ? undefined : "Opens the diff for this file."}
          onPress={() => (node.type === "dir" ? onToggleDir(node.path) : onOpenFile(node.path))}
          style={({ pressed }) => [
            styles.row,
            {
              minHeight: 28,
              gap: space[1.5],
              paddingLeft: space[1] + depth * TREE_INDENT,
              paddingRight: space[1],
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.rowHover : "transparent",
            },
          ]}
        >
          {node.type === "dir" ? (
            <DisclosureChevron expanded={open} collapsedDirection="right" size={9} color={colors.chevron} />
          ) : (
            <View style={{ width: 9 }} />
          )}
          <Symbol
            name={node.type === "dir" ? "folder" : "doc.text"}
            size={13}
            tintColor={colors.iconMuted}
            fallbackGlyph={node.type === "dir" ? "▤" : "≡"}
          />
          <AppText
            variant="label"
            numberOfLines={1}
            ellipsizeMode="middle"
            style={[styles.fill, { color: node.type === "dir" ? colors.textMuted : colors.textSecondary }]}
          >
            {node.name}
          </AppText>
          <DiffCounts additions={node.additions} deletions={node.deletions} />
        </Pressable>
        {open && node.type === "dir" ? (
          <TreeRows
            nodes={node.children}
            depth={depth + 1}
            openDirs={openDirs}
            onToggleDir={onToggleDir}
            onOpenFile={onOpenFile}
          />
        ) : null}
      </View>
    );
  });
}

/**
 * T3 web `ChangedFilesCard` / `ChangedFilesTree` (apps/web/src/components/chat/ChangedFilesTree.tsx:31-140):
 * the turn's edits as "N changed files" + stats + Open diff, over a folder tree collapsed by default.
 */
export const ChangedFilesCard = memo(function ChangedFilesCard({
  files,
  additions,
  deletions,
  onOpenDiff,
  style,
}: ChangedFilesCardProps) {
  const { colors, space, radii } = useTheme();
  const tree = useMemo(() => buildFileTree(files), [files]);
  const [openDirs, setOpenDirs] = useState<ReadonlySet<string>>(() => new Set());
  const totalAdditions = additions ?? files.reduce((sum, file) => sum + file.additions, 0);
  const totalDeletions = deletions ?? files.reduce((sum, file) => sum + file.deletions, 0);
  const allOpen = tree.every((node) => node.type === "file" || openDirs.has(node.path));
  const hasDirs = tree.some((node) => node.type === "dir");

  const toggleDir = (path: string) =>
    setOpenDirs((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const toggleAll = () => {
    if (allOpen) {
      setOpenDirs(new Set());
      return;
    }
    const every = new Set<string>();
    const visit = (nodes: readonly FileTreeNode[]) => {
      for (const node of nodes) {
        if (node.type !== "dir") continue;
        every.add(node.path);
        visit(node.children);
      }
    };
    visit(tree);
    setOpenDirs(every);
  };

  return (
    <Animated.View
      layout={WORK_LOG_LAYOUT_TRANSITION}
      style={[
        {
          borderRadius: radii.xl,
          borderCurve: "continuous",
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.separator,
          backgroundColor: colors.surface,
          paddingHorizontal: space[2],
          paddingVertical: space[1.5],
          gap: space[0.5],
        },
        style,
      ]}
    >
      <View style={[styles.row, { minHeight: 32, gap: space[2], paddingHorizontal: space[1] }]}>
        <Pressable
          accessibilityRole={hasDirs ? "button" : "text"}
          accessibilityLabel={`${files.length} changed ${files.length === 1 ? "file" : "files"}, ${totalAdditions} added, ${totalDeletions} removed`}
          accessibilityHint={hasDirs ? `Double tap to ${allOpen ? "collapse" : "expand"} all folders.` : undefined}
          disabled={!hasDirs}
          onPress={toggleAll}
          style={[styles.row, styles.fill, styles.wrap, { columnGap: space[2] }]}
        >
          <AppText variant="label" weight="medium" numberOfLines={1} style={styles.shrink}>
            {files.length} changed {files.length === 1 ? "file" : "files"}
          </AppText>
          <DiffCounts additions={totalAdditions} deletions={totalDeletions} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open diff"
          hitSlop={8}
          onPress={() => onOpenDiff()}
          style={({ pressed }) => [
            {
              flexShrink: 0,
              paddingHorizontal: space[2.5],
              paddingVertical: space[1],
              borderRadius: radii.control,
              backgroundColor: pressed ? colors.rowHover : "transparent",
            },
          ]}
        >
          <AppText variant="label" weight="medium" tone="secondary">
            Open diff
          </AppText>
        </Pressable>
      </View>
      <TreeRows nodes={tree} depth={0} openDirs={openDirs} onToggleDir={toggleDir} onOpenFile={onOpenDiff} />
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  fill: { flex: 1, minWidth: 0 },
  // At large text sizes the counts drop under the title instead of running into "Open diff".
  wrap: { flexWrap: "wrap" },
  shrink: { flexShrink: 1 },
});
