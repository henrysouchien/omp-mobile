import { useLayoutEffect, useMemo, useState } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { deriveFeed, type FeedRow } from "@omp-mobile/client-core";
import { AppText, DiffCounts, DiffView, EmptyState, FONT_SCALE_CAPS, useTheme } from "@omp-mobile/native-ui";

import { useClientState } from "../client/useClientState";
import type { ScreenProps } from "../navigation/types";
import { conversationSubject } from "../navigation/subjects";

const NO_IDS: ReadonlySet<string> = new Set();

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

/**
 * One turn's changed files as unified diffs (T3 `ReviewSheet`: solid header with the diff summary, a header
 * menu to pick the file, the diff body below). The files come from the feed's `changed-files` row for the
 * turn, so the screen follows the live transcript and says so when that turn is no longer loaded.
 */
export function DiffScreen({ navigation, route }: ScreenProps<"Diff">) {
  const { hostGeneration, target, turnId } = route.params;
  const theme = useTheme();
  const { colors, space } = theme;
  const insets = useSafeAreaInsets();
  // Leaves room for the back button and the files menu on both sides of the centered title.
  const titleMaxWidth = Math.max(160, useWindowDimensions().width - 2 * 80);
  const subject = useClientState((state) => conversationSubject(state, hostGeneration, target));
  const transcript = subject?.transcript;
  const running = subject?.runState === "running";
  const [path, setPath] = useState(route.params.path);

  const changes = useMemo(() => {
    const rows = deriveFeed(transcript ?? [], { expandedGroupIds: NO_IDS, expandedReasoningIds: NO_IDS, running });
    return rows.find(
      (row): row is Extract<FeedRow, { type: "changed-files" }> =>
        row.type === "changed-files" && row.turnId === turnId,
    );
  }, [transcript, running, turnId]);
  const files = changes?.files;

  useLayoutEffect(() => {
    const count = files?.length ?? 0;
    const title = count === 0 ? "Changes" : count === 1 ? baseName(files![0]!.path) : `${count} changed files`;
    navigation.setOptions({
      headerTitle: () => (
        <View
          accessible
          accessibilityRole="header"
          accessibilityLabel={
            changes ? `${title}, ${changes.additions} added, ${changes.deletions} removed lines` : title
          }
          style={[styles.headerTitle, { maxWidth: titleMaxWidth }]}
        >
          {/* Title and counts must fit the 44pt navigation bar at every text size. */}
          <AppText
            variant="headline"
            weight="bold"
            numberOfLines={1}
            ellipsizeMode="middle"
            maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}
            style={styles.tight}
          >
            {title}
          </AppText>
          {changes ? (
            <DiffCounts
              additions={changes.additions}
              deletions={changes.deletions}
              maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}
            />
          ) : null}
        </View>
      ),
      // Native UIMenu anchored to the button: jump to one file of the turn.
      unstable_headerRightItems: () =>
        files && files.length > 1
          ? [
              {
                type: "menu",
                label: "Files",
                accessibilityLabel: "Jump to file",
                icon: { type: "sfSymbol", name: "list.bullet" },
                tintColor: colors.icon,
                menu: {
                  title: "Jump to file",
                  items: files.map((file) => ({
                    type: "action" as const,
                    label: baseName(file.path),
                    description: `${file.path} · +${file.additions} −${file.deletions}`,
                    state: file.path === path ? ("on" as const) : ("off" as const),
                    onPress: () => setPath(file.path),
                  })),
                },
              },
            ]
          : [],
    });
  }, [navigation, files, changes, path, colors.icon, titleMaxWidth]);

  if (!files || files.length === 0) {
    return (
      <View style={[styles.flex, styles.center, { backgroundColor: colors.canvas, padding: space[5] }]}>
        <EmptyState
          title="Changes not loaded"
          detail="This turn is no longer in the part of the conversation loaded on this phone."
        />
      </View>
    );
  }
  return (
    <View style={[styles.flex, { backgroundColor: colors.canvas }]}>
      {/* Remounted on a pick so the list opens scrolled to that file's header. */}
      <DiffView
        key={path ?? ""}
        files={files}
        initialPath={path}
        style={styles.flex}
        contentContainerStyle={{ paddingBottom: insets.bottom + space[4] }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { justifyContent: "center" },
  headerTitle: { alignItems: "center" },
  tight: { letterSpacing: -0.4 },
});
