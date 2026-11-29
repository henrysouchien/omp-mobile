#!/usr/bin/env node
// Builds apps/ios/src/terminal/xterm-html.ts: one self-contained HTML page that inlines the
// vendored @xterm/xterm + @xterm/addon-fit + @xterm/addon-unicode-graphemes browser builds and the
// RN <-> WebView bridge.
//
//   node scripts/ios-vendor-xterm.mjs          regenerate xterm-html.ts from vendor/
//   node scripts/ios-vendor-xterm.mjs --fetch  re-download the pinned npm tarballs into vendor/ first
//
// The page never loads anything remote. Bridge protocol:
//   RN -> page: window.__ompTerm.{write(base64), reset(), fit(), focus(), blur(), paste(text), clearSelection(),
//               selectLine(), selectVisible(), setTheme(theme), setAutoFit(on)}
//   page -> RN: postMessage(JSON) {t:'ready',cols,rows} | {t:'data',d} | {t:'resize',cols,rows}
//               | {t:'selection',text} | {t:'selection-bar-open',x,y}
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Node strips the types; the model runs in RN (TerminalScreen) and, inlined below, in the page.
import { createTouchGesture, TERMINAL_TOUCH } from "../apps/ios/src/terminal/touchGesture.ts";
import { createTerminalTextInput } from "../apps/ios/src/terminal/textInput.ts";

const XTERM_VERSION = "6.0.0";
const FIT_VERSION = "0.11.0";
const GRAPHEMES_VERSION = "0.4.0";
const SCROLLBACK = 5000;
// xterm nudges a cell's foreground until it reaches this contrast against its background, so the
// bright ANSI yellow/cyan stay readable on the light canvas (WCAG AA for text).
const MIN_CONTRAST_RATIO = 4.5;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const terminalDir = join(repoRoot, "apps/ios/src/terminal");
const vendorDir = join(terminalDir, "vendor");
const outFile = join(terminalDir, "xterm-html.ts");

