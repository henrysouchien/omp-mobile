import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { StyleSheet, useColorScheme, type StyleProp, type ViewStyle } from "react-native";
import { WebView, type WebViewMessageEvent, type WebViewNavigation } from "react-native-webview";

import { TERMINAL_THEME_DARK, TERMINAL_THEME_LIGHT, type TerminalTheme } from "./terminalTheme";
import { XTERM_HTML } from "./xterm-html";

export type TerminalSize = { cols: number; rows: number };

export type TerminalHandle = {
  /** Writes PTY output. `base64` encodes raw bytes; UTF-8 sequences may span calls. */
  write(base64: string): void;
  /** Full terminal reset (RIS). Output queued before the page is ready is dropped. */
  reset(): void;
  /** Refits the grid to the view; reports a new size through onResize if it changed. */
  fit(): void;
  /**
   * Whether view size changes refit the grid on their own (default on). Turn it off while the
   * keyboard animates, then turn it back on and call fit() once it settles.
   */
  setAutoFit(on: boolean): void;
  focus(): void;
  /**
   * Dismisses the software keyboard. xterm keeps the focus (inputmode=none), so a long press on a blank cell still
   * gets WebKit's edit menu; focus() brings the keyboard back.
   */
  blur(): void;
  /**
   * Pastes text the way the page pastes its own clipboard: line feeds become CR, and the text is wrapped in
   * bracketed-paste markers when the app asked for them. Arrives through onData.
   */
  paste(text: string): void;
  /**
   * Sends a key row key's bytes through the page, so they stay in order with what the keyboard is still
   * delivering: a tap outside the keyboard makes iOS commit a pending correction. Arrives through onData.
   */
  key(bytes: string): void;
  /** Private input types into a password field: literal keystrokes, and a keyboard without suggestions. */
  setPrivateInput(on: boolean): void;
  /** A latched Ctrl: the page applies it to the next typed edit and reports that through onData. */
  setCtrlInput(on: boolean): void;
  /** Drops the text selection (made by a long press on the page). */
  clearSelection(): void;
  /** Widens the selection to its whole rows. */
  selectLine(): void;
  /** Selects the rows on screen, down to the last one with text. */
  selectVisible(): void;
};

export type TerminalViewProps = {
  ref?: Ref<TerminalHandle>;
  /** Defaults to the T3 terminal tokens for the current color scheme. */
  theme?: TerminalTheme;
  /** Overrides the theme's font size (points); the grid refits and reports the new size. */
  fontSize?: number;
  /**
   * Input for the PTY: UTF-8 text or control/escape sequences. `ctrl` marks the one typed edit a latched Ctrl
   * applies to: the receiver turns its first character into the control code and releases the latch.
   */
  onData?: (data: string, ctrl: boolean) => void;
  onResize?: (size: TerminalSize) => void;
  onSelection?: (text: string) => void;
  /**
   * A long press on text fired at page point (x, y) (= points from the view's top-left); the selection follows
   * through onSelection. A press on a blank cell posts nothing: it is WebKit's, whose edit menu offers Paste.
   */
  onSelectionBarOpen?: (press: { x: number; y: number }) => void;
  /** The page (re)loaded with an empty screen; write a fresh snapshot/attach stream. */
  onReady?: (size: TerminalSize) => void;
  style?: StyleProp<ViewStyle>;
};

// Max base64 characters per injectJavaScript call. A multiple of 4 so each chunk decodes alone.
const MAX_CHUNK = 64 * 1024;
const SOURCE = { html: XTERM_HTML };

type PageMessage =
  | { t: "ready"; cols: number; rows: number }
  | { t: "resize"; cols: number; rows: number }
  | { t: "data"; d: string; ctrl: boolean }
  | { t: "selection"; text: string }
  | { t: "selection-bar-open"; x: number; y: number };

function parseMessage(raw: string): PageMessage | null {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null) return null;
  const m = msg as Record<string, unknown>;
  switch (m.t) {
    case "ready":
    case "resize":
      return typeof m.cols === "number" && typeof m.rows === "number"
        ? { t: m.t, cols: m.cols, rows: m.rows }
        : null;
    case "data":
      return typeof m.d === "string" ? { t: "data", d: m.d, ctrl: m.ctrl === true } : null;
    case "selection":
      return typeof m.text === "string" ? { t: "selection", text: m.text } : null;
    case "selection-bar-open":
      return typeof m.x === "number" && typeof m.y === "number" ? { t: "selection-bar-open", x: m.x, y: m.y } : null;
    default:
      return null;
  }
}

function allowNavigation(request: WebViewNavigation): boolean {
  // Only the inline document itself; the terminal never navigates.
  return request.url === "about:blank";
}

