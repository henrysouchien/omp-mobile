// One-finger touches on the terminal page: hold (may become a long-press selection or edit menu), drag, scroll, select.
// This file runs inside the xterm page too: scripts/ios-vendor-xterm.mjs inlines TERMINAL_TOUCH and the
// source of createTouchGesture. Keep createTouchGesture self-contained (no imports or outer references)
// and use erasable types only, so Node can strip them when it loads this file.

/** Touch timing and distances, in CSS px (= pt) and ms. */
export const TERMINAL_TOUCH = {
  /**
   * A press held this long without moving selects the word under it and opens RN's edit bar there; on a
   * blank cell it is left to WebKit's edit menu (Paste) instead.
   */
  longPressMs: 500,
  /** Moving farther than this before the long press fires makes the touch a drag, never a selection. */
  holdSlop: 4,
  /** A drag scrolls once it has moved this far vertically, and more vertically than sideways. */
  scrollSlop: 8,
} as const;

export type TerminalTouchConfig = { readonly holdSlop: number; readonly scrollSlop: number };

/**
 * - `hold`: still since touch-down; the long-press timer may still turn it into `select` or `menu`.
 * - `drag`: moved past the hold slop, not (yet) a vertical scroll. It never selects.
 * - `scroll`: a vertical drag; the page maps it to rows.
 * - `select`: the long press fired on text: the page selects the word and RN's edit bar opens at the press; further
 *   movement extends the selection.
 * - `menu`: the long press fired where there is nothing to select. The press is WebKit's: its edit menu offers
 *   Paste. Further movement neither selects nor scrolls.
 */
export type TouchPhase = "hold" | "drag" | "scroll" | "select" | "menu";

export type TouchGesture = {
  phase(): TouchPhase;
  /** The finger is now at (x, y); returns the resulting phase. */
  move(x: number, y: number): TouchPhase;
  /**
   * The long-press timer fired; `selectable` says whether the touch started on text. A still hold becomes `select`
   * on text and `menu` elsewhere; any other phase is kept. Returns the resulting phase.
   */
  longPress(selectable: boolean): TouchPhase;
};

export function createTouchGesture(startX: number, startY: number, config: TerminalTouchConfig): TouchGesture {
  let phase: TouchPhase = "hold";
  return {
    phase: function () {
      return phase;
    },
    move: function (x: number, y: number) {
      const dx = x - startX;
      const dy = y - startY;
      if (phase === "hold" && Math.hypot(dx, dy) > config.holdSlop) phase = "drag";
      if (phase === "drag" && Math.abs(dy) >= config.scrollSlop && Math.abs(dy) >= Math.abs(dx)) phase = "scroll";
      return phase;
    },
    longPress: function (selectable: boolean) {
      if (phase === "hold") phase = selectable ? "select" : "menu";
      return phase;
    },
  };
}
