import { memo } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import { useTheme } from "../ThemeProvider";
import { AppText } from "./AppText";
import { WorkIcon } from "./WorkLogRow";

/** One `@file` the harness attached to the prompt (OMP `FileMentionMessage.files[]`). */
export interface FileMention {
  readonly path: string;
  readonly lineCount?: number;
  /** `binary` / `tooLarge`: OMP did not inline the file. */
  readonly skippedReason?: string;
  readonly byteSize?: number;
  readonly image?: boolean;
}

export interface FileMentionListProps {
  readonly files: readonly FileMention[];
  /** Opens a mentioned text file; skipped, binary and image rows stay inert. */
  readonly onOpenFile?: (path: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** OMP `buildFileMentionBlock` suffix (transcript-render-helpers.ts:161-172). */
export function fileMentionSuffix(file: FileMention): string {
  if (file.skippedReason === "tooLarge" || file.skippedReason === "binary") {
    const size = typeof file.byteSize === "number" ? formatBytes(file.byteSize) : "unknown size";
    return file.skippedReason === "binary" ? `(skipped: binary, ${size})` : `(skipped: ${size})`;
  }
  if (file.skippedReason) return `(skipped: ${file.skippedReason})`;
  if (file.image) return "(image)";
  return file.lineCount === undefined ? "(unknown lines)" : `(${file.lineCount} ${file.lineCount === 1 ? "line" : "lines"})`;
}

/** OMP's `Read <path> (N lines)` status rows for the files a prompt mentioned, as T3 read work rows. */
export const FileMentionList = memo(function FileMentionList({ files, onOpenFile, style }: FileMentionListProps) {
  const { colors, space, layout, radii } = useTheme();
  return (
    <View style={[{ marginBottom: space[2] }, style]}>
      {files.map((file) => {
        const suffix = fileMentionSuffix(file);
        const openable = onOpenFile !== undefined && !file.skippedReason && !file.image;
        const rowStyle = [styles.row, { minHeight: layout.workRowMin, gap: space[1.5], paddingHorizontal: space[0.5] }];
        const content = (
          <>
            <View style={[styles.iconSlot, { width: layout.iconSlot, height: layout.iconSlot }]}>
              <WorkIcon kind="read" color={colors.iconMuted} />
            </View>
            <AppText variant="footnote" numberOfLines={1} style={styles.fill}>
              <AppText variant="footnote" tone="muted">
                Read{" "}
              </AppText>
              <AppText variant="footnote">{file.path}</AppText>
              <AppText variant="footnote" tone="muted">{` ${suffix}`}</AppText>
            </AppText>
          </>
        );
        return openable ? (
          <Pressable
            key={file.path}
            accessibilityRole="button"
            accessibilityLabel={`Read ${file.path} ${suffix}`}
            accessibilityHint="Opens the file."
            onPress={() => onOpenFile(file.path)}
            style={({ pressed }) => [
              rowStyle,
              { borderRadius: radii.sm, backgroundColor: pressed ? colors.rowHover : "transparent" },
            ]}
          >
            {content}
          </Pressable>
        ) : (
          <View key={file.path} accessible accessibilityRole="text" accessibilityLabel={`Read ${file.path} ${suffix}`} style={rowStyle}>
            {content}
          </View>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  iconSlot: { alignItems: "center", justifyContent: "center", flexShrink: 0 },
  fill: { flex: 1, minWidth: 0 },
});