export function TerminalView({
  ref,
  theme,
  fontSize,
  onData,
  onResize,
  onSelection,
  onSelectionBarOpen,
  onReady,
  style,
}: TerminalViewProps) {
  const scheme = useColorScheme();
  const baseTheme = theme ?? (scheme === "light" ? TERMINAL_THEME_LIGHT : TERMINAL_THEME_DARK);
  const resolvedTheme = useMemo(
    () => (fontSize === undefined ? baseTheme : { ...baseTheme, fontSize }),
    [baseTheme, fontSize],
  );

  const webRef = useRef<WebView>(null);
  const readyRef = useRef(false);
  const pendingRef = useRef<string[]>([]);
  const themeRef = useRef(resolvedTheme);
  themeRef.current = resolvedTheme;
  const callbacksRef = useRef({ onData, onResize, onSelection, onSelectionBarOpen, onReady });
  callbacksRef.current = { onData, onResize, onSelection, onSelectionBarOpen, onReady };

  // Theme at first load; later changes go through setTheme so the page never reloads.
  const [initScript] = useState(
    () => `window.__OMP_TERM_INIT = ${JSON.stringify(resolvedTheme)}; true;`,
  );

  const run = useCallback((call: string) => {
    const script = `window.__ompTerm && window.__ompTerm.${call}; true;`;
    if (readyRef.current && webRef.current) webRef.current.injectJavaScript(script);
    else pendingRef.current.push(script);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      write(base64: string) {
        for (let i = 0; i < base64.length; i += MAX_CHUNK) {
          run(`write(${JSON.stringify(base64.slice(i, i + MAX_CHUNK))})`);
        }
      },
      reset() {
        if (readyRef.current) run("reset()");
        else pendingRef.current = [];
      },
      fit() {
        run("fit()");
      },
      setAutoFit(on: boolean) {
        run(`setAutoFit(${on ? "true" : "false"})`);
      },
      focus() {
        // Until the web view has been first responder (no touch has reached it yet), WebKit takes a scripted
        // focus() without raising the keyboard, so the keyboard chip's first tap did nothing.
        webRef.current?.requestFocus();
        run("focus()");
      },
      blur() {
        run("blur()");
      },
      paste(text: string) {
        run(`paste(${JSON.stringify(text)})`);
      },
      key(bytes: string) {
        run(`key(${JSON.stringify(bytes)})`);
      },
      setPrivateInput(on: boolean) {
        run(`setPrivateInput(${on ? "true" : "false"})`);
      },
      setCtrlInput(on: boolean) {
        run(`setCtrlInput(${on ? "true" : "false"})`);
      },
      clearSelection() {
        run("clearSelection()");
      },
      selectLine() {
        run("selectLine()");
      },
      selectVisible() {
        run("selectVisible()");
      },
    }),
    [run],
  );

  useEffect(() => {
    if (readyRef.current) run(`setTheme(${JSON.stringify(resolvedTheme)})`);
  }, [resolvedTheme, run]);

  const onMessage = useCallback((event: WebViewMessageEvent) => {
    const msg = parseMessage(event.nativeEvent.data);
    if (!msg) return;
    const callbacks = callbacksRef.current;
    switch (msg.t) {
      case "ready": {
        readyRef.current = true;
        const web = webRef.current;
        web?.injectJavaScript(
          `window.__ompTerm.setTheme(${JSON.stringify(themeRef.current)}); true;`,
        );
        const pending = pendingRef.current;
        pendingRef.current = [];
        for (const script of pending) web?.injectJavaScript(script);
        callbacks.onReady?.({ cols: msg.cols, rows: msg.rows });
        break;
      }
      case "resize":
        callbacks.onResize?.({ cols: msg.cols, rows: msg.rows });
        break;
      case "data":
        callbacks.onData?.(msg.d, msg.ctrl);
        break;
      case "selection":
        callbacks.onSelection?.(msg.text);
        break;
      case "selection-bar-open":
        callbacks.onSelectionBarOpen?.({ x: msg.x, y: msg.y });
        break;
    }
  }, []);

  const onContentProcessDidTerminate = useCallback(() => {
    // WebKit killed the page (memory pressure). Reload; onReady asks the owner to resync.
    readyRef.current = false;
    pendingRef.current = [];
    webRef.current?.reload();
  }, []);

  return (
    <WebView
      ref={webRef}
      source={SOURCE}
      originWhitelist={["*"]}
      injectedJavaScriptBeforeContentLoaded={initScript}
      onMessage={onMessage}
      onShouldStartLoadWithRequest={allowNavigation}
      onContentProcessDidTerminate={onContentProcessDidTerminate}
      keyboardDisplayRequiresUserAction={false}
      hideKeyboardAccessoryView
      scrollEnabled={false}
      bounces={false}
      automaticallyAdjustContentInsets={false}
      contentInsetAdjustmentBehavior="never"
      allowsLinkPreview={false}
      dataDetectorTypes="none"
      setSupportMultipleWindows={false}
      style={[styles.web, { backgroundColor: resolvedTheme.background }, style]}
      containerStyle={{ backgroundColor: resolvedTheme.background }}
    />
  );
}

const styles = StyleSheet.create({
  web: { flex: 1 },
});
