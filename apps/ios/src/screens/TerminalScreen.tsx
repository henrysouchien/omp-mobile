import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import {
  KeyboardAvoidingView,
  useKeyboardHandler,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Animated, { FadeOut, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";

import {
  utf8ToBase64,
  type TerminalAttachment,
  type TerminalAttachmentState,
} from "@omp-mobile/client-core";
import type { TerminalStatus } from "@omp-mobile/contracts";
import {
  AppText,
  GlassSurface,
  KeyRow,
  Symbol,
  useTheme,
  type StatusPillTone,
  type TerminalKeyCode,
  type TerminalKeySpec,
  type TextTone,
} from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { errorMessage, terminalStatusBadge, type Badge } from "../client/presentation";
import { useClientState } from "../client/useClientState";
import type { ScreenProps } from "../navigation/types";
import { HeaderIconButton, PillButton } from "../ui/Buttons";
import { TerminalView, type TerminalHandle, type TerminalSize } from "../terminal/TerminalView";
import { KEY_BYTES, withCtrl } from "../terminal/keys";
import { TERMINAL_THEME_DARK, TERMINAL_THEME_LIGHT } from "../terminal/terminalTheme";
import { TERMINAL_TOUCH } from "../terminal/touchGesture";
import {
  TERMINAL_FONT_DEFAULT,
  TERMINAL_FONT_MAX,
  TERMINAL_FONT_MIN,
  useTerminalFontSize,
} from "../terminal/useTerminalFontSize";

type ResizeRole = "viewer-fit" | "active-controller";

const NOTICE_MS = 2500;
/** How long the header reads "Reattached" after the attachment came back from a dropped connection. */
const REATTACHED_MS = 2000;
/** A touch that moves less than this is a tap (focus), not a scroll or selection drag. */
const TAP_SLOP = 8;
/** How long the selection bar reads "Copied" after copying. */
const COPIED_MS = 1200;

const STATUS_TEXT_TONE: Record<StatusPillTone, TextTone> = {
  subtle: "muted",
  update: "secondary",
  warning: "warning",
  danger: "danger",
  success: "success",
};

/** Placeholder line widths while attaching; echoes a prompt and a couple of output lines. */
const SKELETON_ROWS = ["62%", "44%", "28%"] as const;

// T3 terminal overlay: the skeleton fades out like a fresh row.
const SKELETON_OUT = FadeOut.duration(140).reduceMotion(ReduceMotion.System);

function attachBadge(state: TerminalAttachmentState, status: TerminalStatus | "connecting"): Badge {
  switch (state) {
    case "suspended":
      return { label: "Offline", tone: "warning" };
    case "stale":
      return { label: "Replaced", tone: "danger" };
    case "rejected":
      return { label: "Refused", tone: "danger" };
    case "detached":
      return terminalStatusBadge(status === "exited" || status === "terminated" ? status : "detached");
    case "attaching":
    case "attached":
      return terminalStatusBadge(status);
  }
}

type Resync = "reconnecting" | "reattached" | null;

export function TerminalScreen({ navigation, route }: ScreenProps<"Terminal">) {
  const { terminalId, name } = route.params;
  const theme = useTheme();
  const { colors } = theme;
  const terminalTheme = theme.scheme === "light" ? TERMINAL_THEME_LIGHT : TERMINAL_THEME_DARK;
  const client = useClient();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const listedGeneration = useClientState(
    (s) => s.terminals.items.find((t) => t.terminalId === terminalId)?.generation ?? null,
  );
  const canTerminate = useClientState((s) => s.connection.kind === "connected" && s.connection.grants.terminal);
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  // A hardware keyboard (or iPhone Mirroring) reports a visible keyboard only tens of points tall, or none:
  // keep the key row above the home indicator unless the keyboard really covers that inset.
  const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));

  const terminalRef = useRef<TerminalHandle>(null);
  const attachmentRef = useRef<TerminalAttachment | null>(null);
  const sizeRef = useRef<TerminalSize | null>(null);
  // The phone fits the tmux window to its own grid by default, also while the Mac is attached; "Follow Mac size"
  // switches to viewing the Mac-sized window cropped instead.
  const roleRef = useRef<ResizeRole>("active-controller");
  const touchStart = useRef<{ x: number; y: number; at: number; hadSelection: boolean } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outputSeenRef = useRef(false);
  const resyncTimer = useRef<number | undefined>(undefined);

  const [status, setStatus] = useState<TerminalStatus | "connecting">("connecting");
  const [attachState, setAttachState] = useState<TerminalAttachmentState>("attaching");
  const [role, setRole] = useState<ResizeRole>("active-controller");
  const [ctrlLatched, setCtrlLatched] = useState(false);
  const [privateInput, setPrivateInput] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [fontPanel, setFontPanel] = useState(false);
  /** False until the current attach draws something; the skeleton covers the empty grid until then. */
  const [outputSeen, setOutputSeen] = useState(false);
  /** An attached terminal lost its connection ("reconnecting") or just got it back ("reattached"). */
  const [resync, setResync] = useState<Resync>(null);
  const { fontSize, setFontSize } = useTerminalFontSize();

  const flashNotice = useCallback((text: string) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice(text);
    noticeTimer.current = setTimeout(() => setNotice(null), NOTICE_MS);
  }, []);

  /**
   * Text the reader long-press selected in the terminal. While it is non-empty an edit bar styled like iOS's
   * edit menu (a glass capsule, system type) floats just above the pressed point (`anchor`): Select line, Select all
   * visible, Copy, Done; then it says "Copied" briefly in the same place. The press plays a medium impact, like the
   * system menu's long press. A long press on a blank cell is not ours: WebKit's edit menu offers Paste there
   * without a permission prompt, unlike a Paste in this bar, which would read the clipboard and get iOS's "Allow Paste".
   * The bar overlays rather than reflows: a smaller grid makes tmux redraw.
   */
  const [selection, setSelection] = useState("");
  const selectionRef = useRef("");
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  const [anchor, setAnchor] = useState<BarAnchor | null>(null);
  const onSelectionBarOpen = useCallback((press: BarAnchor) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setAnchor(press);
    setCopied(false);
  }, []);
  const onSelection = useCallback((text: string) => {
    selectionRef.current = text;
    setSelection(text);
    if (text) setCopied(false);
  }, []);
  const clearSelection = useCallback(() => {
    terminalRef.current?.clearSelection();
    selectionRef.current = "";
    setSelection("");
  }, []);
  const copySelection = useCallback(() => {
    const text = selectionRef.current;
    clearSelection();
    Clipboard.setStringAsync(text).then(
      () => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        clearTimeout(copiedTimer.current);
        setCopied(true);
        copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS);
      },
      () => flashNotice("Clipboard is unavailable"),
    );
  }, [clearSelection, flashNotice]);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  const markOutputSeen = useCallback(() => {
    if (outputSeenRef.current) return;
    outputSeenRef.current = true;
    setOutputSeen(true);
  }, []);

  const showResync = useCallback((next: Resync) => {
    clearTimeout(resyncTimer.current);
    resyncTimer.current = next === "reattached" ? setTimeout(() => setResync(null), REATTACHED_MS) : undefined;
    setResync(next);
  }, []);

  /** (Re)attaches with a clean screen; tmux redraws the whole window for a new client. */
  const attach = useCallback(
    (grid: TerminalSize) => {
      attachmentRef.current?.detach();
      terminalRef.current?.reset();
      outputSeenRef.current = false;
      setOutputSeen(false);
      showResync(null);
      // Per attachment: it was attached, then lost the connection; its next "attached" is a resync.
      let attachedOnce = false;
      let interrupted = false;
      setStatus("connecting");
      setAttachState("attaching");
      attachmentRef.current = client.terminal.attach(terminalId, {
        readOnly: false,
        grid,
        onOutput: (bytes) => {
          terminalRef.current?.write(bytes);
          markOutputSeen();
        },
        onStatus: (msg) => {
          setStatus(msg.status);
          if (msg.status === "exited" || msg.status === "terminated") {
            terminalRef.current?.write(utf8ToBase64(`\r\n[${msg.status}]\r\n`));
            markOutputSeen();
          }
        },
        onState: (state) => {
          setAttachState(state);
          if (state === "suspended") {
            if (attachedOnce) {
              interrupted = true;
              showResync("reconnecting");
            }
          } else if (state === "attached") {
            attachedOnce = true;
            if (interrupted) {
              interrupted = false;
              showResync("reattached");
            }
            // Resizes before the attach is confirmed are not sent; fit the window once it is.
            if (roleRef.current === "active-controller" && sizeRef.current) {
              attachmentRef.current?.resize(sizeRef.current, "active-controller");
            }
          } else if (state !== "attaching") {
            showResync(null);
          }
        },
        onRejected: (result) => flashNotice(`Attach refused: ${result.code ?? result.outcome}`),
      });
    },
    [client, terminalId, flashNotice, markOutputSeen, showResync],
  );

  useEffect(
    () => () => {
      attachmentRef.current?.detach();
      attachmentRef.current = null;
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      clearTimeout(resyncTimer.current);
    },
    [],
  );

  const reattach = useCallback(async () => {
    // A replaced session has a new generation; refresh so the attach is fenced to the live one.
    await client.refreshTerminals().catch(() => undefined);
    if (sizeRef.current) attach(sizeRef.current);
  }, [attach, client]);

  const send = useCallback(
    (text: string) => {
      const attachment = attachmentRef.current;
      if (!attachment) return;
      try {
        attachment.input(text);
      } catch (cause) {
        flashNotice(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [flashNotice],
  );

  useEffect(() => {
    terminalRef.current?.setPrivateInput(privateInput);
  }, [privateInput]);

  useEffect(() => {
    terminalRef.current?.setCtrlInput(ctrlLatched);
  }, [ctrlLatched]);

  const onData = useCallback(
    (data: string, ctrl: boolean) => {
      if (ctrl) {
        setCtrlLatched(false);
        send(withCtrl(data));
      } else {
        send(data);
      }
    },
    [send],
  );

  const onKey = useCallback(
    (code: TerminalKeyCode) => {
      void Haptics.selectionAsync();
      if (code === "ctrl") {
        setCtrlLatched((latched) => !latched);
        return;
      }
      setCtrlLatched(false);
      // Paste is not a chip: renderKey draws the system paste button in its place.
      if (code === "paste") return;
      // Through the page too: it keeps the key behind an edit the keyboard is still delivering.
      terminalRef.current?.key(KEY_BYTES[code]);
    },
    [],
  );

  // The key row's Paste is iOS's own paste button. A read of the clipboard by the app itself needs the user's
  // consent for text copied in another app, and on iOS 27 it gets an empty string without being asked.
  const pasteWidth = theme.layout.keyChipHeight * 2;
  const renderKey = useCallback(
    (key: TerminalKeySpec) =>
      key.code === "paste" ? (
        <Clipboard.ClipboardPasteButton
          accessibilityLabel={key.accessibilityLabel}
          acceptedContentTypes={["plain-text"]}
          displayMode="labelOnly"
          cornerStyle="medium"
          backgroundColor={colors.grouped}
          foregroundColor={colors.text}
          style={{ height: theme.layout.keyChipHeight, width: pasteWidth }}
          onPress={(data) => {
            void Haptics.selectionAsync();
            setCtrlLatched(false);
            // Through the page, so it pastes like the edit menu: bracketed, CR line ends.
            if (data.type === "text" && data.text) terminalRef.current?.paste(data.text);
            else flashNotice("Clipboard is empty");
          }}
        />
      ) : undefined,
    [colors.grouped, colors.text, theme.layout.keyChipHeight, pasteWidth, flashNotice],
  );

  const onReady = useCallback(
    (size: TerminalSize) => {
      sizeRef.current = size;
      terminalRef.current?.setPrivateInput(privateInput);
      terminalRef.current?.setCtrlInput(ctrlLatched);
      attach(size);
    },
    [attach, privateInput, ctrlLatched],
  );

  const onResize = useCallback((size: TerminalSize) => {
    sizeRef.current = size;
    attachmentRef.current?.resize(size, roleRef.current);
  }, []);

  const toggleFollowMacSize = useCallback(() => {
    const next: ResizeRole = roleRef.current === "viewer-fit" ? "active-controller" : "viewer-fit";
    roleRef.current = next;
    setRole(next);
    if (sizeRef.current) attachmentRef.current?.resize(sizeRef.current, next);
  }, []);

  // Fit the grid once per keyboard transition: the padding animates every frame, and each refit
  // makes tmux redraw the window (two jumps after the layout settles).
  const suspendAutoFit = useCallback(() => terminalRef.current?.setAutoFit(false), []);
  const fitAfterKeyboard = useCallback(() => {
    terminalRef.current?.setAutoFit(true);
    terminalRef.current?.fit();
  }, []);
  useKeyboardHandler(
    {
      onStart: () => {
        "worklet";
        scheduleOnRN(suspendAutoFit);
      },
      onEnd: () => {
        "worklet";
        scheduleOnRN(fitAfterKeyboard);
      },
    },
    [suspendAutoFit, fitAfterKeyboard],
  );

  // Blurring xterm's textarea is what hides the keyboard. Resigning the web view natively as well
  // (`KeyboardController.dismiss()`) left WebKit's page unfocused, so the next programmatic focus() from the
  // keyboard chip was swallowed and only a second tap raised the keyboard.
  const dismissKeyboard = useCallback(() => {
    terminalRef.current?.blur();
  }, []);

  const confirmTerminate = useCallback(() => {
    Alert.alert(
      `Terminate “${name}”?`,
      "This ends the tmux session and every program running in it, on the Mac too. To leave it running, go Back instead (that only detaches).",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Terminate",
          style: "destructive",
          onPress: () => {
            const generation = attachmentRef.current?.generation || listedGeneration;
            if (!generation) {
              Alert.alert("Session not terminated", "The session's generation is not known yet; try again in a moment.");
              return;
            }
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
            client.terminal.terminate(terminalId, generation).catch((cause: unknown) => {
              Alert.alert("Session not terminated", errorMessage(cause));
            });
          },
        },
      ],
    );
  }, [client, listedGeneration, name, terminalId]);

  const ended = status === "exited" || status === "terminated";
  const openMenu = useCallback(() => {
    const controlling = roleRef.current === "active-controller";
    const options = [
      fontPanel ? "Hide text size" : "Text size…",
      controlling ? "Follow Mac size" : "Fit to phone",
      privateInput ? "Turn off private input" : "Private input (passwords)…",
      ...(canTerminate && !ended ? ["Terminate session…"] : []),
      "Cancel",
    ];
    const terminateIndex = canTerminate && !ended ? 3 : -1;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: "Terminal options",
        message: (controlling
          ? "This phone sets the tmux window size: while it is attached, the Mac's window shrinks to the phone's grid."
          : "Following the Mac's window size: the phone shows it cropped.") +
          "\n\nPrivate input types into a password field: no spelling corrections and no suggestions. Turn it on before entering a password; the terminal cannot detect hidden prompts.",
        options,
        cancelButtonIndex: options.length - 1,
        ...(terminateIndex >= 0 ? { destructiveButtonIndex: terminateIndex } : {}),
        userInterfaceStyle: theme.scheme,
      },
      (index) => {
        if (index === 0) setFontPanel((open) => !open);
        else if (index === 1) toggleFollowMacSize();
        else if (index === 2) {
          setPrivateInput((on) => !on);
          flashNotice(privateInput ? "Spelling assistance on" : "Private input on · spelling assistance off");
        }
        else if (index === terminateIndex) confirmTerminate();
      },
    );
  }, [fontPanel, canTerminate, ended, theme.scheme, toggleFollowMacSize, confirmTerminate, privateInput, flashNotice]);

  // Resync: "Offline" while the socket is down (one wording app-wide), "Reconnecting" once the
  // re-attach is on the wire, then "Reattached" for REATTACHED_MS.
  const badge: Badge =
    resync === "reconnecting" && attachState === "attaching"
      ? { label: "Reconnecting", tone: "warning" }
      : resync === "reattached" && attachState === "attached"
        ? { label: "Reattached", tone: "success" }
        : attachBadge(attachState, status);
  const subtitle = role === "viewer-fit" ? `${badge.label} · Mac size` : badge.label;
  const subtitleTone = STATUS_TEXT_TONE[badge.tone];
  // Leaves room for the back button and the options button on both sides of the centered title.
  const titleMaxWidth = Math.max(160, windowWidth - 2 * 72);
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <View
          accessible
          accessibilityRole="header"
          accessibilityLabel={`${name}, ${subtitle}`}
          style={[styles.headerTitle, { maxWidth: titleMaxWidth }]}
        >
          {/* Middle truncation keeps both the prefix and the distinguishing suffix of long tmux names. */}
          <AppText variant="headline" weight="bold" numberOfLines={1} ellipsizeMode="middle" style={styles.tight}>
            {name}
          </AppText>
          <AppText variant="caption" tone={subtitleTone} numberOfLines={1}>
            {subtitle}
          </AppText>
        </View>
      ),
      headerRight: () => (
        <HeaderIconButton symbol="ellipsis.circle" accessibilityLabel="Terminal options" onPress={openMenu} />
      ),
    });
  }, [navigation, name, subtitle, subtitleTone, titleMaxWidth, openMenu]);

  const onTouchStart = (event: GestureResponderEvent) => {
    touchStart.current = {
      x: event.nativeEvent.pageX,
      y: event.nativeEvent.pageY,
      at: Date.now(),
      // Read at touch start: the selection is still there when the tap ends, but clearing it is this tap's only job.
      hadSelection: selectionRef.current !== "",
    };
  };
  const onTouchEnd = (event: GestureResponderEvent) => {
    const start = touchStart.current;
    touchStart.current = null;
    if (!start) return;
    const moved = Math.hypot(event.nativeEvent.pageX - start.x, event.nativeEvent.pageY - start.y);
    // A press held for the page's long press selected text in the page; it is not a tap.
    if (moved >= TAP_SLOP || Date.now() - start.at >= TERMINAL_TOUCH.longPressMs) return;
    // Like any iOS text view, the first tap after a selection only dismisses it.
    if (start.hadSelection) clearSelection();
    else terminalRef.current?.focus();
  };

  const needsReattach = attachState === "stale" || attachState === "rejected" || (attachState === "detached" && status === "detached");
  const attaching = !outputSeen && (attachState === "attaching" || attachState === "attached" || attachState === "suspended");

  return (
    // automaticOffset: this screen sits under an opaque header, so the view's parent-relative y is not its
    // window y; without it the padding falls short by the header height and the KeyRow hides behind the keyboard.
    <KeyboardAvoidingView automaticOffset behavior="padding" style={[styles.flex, { backgroundColor: colors.terminalBg }]}>
      {fontPanel && fontSize !== null ? (
        <View
          style={[
            styles.fontPanel,
            {
              backgroundColor: colors.chrome,
              borderBottomColor: colors.border,
              paddingHorizontal: theme.layout.gutterPhone,
              gap: theme.space[2],
            },
          ]}
        >
          <AppText variant="label" weight="medium" tone="muted" style={styles.flex}>
            Text size
          </AppText>
          <PillButton
            kind="secondary"
            label="A−"
            disabled={fontSize <= TERMINAL_FONT_MIN}
            onPress={() => setFontSize(fontSize - 1)}
            style={styles.step}
          />
          <AppText variant="label" weight="bold" mono style={styles.fontValue}>
            {`${fontSize} pt`}
          </AppText>
          <PillButton
            kind="secondary"
            label="A+"
            disabled={fontSize >= TERMINAL_FONT_MAX}
            onPress={() => setFontSize(fontSize + 1)}
            style={styles.step}
          />
          <PillButton
            kind="secondary"
            label="Reset"
            disabled={fontSize === TERMINAL_FONT_DEFAULT}
            onPress={() => setFontSize(TERMINAL_FONT_DEFAULT)}
            style={styles.step}
          />
        </View>
      ) : null}
      {/* The selection bar overlays the grid from outside the touch container, so its taps are not terminal taps. */}
      <View style={styles.flex}>
        <View style={styles.flex} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
          {/* Mounted once the stored size is known so the page loads at that size (no reflow). */}
          {fontSize !== null ? (
            <TerminalView
              ref={terminalRef}
              theme={terminalTheme}
              fontSize={fontSize}
              onData={onData}
              onReady={onReady}
              onResize={onResize}
              onSelection={onSelection}
              onSelectionBarOpen={onSelectionBarOpen}
              style={styles.flex}
            />
          ) : null}
          {attaching ? (
            <Animated.View
              exiting={SKELETON_OUT}
              pointerEvents="none"
              accessible
              accessibilityLabel={`Attaching to ${name}`}
              style={[styles.skeleton, { backgroundColor: terminalTheme.background, gap: theme.space[2] }]}
            >
              <AppText variant="caption" mono numberOfLines={1} style={{ color: terminalTheme.mutedForeground }}>
                {`Attaching to ${name}…`}
              </AppText>
              {SKELETON_ROWS.map((width) => (
                <View
                  key={width}
                  style={[styles.skeletonRow, { width, backgroundColor: terminalTheme.selection }]}
                />
              ))}
            </Animated.View>
          ) : null}
        </View>
        {(selection || copied) && anchor ? (
          <SelectionBar
            anchor={anchor}
            copied={copied}
            onSelectLine={() => terminalRef.current?.selectLine()}
            onSelectVisible={() => terminalRef.current?.selectVisible()}
            onCopy={copySelection}
            onDone={clearSelection}
          />
        ) : null}
      </View>
      {notice || needsReattach ? (
        <View
          style={[
            styles.notice,
            {
              backgroundColor: colors.chrome,
              borderTopColor: colors.border,
              paddingHorizontal: theme.layout.gutterPhone,
              paddingVertical: theme.space[1.5],
              gap: theme.space[2],
            },
          ]}
        >
          <AppText variant="caption" tone={needsReattach ? "warning" : "muted"} numberOfLines={2} style={styles.flexShrink}>
            {notice ??
              (attachState === "stale"
                ? "This tmux session was replaced. Nothing was sent to the new one."
                : attachState === "rejected"
                  ? "The companion refused this terminal."
                  : "Detached from the session.")}
          </AppText>
          {needsReattach ? (
            <PillButton kind="secondary" label="Reattach" onPress={() => void reattach()} style={styles.reattach} />
          ) : null}
        </View>
      ) : null}
      {/* KeyboardAvoidingView pads by the keyboard overlap; this pads the rest of the home-indicator inset, so the
          row always ends max(safe-area bottom, keyboard overlap) above the screen edge. */}
      <View style={{ paddingBottom: Math.max(0, insets.bottom - keyboardHeight), backgroundColor: colors.chrome }}>
        <KeyRow
          onKey={onKey}
          renderKey={renderKey}
          ctrlActive={ctrlLatched}
          trailing={
            // The keyboard toggle lives in the row's trailing slot, never over the terminal's last rows.
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={keyboardVisible ? "Dismiss keyboard" : "Show keyboard"}
              hitSlop={4}
              onPress={keyboardVisible ? dismissKeyboard : () => terminalRef.current?.focus()}
              style={({ pressed }) => [
                styles.keyboardChip,
                {
                  height: theme.layout.keyChipHeight,
                  borderRadius: theme.radii.control,
                  backgroundColor: colors.grouped,
                  opacity: pressed ? theme.motion.pressedOpacity : 1,
                },
              ]}
            >
              <Symbol
                name={keyboardVisible ? "keyboard.chevron.compact.down" : "keyboard"}
                size={18}
                weight="medium"
                tintColor={colors.icon}
              />
            </Pressable>
          }
        />
      </View>
    </KeyboardAvoidingView>
  );
}

