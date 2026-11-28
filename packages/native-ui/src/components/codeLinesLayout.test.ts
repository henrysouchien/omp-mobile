/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
  measuredRowOffsets,
  openingScroll,
  revealRowOffset,
  wrappedRowCount,
  wrappedRowOffsets,
} from "./codeLinesLayout";

describe("wrappedRowCount", () => {
  test("breaks at whitespace and lets trailing whitespace hang", () => {
    expect(wrappedRowCount("", 10, 4)).toBe(1);
    expect(wrappedRowCount("aaaa bbbb", 9, 4)).toBe(1);
    expect(wrappedRowCount("aaaa bbbb cccc", 9, 4)).toBe(2);
    expect(wrappedRowCount("aaaa        ", 4, 4)).toBe(1);
    expect(wrappedRowCount("aaaa bbbb", 4, 4)).toBe(2);
  });

  test("breaks after a hyphen, but not inside a negative number", () => {
    expect(wrappedRowCount("well-known", 6, 4)).toBe(2);
    expect(wrappedRowCount("x=-12345", 5, 4)).toBe(2);
    expect(wrappedRowCount("ab -1234", 5, 4)).toBe(2);
  });

  test("moves a word wider than a row to a fresh row and breaks it between characters", () => {
    expect(wrappedRowCount("abcdefghij", 4, 4)).toBe(3);
    expect(wrappedRowCount("ab abcdefghij", 4, 4)).toBe(4);
  });

  test("advances tabs to tab stops and counts wide characters twice", () => {
    expect(wrappedRowCount("\tab", 6, 4)).toBe(1);
    expect(wrappedRowCount("\tab", 5, 4)).toBe(2);
    expect(wrappedRowCount("日本語", 4, 4)).toBe(2);
    expect(wrappedRowCount("e\u0301e\u0301e\u0301e\u0301", 4, 4)).toBe(1);
    expect(wrappedRowCount("😀😀😀", 4, 4)).toBe(2);
  });
});

describe("wrappedRowOffsets", () => {
  test("gives one-row lines the pitch and wrapped lines a line height per row", () => {
    const offsets = wrappedRowOffsets([{ text: "short" }, { text: "aaaa bbbb cccc" }, { text: "" }], 9, 4, 23, 22);
    expect(Array.from(offsets)).toEqual([0, 23, 67, 90]);
  });
});

describe("measuredRowOffsets", () => {
  test("a drawn row's real height moves every row after it and the content end", () => {
    const estimate = wrappedRowOffsets([{ text: "a" }, { text: "aaaa bbbb cccc" }, { text: "b" }], 9, 4, 23, 22);
    // The estimate says 2 visual rows (44pt); the text view drew 4 (88pt).
    expect(Array.from(measuredRowOffsets(estimate, new Map([[1, 88]])))).toEqual([0, 23, 111, 134]);
    expect(measuredRowOffsets(estimate, new Map())).toBe(estimate);
  });
});

describe("revealRowOffset", () => {
  test("bottom-aligns a row that ends below the viewport, the last one with the content's end", () => {
    // Last row 1000–1088 of content 1138 (50pt padding), viewport 600 scrolled to 450: the row is half hidden.
    expect(revealRowOffset(1000, 1138, 450, 600, 1138)).toBe(538);
    expect(revealRowOffset(300, 388, 0, 600, 1138)).toBeNull();
  });

  test("top-aligns a row above the viewport or taller than it, and stays within the content", () => {
    expect(revealRowOffset(100, 144, 300, 600, 2000)).toBe(100);
    expect(revealRowOffset(1000, 1800, 0, 600, 2000)).toBe(1000);
    expect(revealRowOffset(0, 22, 0, 600, 400)).toBeNull();
  });
});

describe("openingScroll", () => {
  const pitch = 22;
  const fixed = (index: number) => index * pitch;

  test("top-aligns the row that puts the target at most 30% down", () => {
    // 210pt lead fits 9 rows above the target.
    expect(openingScroll(49, fixed, 100, 700)).toEqual({ index: 40, offset: 880 });
  });

  test("pulls a target in the last screen back so the last row ends at the bottom", () => {
    // 57 rows (1254pt) in a 748pt viewport, line 40: rows 24–57 show, as after a manual scroll to the end.
    expect(openingScroll(39, fixed, 57, 748)).toEqual({ index: 23, offset: 506 });
    expect(openingScroll(56, fixed, 57, 748)).toEqual({ index: 23, offset: 506 });
  });

  test("opens at the top when the target is in the first screen or the file fits", () => {
    expect(openingScroll(5, fixed, 100, 700)).toBeUndefined();
    expect(openingScroll(10, fixed, 20, 700)).toBeUndefined();
  });

  test("uses variable row offsets", () => {
    // Row 3 is 100pt tall: rows start at 0, 22, 44, 66, 166, 188, …
    const offsets = [0, 22, 44, 66, 166];
    for (let index = 5; index <= 40; index += 1) offsets.push(166 + (index - 4) * pitch);
    const offset = (index: number) => offsets[index]!;
    // Target row 6 (top 210) at most 60pt down: first row with top >= 150 is row 4.
    expect(openingScroll(6, offset, 40, 200)).toEqual({ index: 4, offset: 166 });
    // Clamped end 958 - 200 = 758 falls inside row 30 (top 738).
    expect(openingScroll(39, offset, 40, 200)).toEqual({ index: 30, offset: 758 });
  });
});
