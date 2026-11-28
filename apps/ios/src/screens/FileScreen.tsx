import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import * as Haptics from "expo-haptics";
import { useHeaderHeight } from "@react-navigation/elements";
import { useFocusEffect } from "@react-navigation/native";
import type {
  NativeStackHeaderItemMenuAction,
  NativeStackHeaderItemMenuSubmenu,
} from "@react-navigation/native-stack";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ClientError, companionSupport, resolveReaderLink } from "@omp-mobile/client-core";
import { FILE_READ_TEXT_MAX, type FileReadResponse } from "@omp-mobile/contracts";
import {
  AppText,
  EmptyState,
  FONT_SCALE_CAPS,
  ReaderView,
  codeLineCount,
  isMarkdownPath,
  useTheme,
  type FileTarget,
} from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import {
  describeFileError,
  FILE_ROOT_UNKNOWN,
  fileLocation,
  fileSizeLabel,
  LOCAL_FILE_WITHOUT_SESSION,
  UPDATE_COMPANION_FILES,
  type FileErrorText,
} from "../client/presentation";
import { useClientState } from "../client/useClientState";
import { useWordWrap } from "../client/useWordWrap";
import { copyText } from "../conversation/copyText";
import type { ScreenProps } from "../navigation/types";

const LOCAL_PREFIX = "local://";
/** Links the platform opens (Safari, Mail, Phone); anything else that is not a file stays inert. */
const EXTERNAL_HREF = /^(https?:|mailto:|tel:)/i;
/** A path with no anchor of its own (`docs/a.md`, not `./`, `../`, `~/`, `/` or a scheme). */
const ANCHORED_PATH = /^(\.{1,2}\/|~\/|\/|[A-Za-z][A-Za-z0-9+.-]*:)/;

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || path;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly file: FileReadResponse }
  | { readonly kind: "failed"; readonly error: FileErrorText };

/** `open`: first read or a retry. `pull`: pull to refresh. `revalidate`: back on screen or app foregrounded. */
type LoadReason = "open" | "pull" | "revalidate";

/**
 * One file on the Mac (T3 mobile `ThreadFile`): solid header with the file name and its folder, a native ⋯ menu
 * (Source/Preview for Markdown, word wrap, go to line, copy path or contents, reload), and the native-ui
 * `ReaderView` body. Source is the default for every file and the Preview choice resets on each visit, as in T3;
 * Word Wrap is one remembered choice for every file (T3's appearance setting).
 * The content is screen-local (never in client state); it re-reads on pull, and on focus or foreground it swaps
 * the body only when the companion reports a new `revision`.
 */