type BarAnchor = { x: number; y: number };

type SelectionBarProps = {
  /** The long press, in points from the terminal view's top-left. */
  anchor: BarAnchor;
  copied: boolean;
  onSelectLine: () => void;
  onSelectVisible: () => void;
  onCopy: () => void;
  onDone: () => void;
};

/** Half a terminal row plus air: the bar never covers the pressed line. */
const BAR_CLEARANCE = 14;
const BAR_MARGIN = 8;

/** iOS-style edit menu over the pressed text, then "Copied" briefly in the same place. */
function SelectionBar({ anchor, copied, onSelectLine, onSelectVisible, onCopy, onDone }: SelectionBarProps) {
  const theme = useTheme();
  const { colors } = theme;
  const { width: screenWidth } = useWindowDimensions();
  const [size, setSize] = useState({ width: 0, height: 44 });
  const actions = [
    { label: "Select line", onPress: onSelectLine },
    { label: "Select all visible", onPress: onSelectVisible },
    { label: "Copy", onPress: onCopy },
    { label: "Done", onPress: onDone },
  ];
  // Above the press, or below it when the press is too near the top.
  const above = anchor.y - BAR_CLEARANCE - size.height;
  const top = above >= BAR_MARGIN / 2 ? above : anchor.y + BAR_CLEARANCE;
  const left = Math.min(Math.max(anchor.x - size.width / 2, BAR_MARGIN), screenWidth - size.width - BAR_MARGIN);
  return (
    <GlassSurface
      radius={size.height / 2}
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        if (width !== size.width || height !== size.height) setSize({ width, height });
      }}
      // Measured invisible first, then placed: centring needs the bar's own width.
      style={[
        styles.selectionBar,
        { top, left, maxWidth: screenWidth - 2 * BAR_MARGIN, opacity: size.width > 0 ? 1 : 0 },
      ]}
    >
      {copied ? (
        <View
          accessible
          accessibilityLiveRegion="polite"
          accessibilityLabel="Copied"
          style={[styles.selectionAction, { paddingHorizontal: theme.space[4], gap: theme.space[1.5] }]}
        >
          <Symbol name="checkmark" size={15} weight="medium" tintColor={colors.text} />
          <AppText variant="body">Copied</AppText>
        </View>
      ) : (
        actions.map(({ label, onPress }, index) => (
          <View key={label} style={styles.selectionItem}>
            {index > 0 ? <View style={[styles.selectionDivider, { backgroundColor: colors.border }]} /> : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={label}
              onPress={onPress}
              style={({ pressed }) => [
                styles.selectionAction,
                styles.flexShrink,
                { paddingHorizontal: theme.space[3], backgroundColor: pressed ? colors.separator : "transparent" },
              ]}
            >
              <AppText variant="body" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>
                {label}
              </AppText>
            </Pressable>
          </View>
        ))
      )}
    </GlassSurface>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  flexShrink: { flexShrink: 1 },
  headerTitle: { alignItems: "center" },
  tight: { letterSpacing: -0.4 },
  notice: { flexDirection: "row", alignItems: "center", borderTopWidth: StyleSheet.hairlineWidth },
  reattach: { minHeight: 32, marginLeft: "auto" },
  fontPanel: { flexDirection: "row", alignItems: "center", height: 48, borderBottomWidth: StyleSheet.hairlineWidth },
  step: { minHeight: 32, paddingHorizontal: 12 },
  fontValue: { minWidth: 44, textAlign: "center" },
  // Same inset as the xterm grid inside the page (#terminal: top 4, left 6) plus a line of air.
  skeleton: { ...StyleSheet.absoluteFill, paddingTop: 10, paddingHorizontal: 12 },
  skeletonRow: { height: 10, borderRadius: 3 },
  keyboardChip: { minWidth: 44, alignItems: "center", justifyContent: "center", borderCurve: "continuous" },
  selectionBar: { position: "absolute", flexDirection: "row", alignItems: "stretch" },
  selectionItem: { flexDirection: "row", flexShrink: 1 },
  selectionDivider: { width: StyleSheet.hairlineWidth, marginVertical: 10 },
  selectionAction: { flexDirection: "row", alignItems: "center", justifyContent: "center", minHeight: 44 },
});