function fetchVendor() {
  const work = mkdtempSync(join(tmpdir(), "ompm-xterm-"));
  try {
    const specs = [
      `@xterm/xterm@${XTERM_VERSION}`,
      `@xterm/addon-fit@${FIT_VERSION}`,
      `@xterm/addon-unicode-graphemes@${GRAPHEMES_VERSION}`,
    ];
    const tarballs = execFileSync("npm", ["pack", "--silent", ...specs], { cwd: work })
      .toString()
      .trim()
      .split("\n");
    const [xtermTgz, fitTgz, graphemesTgz] = tarballs;
    for (const [tgz, dir] of [
      [xtermTgz, "xterm"],
      [fitTgz, "fit"],
      [graphemesTgz, "graphemes"],
    ]) {
      mkdirSync(join(work, dir));
      execFileSync("tar", ["xzf", join(work, tgz), "-C", join(work, dir)]);
    }
    mkdirSync(vendorDir, { recursive: true });
    copyFileSync(join(work, "xterm/package/lib/xterm.js"), join(vendorDir, "xterm.js"));
    copyFileSync(join(work, "xterm/package/css/xterm.css"), join(vendorDir, "xterm.css"));
    copyFileSync(join(work, "xterm/package/LICENSE"), join(vendorDir, "LICENSE-xterm"));
    copyFileSync(join(work, "fit/package/lib/addon-fit.js"), join(vendorDir, "addon-fit.js"));
    copyFileSync(join(work, "fit/package/LICENSE"), join(vendorDir, "LICENSE-addon-fit"));
    copyFileSync(
      join(work, "graphemes/package/lib/addon-unicode-graphemes.js"),
      join(vendorDir, "addon-unicode-graphemes.js"),
    );
    copyFileSync(join(work, "graphemes/package/LICENSE"), join(vendorDir, "LICENSE-addon-unicode-graphemes"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function readVendor(name) {
  const text = readFileSync(join(vendorDir, name), "utf8").replace(/\n\/\/# sourceMappingURL=\S+\s*$/, "\n");
  if (/<\/(script|style)/i.test(text)) {
    throw new Error(`vendor/${name} contains a closing script/style tag; it cannot be inlined as-is.`);
  }
  return text;
}

// Runs inside WKWebView. Plain ES2017, no build step.
const bridgeScript = `
(function () {
  "use strict";
  var DEFAULT_THEME = { background: "#0a0a0a", foreground: "#f5f5f5", cursor: "#b4cbff", selection: "#343a47", palette: [], fontSize: 13 };
  var theme = Object.assign({}, DEFAULT_THEME, window.__OMP_TERM_INIT || {});

  function post(msg) {
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(msg));
  }
  var ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
  function xtermTheme(t) {
    var x = { background: t.background, foreground: t.foreground, cursor: t.cursor, cursorAccent: t.background, selectionBackground: t.selection };
    var palette = t.palette || [];
    for (var i = 0; i < ANSI_NAMES.length && i < palette.length; i++) x[ANSI_NAMES[i]] = palette[i];
    return x;
  }
  function paintPage(t) {
    document.documentElement.style.background = t.background;
    document.body.style.background = t.background;
  }
  function base64ToBytes(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  paintPage(theme);
  // Menlo first: its box-drawing glyphs span the whole cell, so ─ joins ┌┬┐ (the DOM renderer draws them
  // from the font; xterm's customGlyphs only applies to the canvas/WebGL renderers). Apple Symbols and
  // Apple Color Emoji catch what Menlo lacks before WebKit's own fallback picks a font with other metrics.
  var term = new Terminal({
    scrollback: ${SCROLLBACK},
    fontSize: theme.fontSize,
    fontFamily: 'Menlo, "Apple Symbols", "Apple Color Emoji", ui-monospace, monospace',
    cursorBlink: true,
    minimumContrastRatio: ${MIN_CONTRAST_RATIO},
    // term.unicode (used by the graphemes addon) is a proposed API.
    allowProposedApi: true,
    theme: xtermTheme(theme)
  });
  var fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  // Cell widths as tmux counts them: emoji are two cells and a skin-tone or ZWJ sequence is one glyph
  // (🙂 and 👍🏽 each take 2), so later cells do not overlap or drift against tmux's cursor.
  term.loadAddon(new UnicodeGraphemesAddon.UnicodeGraphemesAddon());
  var container = document.getElementById("terminal");
  term.open(container);

  var reported = { cols: 0, rows: 0 };
  function reportSize() {
    if (term.cols === reported.cols && term.rows === reported.rows) return;
    reported = { cols: term.cols, rows: term.rows };
    post({ t: "resize", cols: term.cols, rows: term.rows });
  }
  function fit() {
    try { fitAddon.fit(); } catch (e) { /* container not laid out yet */ }
    reportSize();
  }
  // Off while the keyboard animates: the container resizes every frame, and refitting each frame
  // makes tmux redraw repeatedly. RN turns it back on and calls fit() once the keyboard settles.
  var autoFit = true;
  function onContainerResize() {
    if (autoFit) fit();
  }

  term.onData(function (d) {
    if (typeof sealInput === "function") sealInput();
    post({ t: "data", d: d });
  });
  term.onBinary(function (d) {
    if (typeof sealInput === "function") sealInput();
    post({ t: "data", d: d });
  });
  term.onResize(reportSize);
  // Reported after every change the page makes itself, not only from onSelectionChange: xterm's
  // clearSelection() and selectLines() fire that event without recording the range, so a later select() of the
  // same cells counts as "unchanged" and fires nothing (a second long press on a word showed no action bar).
  var lastSelection = "";
  function reportSelection() {
    var text = term.getSelection();
    if (text === lastSelection) return;
    lastSelection = text;
    post({ t: "selection", text: text });
  }
  term.onSelectionChange(reportSelection);

  // Touch scrolling. The WebView itself never scrolls (that would move the page, not the buffer), so a
  // vertical one-finger drag is mapped to terminal rows without momentum and routed like a desktop wheel:
  // - normal buffer: scroll xterm's own scrollback, 1:1 with the finger;
  // - app requested mouse tracking (tmux with \`mouse on\`, full-screen TUIs): wheel reports to the app, so
  //   tmux enters copy-mode and scrolls the pane history, leaving it again at the bottom. Apps scroll
  //   several lines per wheel notch (tmux: 5), so one report is sent per WHEEL_ROWS rows of drag;
  // - alternate screen without mouse tracking: nothing. The page cannot tell a pager from a shell prompt or
  //   an editor, so arrow keys (xterm.js/Ghostty alternate-scroll) would recall shell history or move a
  //   cursor; the drag is still consumed so it never reaches xterm or the WebView. The companion turns tmux
  //   \`mouse\` on for attached sessions, so tmux itself always takes the mouse-tracking branch.
  // Taps never cross the slop, so they keep focusing xterm (RN raises the keyboard on tap).
  // Hold / drag / scroll / select is decided by createTouchGesture (apps/ios/src/terminal/touchGesture.ts).
  var TOUCH = ${JSON.stringify(TERMINAL_TOUCH)};
  ${createTouchGesture.toString()}
  var WHEEL_ROWS = 3;
  var drag = null;
  var screenEl = container.querySelector(".xterm-screen") || container;
  function wheelToApp() {
    return term.buffer.active.type !== "normal" && term.modes.mouseTrackingMode !== "none";
  }
  function findTouch(list, id) {
    for (var i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
    return null;
  }
  function cellAt(x, y) {
    var r = screenEl.getBoundingClientRect();
    var col = Math.floor((x - r.left) / (r.width / term.cols));
    var row = Math.floor((y - r.top) / (r.height / term.rows));
    return {
      col: Math.max(0, Math.min(term.cols - 1, col)),
      row: Math.max(0, Math.min(term.rows - 1, row)),
      x: Math.max(0, Math.round(x - r.left)),
      y: Math.max(0, Math.round(y - r.top))
    };
  }
  // steps > 0: finger moved down, show older output (wheel up).
  function scrollByTouch(steps, x, y) {
    if (term.buffer.active.type === "normal") {
      term.scrollLines(-steps);
      return;
    }
    if (term.modes.mouseTrackingMode === "none") return;
    var mouse = term._core && term._core.coreMouseService;
    if (!mouse) return;
    var at = cellAt(x, y);
    for (var i = 0; i < Math.abs(steps); i++) {
      mouse.triggerMouseEvent({ col: at.col, row: at.row, x: at.x, y: at.y, button: 4, action: steps > 0 ? 0 : 1, ctrl: false, alt: false, shift: false });
    }
  }
  // Text selection. xterm selects with a mouse only, and gives the mouse to the app when it asks for
  // mouse tracking (tmux with \`mouse on\`). A one-finger press held still (TOUCH.holdSlop) for
  // TOUCH.longPressMs on text selects the whitespace-delimited word under it, so paths and URLs come whole;
  // dragging before lifting extends the selection cell by cell from that word. A touch that moves before the timer
  // fires is a drag or scroll and never selects. Before selecting, the page posts
  // {t:'selection-bar-open',x,y} (the press in page px = RN points): RN anchors its edit bar there and plays the
  // long-press haptic. RN shows the bar's actions for a non-empty selection (the 'selection' message) and does not
  // treat a press this long as a tap (it reads the same TERMINAL_TOUCH).
  //
  // Edit menu. The same press on a blank cell (an empty prompt line) selects nothing and posts nothing: it
  // is left to WebKit, whose edit menu offers Paste (taken below through term.paste()). Two surfaces by design: a
  // custom Paste would read the clipboard programmatically and get iOS's "Allow Paste" prompt for other apps' text;
  // WebKit's Paste is user-initiated and never prompts. WebKit shows that menu only for a
  // press inside the focused editable element, and not if that element is transparent. So a touch that starts on a
  // blank cell moves xterm's textarea (one cell, 0.02 opaque per the page CSS) under the finger, until the next
  // touch. With the keyboard down the textarea must be focused too, without raising the keyboard (that would
  // shrink the grid under the finger and cancel the press). So the keyboard is hidden with inputmode=none on the
  // focused textarea (RN's blur()) rather than by a blur, and a press on a blank cell of a never-focused terminal
  // focuses it that way. On the iOS 27 simulator WebKit stopped offering the menu after a blur → focus with
  // inputmode=none once the keyboard had been up; keeping the focus avoids that.
  var pressTimer = null;
  var selecting = null;
  var parked = null;
  function cancelPress() {
    clearTimeout(pressTimer);
    pressTimer = null;
  }
  function bufferCell(x, y) {
    var at = cellAt(x, y);
    return { col: at.col, row: at.row + term.buffer.active.viewportY };
  }
  // A cell ends a word when it is empty or whitespace; the second half of a wide glyph (width 0) never does.
  function endsWord(line, col) {
    var cell = line.getCell(col);
    return !cell || (cell.getWidth() !== 0 && cell.getChars().trim() === "");
  }
  // [start, end) in buffer cells (row * cols + col).
  function wordAt(col, row) {
    var base = row * term.cols;
    var line = term.buffer.active.getLine(row);
    if (!line || endsWord(line, col)) return { start: base + col, end: base + col + 1 };
    var start = col;
    var end = col + 1;
    while (start > 0 && !endsWord(line, start - 1)) start--;
    while (end < term.cols && !endsWord(line, end)) end++;
    return { start: base + start, end: base + end };
  }
  function selectCells(start, end) {
    term.select(start % term.cols, Math.floor(start / term.cols), end - start);
    reportSelection();
  }
  // Moves the field the keyboard types into (xterm's textarea, or the password field in private input) onto the
  // viewport cell under (x, y), remembering where it was. It stays there after the touch: WebKit's tap and its
  // edit menu still act on it after touchend.
  function parkTextareaAt(x, y) {
    var ta = field;
    if (!ta) return;
    var at = cellAt(x, y);
    var r = screenEl.getBoundingClientRect();
    var saved = { left: ta.style.left, top: ta.style.top, width: ta.style.width, height: ta.style.height };
    ta.style.left = (at.col * r.width) / term.cols + "px";
    ta.style.top = (at.row * r.height) / term.rows + "px";
    ta.style.width = r.width / term.cols + "px";
    ta.style.height = r.height / term.rows + "px";
    parked = { saved: saved, left: ta.style.left, top: ta.style.top };
  }
  // Back where it was, unless it has moved since (xterm's textarea follows the cursor).
  function unparkTextarea() {
    var ta = field;
    if (parked && ta && ta.style.left === parked.left && ta.style.top === parked.top) {
      ta.style.left = parked.saved.left;
      ta.style.top = parked.saved.top;
      ta.style.width = parked.saved.width;
      ta.style.height = parked.saved.height;
    }
    parked = null;
  }
  function focusForMenu() {
    if (!field || document.activeElement === field) return;
    field.setAttribute("inputmode", "none");
    focusField();
  }
  function longPress(x, y) {
    pressTimer = null;
    if (!drag) return;
    var phase = drag.gesture.longPress(drag.selectable);
    if (phase === "menu") focusForMenu();
    if (phase !== "select") return;
    post({ t: "selection-bar-open", x: x, y: y });
    var at = bufferCell(x, y);
    selecting = wordAt(at.col, at.row);
    selectCells(selecting.start, selecting.end);
  }
  function extendSelection(x, y) {
    var at = bufferCell(x, y);
    var index = at.row * term.cols + at.col;
    if (index < selecting.start) selectCells(index, selecting.end);
    else selectCells(selecting.start, Math.max(index + 1, selecting.end));
  }
  container.addEventListener("touchstart", function (e) {
    cancelPress();
    selecting = null;
    unparkTextarea();
    if (e.touches.length !== 1) {
      drag = null;
      return;
    }
    var t = e.touches[0];
    var at = bufferCell(t.clientX, t.clientY);
    var line = term.buffer.active.getLine(at.row);
    var selectable = !!line && !endsWord(line, at.col);
    if (!selectable) parkTextareaAt(t.clientX, t.clientY);
    // A tap while text is selected only clears the selection (RN does that), like any iOS text view.
    drag = { id: t.identifier, lastY: t.clientY, pending: 0, hadSelection: term.hasSelection(), selectable: selectable, gesture: createTouchGesture(t.clientX, t.clientY, TOUCH) };
    pressTimer = setTimeout(function () { longPress(t.clientX, t.clientY); }, TOUCH.longPressMs);
  }, { capture: true, passive: true });
  container.addEventListener("touchmove", function (e) {
    if (!drag) return;
    if (e.touches.length !== 1) {
      cancelPress();
      selecting = null;
      drag = null;
      return;
    }
    var t = findTouch(e.touches, drag.id);
    if (!t) return;
    if (selecting) {
      e.preventDefault();
      e.stopPropagation();
      extendSelection(t.clientX, t.clientY);
      return;
    }
    var phase = drag.gesture.move(t.clientX, t.clientY);
    if (phase !== "hold") cancelPress();
    if (phase !== "scroll") return;
    e.preventDefault();
    e.stopPropagation();
    drag.pending += t.clientY - drag.lastY;
    drag.lastY = t.clientY;
    var stepSize = (screenEl.getBoundingClientRect().height / term.rows) * (wheelToApp() ? WHEEL_ROWS : 1);
    if (!(stepSize > 0)) return;
    var steps = Math.trunc(drag.pending / stepSize);
    if (steps === 0) return;
    drag.pending -= steps * stepSize;
    scrollByTouch(steps, t.clientX, t.clientY);
  }, { capture: true, passive: false });
  // WebKit ends a touch on a page with mouse handlers with a synthetic click (mousedown, mouseup, click) at the
  // touch point, even after a long press. xterm takes that mousedown as a click: it clears the selection, focuses
  // the textarea (raising the keyboard) and reports a mouse press to tmux. So the mouse events that follow a
  // long press (selection or edit menu), or a tap that only clears a selection, are swallowed before xterm sees them.
  // Cancelling touchend does not stop WebKit's edit menu.
  var SWALLOW_MOUSE_MS = 800;
  var swallowMouseUntil = 0;
  function swallowMouse(e) {
    if (Date.now() >= swallowMouseUntil) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  ["mousedown", "mouseup", "click", "dblclick"].forEach(function (type) {
    window.addEventListener(type, swallowMouse, true);
  });
  function endDrag(e) {
    cancelPress();
    var phase = drag !== null ? drag.gesture.phase() : null;
    var scrolled = phase === "scroll";
    var held = phase === "select" || phase === "menu";
    // A long press keeps its selection, and never reaches xterm as a click (which tmux would take as a mouse press).
    if (scrolled || held) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (held || (drag && drag.hadSelection && !scrolled)) swallowMouseUntil = Date.now() + SWALLOW_MOUSE_MS;
    selecting = null;
    drag = null;
  }
  container.addEventListener("touchend", endDrag, { capture: true, passive: false });
  container.addEventListener("touchcancel", endDrag, { capture: true, passive: false });

  // Let WebKit edit real retained text so spelling corrections and QuickType have context.
  // Diff the resulting value, not beforeinput.data: a replacement must erase bytes already sent.
  // xterm must not also handle these edits/composition events or clear the textarea on a timer.
  ${createTerminalTextInput.toString()}
  var input = createTerminalTextInput();
  var composing = false;
  var committedComposition = null;
  var privateInput = false;
  var ctrlInput = false;
  // Private input types into a password field instead of xterm's textarea. iOS gives a secure field a keyboard
  // with no suggestions and no correction, and it reads a field's traits only when the field takes the focus:
  // the same textarea with other attributes keeps offering words built from the password.
  var secret = document.createElement("input");
  secret.type = "password";
  secret.className = "xterm-helper-textarea";
  secret.setAttribute("aria-label", "Terminal input, private");
  secret.setAttribute("autocapitalize", "off");
  secret.setAttribute("autocomplete", "off");
  secret.setAttribute("autocorrect", "off");
  secret.setAttribute("spellcheck", "false");
  // Out of the page while it is not the field: a hold on the cell it was last parked on must reach the textarea.
  secret.style.display = "none";
  if (term.textarea && term.textarea.parentNode) term.textarea.parentNode.appendChild(secret);
  // The field the keyboard types into.
  var field = term.textarea;
  function syncInput() {
    if (field && field.value !== input.value()) field.value = input.value();
  }
  // The shell's line changed by something the keyboard did not type: a key row key, a control key, a paste.
  // The field is NOT rewritten, for two reasons. A correction iOS committed when the key was tapped can still be
  // on its way, and must be read against the text it corrects. And when the field was emptied under a keyboard
  // that is up, right after an autocorrected word, text arrived on the fresh prompt and a latched Ctrl was spent
  // on it instead of the user's key. The model keeps the old text sealed instead.
  function sealInput() {
    input.seal();
    composing = false;
    committedComposition = null;
  }
  // The keyboard starts over too: its own Return key, a keyboard that closed, another field. The field is emptied.
  function freshInput() {
    input.reset();
    composing = false;
    committedComposition = null;
    syncInput();
  }
  // After an edit taken literally: a password field never keeps what was typed; a Ctrl key is not context.
  function endLiteralEdit() {
    if (privateInput) input.reset();
    else if (ctrlInput) input.seal();
  }
  function configureInput() {
    var ta = term.textarea;
    if (!ta) return;
    // A latched Ctrl takes one key, and that key must not be corrected.
    ta.setAttribute("autocorrect", ctrlInput ? "off" : "on");
    ta.setAttribute("autocapitalize", "off");
    ta.setAttribute("autocomplete", "off");
    ta.setAttribute("spellcheck", ctrlInput ? "false" : "true");
    sealInput();
  }
  function focusField() {
    if (field === term.textarea) term.focus();
    else field.focus({ preventScroll: true });
  }
  function setPrivateInput(on) {
    var from = field;
    privateInput = !!on;
    field = privateInput ? secret : term.textarea;
    configureInput();
    if (!from || !field || from === field) return;
    var focused = document.activeElement === from;
    // The keyboard is hidden with inputmode=none on the focused field (see blur()); the other field takes that over.
    if (from.getAttribute("inputmode") === "none") field.setAttribute("inputmode", "none");
    else field.removeAttribute("inputmode");
    from.removeAttribute("inputmode");
    secret.style.display = field === secret ? "" : "none";
    if (field === secret) {
      ["left", "top", "width", "height"].forEach(function (k) { secret.style[k] = from.style[k]; });
    }
    // Another field is another keyboard session; it starts empty.
    freshInput();
    if (focused) focusField();
  }
  function setCtrlInput(on) {
    ctrlInput = !!on;
    configureInput();
  }
  // Typed input for the shell. A latched Ctrl applies to it (the app turns the first character into its control
  // code) and is spent: the page decides which edit that is, because only the page sees edits in the order the
  // keyboard made them. \`plain\` is for bytes that are already a key's own.
  function sendInput(d, plain) {
    if (!d) return;
    if (term.buffer.active.viewportY !== term.buffer.active.baseY) term.scrollToBottom();
    var ctrl = ctrlInput && !plain;
    post({ t: "data", d: d, ctrl: ctrl });
    if (ctrl) setCtrlInput(false);
  }
  // A key row key. Its bytes go out through the page, not straight from the app: a tap outside the keyboard makes
  // iOS commit the correction it had pending, and that edit must reach the shell before the key, not after it
  // ("echo helloabc", ^C left " and" on the next prompt). If the edit arrives after the key instead, it is a
  // rewrite of sealed text and is not sent.
  function sendKey(d) {
    sealInput();
    sendInput(d, true);
  }
  if (field) {
    configureInput();
    freshInput();
    [term.textarea, secret].forEach(function (el) {
      el.addEventListener("focus", function () {
        // xterm focuses its textarea on every click; in private input the password field takes the keyboard back.
        if (el !== field) focusField();
        else syncInput();
      });
      el.addEventListener("blur", function () {
        if (el === field) freshInput();
      });
    });
    container.addEventListener("compositionstart", function (e) {
      if (e.target !== field) return;
      composing = true;
      committedComposition = null;
      e.stopImmediatePropagation();
    }, true);
    container.addEventListener("compositionupdate", function (e) {
      if (e.target === field) e.stopImmediatePropagation();
    }, true);
    container.addEventListener("compositionend", function (e) {
      if (e.target !== field) return;
      e.stopImmediatePropagation();
      composing = false;
      // Some WebKit keyboards emit the same committed value once more after compositionend.
      // Private input resets immediately; remember only this one state to suppress that duplicate.
      committedComposition = field.value;
      sendInput(input.update(field.value, privateInput || ctrlInput).replace(/\\n/g, "\\r"));
      endLiteralEdit();
      syncInput();
    }, true);
    // The native Paste menu may move the caret; a terminal touch puts it back at the end.
    container.addEventListener("touchend", function () {
      if (composing || document.activeElement !== field) return;
      var end = field.value.length;
      if (field.selectionStart !== end || field.selectionEnd !== end) field.setSelectionRange(end, end);
    }, true);
    // A selection in the field means nothing to the user, who sees only the shell's line, yet the next key would
    // replace it: after the edit menu's Select All, Ctrl+u would reach the shell as one Delete. So a selection is
    // collapsed to the end as soon as it appears. selectionchange is dispatched in a task of its own, and the
    // keyboard's corrections and suggestions select the text they replace and replace it within one task, so
    // their selection is gone when it runs. Marked text being composed is the keyboard's and is left alone.
    document.addEventListener("selectionchange", function () {
      if (composing || document.activeElement !== field || field.selectionStart === field.selectionEnd) return;
      var end = field.value.length;
      field.setSelectionRange(end, end);
    });
    // Copy and Cut of a selection in the textarea (the edit menu's, in the moment before it collapses) copy its
    // text without the invisible prefix and leave the field and the shell's line alone. WebKit never copies from
    // a password field, so the private field keeps that refusal; a hardware Cmd+C with no selection in the field
    // stays xterm's, which copies the terminal's selection.
    function copyFieldText(e) {
      var ta = term.textarea;
      if (e.target !== ta || ta.selectionStart === ta.selectionEnd) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      var text = ta.value.slice(ta.selectionStart, ta.selectionEnd).replace(/\\u200b/g, "");
      if (e.clipboardData) e.clipboardData.setData("text/plain", text);
    }
    container.addEventListener("copy", copyFieldText, true);
    container.addEventListener("cut", copyFieldText, true);
    var IME_KEYS = { Backspace: "\\x7f", Enter: "\\r", Tab: "\\t", Escape: "\\x1b" };
    term.attachCustomKeyEventHandler(function (e) {
      if (e.type === "keypress") return false;
      if (e.type === "keydown") committedComposition = null;
      if (e.type !== "keydown" || e.isComposing) return false;
      if (e.ctrlKey || e.metaKey || e.altKey) {
        sealInput();
        return true;
      }
      // Backspace/printable keys edit the textarea natively (including keyCode 229).
      if (e.key === "Backspace" || e.key.length === 1 || e.key === "Unidentified") return false;
      var special = IME_KEYS[e.key];
      if (special) {
        e.preventDefault();
        // Return is the keyboard's own key; Tab and Escape come from a hardware keyboard.
        if (e.key === "Enter") freshInput();
        else sealInput();
        sendInput(special);
        return false;
      }
      sealInput();
      return true; // arrows, Home/End and terminal hardware keys remain xterm's.
    });
    // xterm reads keys from its own textarea only. In the password field, typing and Backspace are native edits,
    // taken from the input event like the textarea's; Return, and a hardware keyboard's Tab, Escape, arrows and
    // Ctrl+letter, are encoded here.
    var ARROW_KEYS = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D" };
    secret.addEventListener("keydown", function (e) {
      if (e.isComposing) return;
      var plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (plain && (e.key === "Backspace" || e.key.length === 1 || e.key === "Unidentified")) return;
      var d = "";
      if (plain && IME_KEYS[e.key]) d = IME_KEYS[e.key];
      else if (plain && ARROW_KEYS[e.key]) d = (term.modes.applicationCursorKeysMode ? "\\x1bO" : "\\x1b[") + ARROW_KEYS[e.key];
      else if (e.ctrlKey && !e.metaKey && !e.altKey && /^[a-z]$/i.test(e.key)) d = String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64);
      if (!d) return;
      e.preventDefault();
      freshInput();
      sendInput(d);
    });
    var pasteBefore = "";
    // Where the replacement about to happen starts, in code points after the sentinel: WebKit selects the text a
    // correction or a tapped suggestion replaces before it asks. -1 when the edit is not a replacement.
    var replacedFrom = -1;
    container.addEventListener("beforeinput", function (e) {
      if (e.target !== field) return;
      e.stopImmediatePropagation();
      replacedFrom = e.inputType === "insertReplacementText"
        ? Array.from(field.value.slice(0, field.selectionStart)).length - 1
        : -1;
      if (e.inputType === "insertFromPaste") {
        if (!e.cancelable) { pasteBefore = field.value; return; }
        e.preventDefault();
        pasteText(pastedText(e));
      } else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
        if (!e.cancelable) return;
        e.preventDefault();
        freshInput();
        sendInput("\\r");
      } else if (!privateInput && !ctrlInput && e.inputType === "insertReplacementText" && e.data === "."
        && e.cancelable && field.selectionStart === field.value.length - 1 && field.selectionEnd === field.value.length
        && field.value.charAt(field.selectionStart) === " ") {
        // Captured shortcut: the trailing space is selected and replaced by ".".
        // Keep the space so the shortcut's following insertText remains a second space.
        e.preventDefault();
        field.setSelectionRange(field.value.length, field.value.length);
      }
    }, true);
    // Capture on the ancestor: xterm installed its textarea input listener during term.open().
    container.addEventListener("input", function (e) {
      if (e.target !== field) return;
      e.stopImmediatePropagation();
      if (e.inputType === "insertFromPaste") {
        var before = pasteBefore;
        var after = field.value;
        var start = 0;
        while (start < before.length && start < after.length && before[start] === after[start]) start++;
        var suffix = 0;
        while (suffix < before.length - start && suffix < after.length - start &&
          before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
        pasteText(pastedText(e) || after.slice(start, after.length - suffix));
        // The field now holds the pasted text, which went to the shell as a paste, not as typing.
        freshInput();
        return;
      }
      if (committedComposition !== null) {
        var duplicateCommit = field.value === committedComposition;
        committedComposition = null;
        if (duplicateCommit) { syncInput(); return; }
      }
      var from = e.inputType === "insertReplacementText" && replacedFrom >= 0 ? replacedFrom : undefined;
      replacedFrom = -1;
      var d = input.update(field.value, privateInput || ctrlInput, from);
      sendInput(d.replace(/\\n/g, "\\r"));
      if (!composing) {
        endLiteralEdit();
        syncInput();
      }
    }, true);
  }

  // Paste. Every route ends in term.paste(), which turns line feeds into CR and wraps the text in
  // bracketed-paste markers when the app asked for them (zsh, vim, OMP), so a multi-line paste waits for Enter:
  // - a \`paste\` event that carries the text (hardware Cmd+V) is taken here, before xterm, which would also
  //   empty the textarea and its sentinel;
  // - iOS's edit-menu Paste can insert the text without it on the event: WebKit then inserts it as
  //   \`insertFromPaste\`, which xterm ignores, so it is taken from beforeinput/input above;
  // - the key row's Paste chip reads the clipboard natively and calls __ompTerm.paste().
  function pastedText(e) {
    return e.data || (e.dataTransfer && e.dataTransfer.getData("text/plain")) || "";
  }
  function pasteText(text) {
    if (!text) return;
    if (term.buffer.active.viewportY !== term.buffer.active.baseY) term.scrollToBottom();
    term.paste(text);
    // xterm emptied its textarea, sentinel included; the pasted text is not typing context either.
    freshInput();
  }
  container.addEventListener("paste", function (e) {
    e.stopImmediatePropagation();
    var text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    if (!text) return;
    e.preventDefault();
    pasteText(text);
  }, true);

  window.__ompTerm = {
    write: function (b64) { term.write(base64ToBytes(b64)); },
    reset: function () { sealInput(); term.reset(); },
    key: sendKey,
    setPrivateInput: setPrivateInput,
    setCtrlInput: setCtrlInput,
    fit: fit,
    focus: function () {
      if (field) {
        // A keyboard that was hidden opens on an empty field: with no keyboard up, emptying it provokes nothing.
        if (field.getAttribute("inputmode") === "none") freshInput();
        field.removeAttribute("inputmode");
      }
      focusField();
    },
    // Hides the keyboard; the field keeps the focus.
    blur: function () {
      if (field && document.activeElement === field) field.setAttribute("inputmode", "none");
      else term.blur();
    },
    paste: pasteText,
    clearSelection: function () {
      term.clearSelection();
      reportSelection();
    },
    // Widens the current selection to its whole rows from the action bar.
    selectLine: function () {
      var p = term.getSelectionPosition();
      if (p) term.selectLines(p.start.y, p.end.y);
      reportSelection();
    },
    // Selects the rows on screen, down to the last one with text (so no trailing blank lines are copied).
    selectVisible: function () {
      var buf = term.buffer.active;
      var top = buf.viewportY;
      var last = top + term.rows - 1;
      while (last > top) {
        var line = buf.getLine(last);
        if (line && line.translateToString(true) !== "") break;
        last--;
      }
      term.selectLines(top, last);
      reportSelection();
    },
    setAutoFit: function (on) { autoFit = !!on; },
    setTheme: function (t) {
      theme = Object.assign({}, theme, t);
      paintPage(theme);
      term.options.theme = xtermTheme(theme);
      term.options.fontSize = theme.fontSize;
      fit();
    }
  };

  if (typeof ResizeObserver === "function") new ResizeObserver(onContainerResize).observe(container);
  else window.addEventListener("resize", onContainerResize);

  try { fitAddon.fit(); } catch (e) { /* container not laid out yet */ }
  post({ t: "ready", cols: term.cols, rows: term.rows });
  reportSize();
})();
`;

function buildHtml() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>${readVendor("xterm.css")}</style>
<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; -webkit-text-size-adjust: 100%; }
/* The page's long press selects terminal text; WebKit's own callout and text selection stay out. */
#terminal { position: absolute; top: 4px; right: 6px; bottom: 4px; left: 6px; -webkit-touch-callout: none; -webkit-user-select: none; }
.xterm .xterm-viewport { overscroll-behavior: contain; }
/* WebKit offers no edit menu (Paste) for a transparent editable element (on the iOS 27 simulator opacity 0.01
   still counts as transparent, 0.02 does not): xterm's textarea gets 0.02, and nothing in it is painted. */
.xterm .xterm-helper-textarea { opacity: 0.02; color: transparent; caret-color: transparent; background: transparent; outline: none; }
/* xterm's stylesheet gives this textarea \`white-space: nowrap\`, under which WebKit treats a space next to another
   as collapsible: it drops one from the value when the next character is typed, and the shell loses a space the
   user typed. \`pre\` keeps every space and still never wraps. */
.xterm .xterm-helper-textarea { white-space: pre; }
</style>
</head>
<body>
<div id="terminal"></div>
<script>${readVendor("xterm.js")}</script>
<script>${readVendor("addon-fit.js")}</script>
<script>${readVendor("addon-unicode-graphemes.js")}</script>
<script>${bridgeScript}</script>
</body>
</html>
`;
}

if (process.argv.includes("--fetch")) fetchVendor();

const html = buildHtml();
writeFileSync(
  outFile,
  `// GENERATED by scripts/ios-vendor-xterm.mjs from src/terminal/vendor/ — do not edit by hand.\n` +
    `// Inlines @xterm/xterm ${XTERM_VERSION}, @xterm/addon-fit ${FIT_VERSION} and @xterm/addon-unicode-graphemes ${GRAPHEMES_VERSION} (MIT, see vendor/LICENSE-*).\n` +
    `/* eslint-disable */\n` +
    `export const XTERM_HTML: string = ${JSON.stringify(html)};\n`,
);
console.log(`wrote ${outFile} (${html.length} chars)`);
