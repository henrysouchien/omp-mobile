/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { createTouchGesture, TERMINAL_TOUCH } from "./touchGesture";

const { holdSlop, scrollSlop } = TERMINAL_TOUCH;

describe("createTouchGesture", () => {
  test("a still press on text selects when the long-press timer fires", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    expect(touch.move(100 + holdSlop, 100)).toBe("hold");
    expect(touch.longPress(true)).toBe("select");
    expect(touch.phase()).toBe("select");
  });

  test("a still press where there is nothing to select leaves the press to the edit menu", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    expect(touch.longPress(false)).toBe("menu");
    expect(touch.phase()).toBe("menu");
  });

  test("moving past the hold slop before the timer never selects or opens the menu, even without reaching a scroll", () => {
    for (const selectable of [true, false]) {
      const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
      expect(touch.move(100, 100 + holdSlop + 1)).toBe("drag");
      // A slow drag: the finger crawls back toward the start before the timer fires.
      expect(touch.move(100, 101)).toBe("drag");
      expect(touch.longPress(selectable)).toBe("drag");
      expect(touch.phase()).toBe("drag");
    }
  });

  test("a vertical drag becomes a scroll at the scroll slop and stays one", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    expect(touch.move(100, 100 + scrollSlop - 1)).toBe("drag");
    expect(touch.move(100, 100 + scrollSlop)).toBe("scroll");
    expect(touch.longPress(false)).toBe("scroll");
    expect(touch.move(100, 100)).toBe("scroll");
  });

  test("one large first move goes straight from hold to scroll", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    expect(touch.move(100, 40)).toBe("scroll");
  });

  test("a mostly sideways drag does not scroll", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    expect(touch.move(100 + scrollSlop * 3, 100 + scrollSlop * 2)).toBe("drag");
  });

  test("movement after the selection started keeps it a selection", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    touch.longPress(true);
    expect(touch.move(100, 300)).toBe("select");
    expect(touch.longPress(false)).toBe("select");
  });

  test("movement after the edit-menu press neither selects nor scrolls", () => {
    const touch = createTouchGesture(100, 100, TERMINAL_TOUCH);
    touch.longPress(false);
    expect(touch.move(100, 300)).toBe("menu");
    expect(touch.longPress(true)).toBe("menu");
  });
});