export function FileScreen({ navigation, route }: ScreenProps<"File">) {
  const { root, path, line, session, fallbackPath } = route.params;
  const client = useClient();
  const theme = useTheme();
  const { colors, space } = theme;
  const insets = useSafeAreaInsets();
  const windowSize = useWindowDimensions();
  const titleMaxWidth = Math.max(160, windowSize.width - 2 * 80);
  // The body fills the screen below the solid header: the reader places a line near the end before layout.
  const viewportHeight = windowSize.height - useHeaderHeight();
  const connection = useClientState((s) => s.connection);
  const projects = useClientState((s) => s.projects.items);
  const unsupported = companionSupport(connection, "files.read").support === "unsupported";
  const connected = connection.kind === "connected";

  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const [mode, setMode] = useState<"raw" | "rendered">("raw");
  const { wrap, toggleWrap } = useWordWrap();
  // A line picked after opening ("Go to Line…", a `#L12` link): remounts the body scrolled there.
  const [jump, setJump] = useState<{ readonly line: number; readonly nonce: number } | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const requestId = useRef(0);
  // A foreground revalidation may replace the displayed read, but must not take ownership of a pull's spinner.
  const pullRequestId = useRef<number | null>(null);

  const read = useCallback(
    (reason: LoadReason) => {
      if (path.startsWith(LOCAL_PREFIX) && !session) {
        setLoad({ kind: "failed", error: LOCAL_FILE_WITHOUT_SESSION });
        return;
      }
      if (root === null) {
        setLoad({ kind: "failed", error: FILE_ROOT_UNKNOWN });
        return;
      }
      const id = ++requestId.current;
      if (reason === "pull") {
        pullRequestId.current = id;
        setRefreshing(true);
      }
      const fetchFile = async (): Promise<FileReadResponse> => {
        try {
          return await client.files.read(root, path, session);
        } catch (cause) {
          if (fallbackPath && cause instanceof ClientError && cause.code === "not-found") {
            return client.files.read(root, fallbackPath, session);
          }
          throw cause;
        }
      };
      fetchFile().then(
        (file) => {
          if (id !== requestId.current) return;
          const current = loadRef.current;
          // Same bytes: keep the rendered body (and its scroll position and highlighting) as it is.
          if (
            current.kind === "loaded" &&
            current.file.revision === file.revision &&
            current.file.absolutePath === file.absolutePath
          ) {
            return;
          }
          setLoad({ kind: "loaded", file });
        },
        (cause: unknown) => {
          if (id !== requestId.current) return;
          // A background check that cannot reach the Mac keeps what was read; a file that is gone or now refused
          // says so.
          const gone = cause instanceof ClientError && (cause.code === "not-found" || cause.code === "forbidden");
          if (reason === "revalidate" && loadRef.current.kind === "loaded" && !gone) return;
          setLoad({ kind: "failed", error: describeFileError(cause, path) });
        },
      ).finally(() => {
        if (pullRequestId.current !== id) return;
        pullRequestId.current = null;
        setRefreshing(false);
      });
    },
    [client, root, path, session, fallbackPath],
  );

  // First read, and again when the link comes back after a failure (an older companion never gets asked).
  useEffect(() => {
    if (unsupported || loadRef.current.kind === "loaded") return;
    read("open");
  }, [read, unsupported, connected]);

  // Back on this screen, or the app back in front: the agent may have rewritten the file meanwhile.
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedBefore.current && !unsupported) read("revalidate");
      focusedBefore.current = true;
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active" && !unsupported) read("revalidate");
      });
      return () => subscription.remove();
    }, [read, unsupported]),
  );

  const file = load.kind === "loaded" ? load.file : null;
  const text = file?.content.kind === "text" ? file.content.text : null;
  const truncated = file?.content.kind === "text" && file.content.truncated;
  const markdown = isMarkdownPath(file?.absolutePath ?? path);
  const lineCount = useMemo(() => (text === null ? 0 : codeLineCount(text)), [text]);
  // Links inside the document resolve against the file's real location, so `../x.md` works wherever it lives.
  const basePath = file?.absolutePath ?? path;

  const openTarget = useCallback(
    (authored: string, chip?: FileTarget) => {
      const target = resolveReaderLink(basePath, authored);
      if (target === null) {
        if (EXTERNAL_HREF.test(authored)) void Linking.openURL(authored);
        return;
      }
      // ReaderView scrolls to headings itself; a fragment it could not place stays where it is.
      if ("anchor" in target) return;
      const targetLine = chip?.line ?? target.line;
      void Haptics.selectionAsync();
      if (target.path === basePath) {
        if (targetLine !== undefined) setJump((prev) => ({ line: targetLine, nonce: (prev?.nonce ?? 0) + 1 }));
        return;
      }
      navigation.push("File", {
        root,
        path: target.path,
        line: targetLine,
        session,
        // A bare `src/a.ts` chip in a document is as often written from the workspace root as from the document's
        // folder: try the folder first, then the root.
        fallbackPath: chip && !ANCHORED_PATH.test(authored) && target.path !== authored ? authored : undefined,
      });
    },
    [basePath, navigation, root, session],
  );
  const onFilePress = useCallback((target: FileTarget) => openTarget(target.path, target), [openTarget]);
  const onLinkPress = useCallback((href: string) => openTarget(href), [openTarget]);

  const goToLine = useCallback(() => {
    Alert.prompt(
      "Go to Line",
      `Line 1–${lineCount}`,
      (value) => {
        const target = Number.parseInt(value, 10);
        if (!Number.isFinite(target)) return;
        const clamped = Math.min(Math.max(target, 1), lineCount);
        setJump((prev) => ({ line: clamped, nonce: (prev?.nonce ?? 0) + 1 }));
      },
      "plain-text",
      "",
      "number-pad",
    );
  }, [lineCount]);

  const title = baseName(path);
  const folder = root === null ? null : fileLocation(path, root, file, projects);
  useLayoutEffect(() => {
    const items: (NativeStackHeaderItemMenuAction | NativeStackHeaderItemMenuSubmenu)[] = [];
    if (markdown && text !== null) {
      // T3's inline mode picker: Source by default, Preview for this visit only.
      items.push({
        type: "submenu",
        label: "View",
        inline: true,
        items: [
          {
            type: "action",
            label: "Source",
            icon: { type: "sfSymbol", name: "doc.text" },
            state: mode === "raw" ? "on" : "off",
            onPress: () => setMode("raw"),
          },
          {
            type: "action",
            label: "Preview",
            icon: { type: "sfSymbol", name: "eye" },
            state: mode === "rendered" ? "on" : "off",
            onPress: () => setMode("rendered"),
          },
        ],
      });
    }
    if (text !== null && mode === "raw") {
      items.push({
        type: "action",
        label: wrap ? "Disable Word Wrap" : "Enable Word Wrap",
        icon: { type: "sfSymbol", name: "text.word.spacing" },
        onPress: toggleWrap,
      });
      if (lineCount > 1) {
        items.push({
          type: "action",
          label: "Go to Line…",
          icon: { type: "sfSymbol", name: "number" },
          onPress: goToLine,
        });
      }
    }
    items.push({
      type: "action",
      label: "Copy Path",
      // The row names the file; the full path goes to the clipboard (T3 has no subtitle).
      description: title,
      icon: { type: "sfSymbol", name: "doc.on.doc" },
      onPress: () => void copyText(file?.absolutePath ?? path),
    });
    if (text !== null) {
      items.push({
        type: "action",
        // T3: a cut file copies what the phone has, and says so.
        label: truncated ? "Copy Preview" : "Copy Contents",
        icon: { type: "sfSymbol", name: "doc.on.clipboard" },
        onPress: () => void copyText(text),
      });
    }
    items.push({
      type: "action",
      label: "Reload",
      icon: { type: "sfSymbol", name: "arrow.clockwise" },
      disabled: unsupported,
      onPress: () => read("pull"),
    });
    navigation.setOptions({
      headerTitle: () => (
        <View
          accessible
          accessibilityRole="header"
          accessibilityLabel={folder ? `${title}, in ${folder}` : title}
          style={[styles.headerTitle, { maxWidth: titleMaxWidth }]}
        >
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
          {folder ? (
            <AppText
              variant="caption"
              tone="muted"
              numberOfLines={1}
              ellipsizeMode="head"
              maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}
            >
              {folder}
            </AppText>
          ) : null}
        </View>
      ),
      // Native UIMenu anchored to the ⋯ button (T3's "File actions").
      unstable_headerRightItems: () => [
        {
          type: "menu",
          label: "File actions",
          accessibilityLabel: "File actions",
          icon: { type: "sfSymbol", name: "ellipsis.circle" },
          tintColor: colors.icon,
          menu: { items },
        },
      ],
    });
  }, [
    navigation,
    title,
    folder,
    titleMaxWidth,
    colors.icon,
    markdown,
    text,
    truncated,
    mode,
    wrap,
    toggleWrap,
    lineCount,
    goToLine,
    file,
    path,
    unsupported,
    read,
  ]);

  const refreshControl = (
    <RefreshControl refreshing={refreshing} tintColor={colors.iconMuted} onRefresh={() => read("pull")} />
  );
  const bottomPadding = { paddingBottom: insets.bottom + space[4] };

  const message = (state: { readonly title: string; readonly detail: string }, retry: boolean) => (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.canvas }]}
      contentContainerStyle={[styles.center, { padding: space[5] }, bottomPadding]}
      refreshControl={unsupported ? undefined : refreshControl}
    >
      <EmptyState
        title={state.title}
        detail={state.detail}
        actionLabel={retry ? "Try Again" : undefined}
        onAction={retry ? () => read("open") : undefined}
      />
    </ScrollView>
  );

  if (unsupported) return message(UPDATE_COMPANION_FILES, false);
  if (load.kind === "failed") return message(load.error, load.error.retry);
  if (load.kind === "loading" || file === null) {
    return (
      <View style={[styles.flex, styles.center, { backgroundColor: colors.canvas, gap: space[3] }]}>
        <ActivityIndicator color={colors.iconMuted} />
        <AppText variant="footnote" tone="muted">
          Loading file…
        </AppText>
      </View>
    );
  }
  if (text === null) {
    return message(
      { title: "Binary file", detail: `${fileSizeLabel(file.size)} · This file isn't text, so the phone can't show it.` },
      false,
    );
  }
  if (text.length === 0) return message({ title: "Empty file", detail: `${file.path} has no content.` }, false);

  return (
    <View style={[styles.flex, { backgroundColor: colors.canvas }]}>
      <ReaderView
        key={`${mode}:${jump?.nonce ?? 0}`}
        path={file.absolutePath}
        text={text}
        mode={mode}
        initialLine={jump?.line ?? line}
        wrap={wrap}
        viewportHeight={viewportHeight}
        onLinkPress={onLinkPress}
        onFilePress={onFilePress}
        refreshControl={refreshControl}
        header={
          truncated ? (
            <View
              accessibilityRole="text"
              style={[
                styles.notice,
                {
                  backgroundColor: colors.warningSurface,
                  borderBottomColor: colors.border,
                  paddingHorizontal: space[4],
                  paddingVertical: space[2],
                },
              ]}
            >
              <AppText variant="footnote" weight="medium" tone="warning">
                {`Showing the first ${fileSizeLabel(FILE_READ_TEXT_MAX)} of ${fileSizeLabel(file.size)}`}
              </AppText>
            </View>
          ) : null
        }
        contentContainerStyle={bottomPadding}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flexGrow: 1, justifyContent: "center", alignItems: "center" },
  headerTitle: { alignItems: "center" },
  tight: { letterSpacing: -0.4 },
  notice: { borderBottomWidth: StyleSheet.hairlineWidth },
});
