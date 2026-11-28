/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { CHIP_TOUCH_SLOP, chipContains } from "./chipTouch";

describe("chipContains", () => {
  // Measured on an iPhone 12 Pro simulator from a real transcript: the paragraph
  // "**Still open…** (`agent-effect-authorization…` banner; `fail-closed-local-guards.md:35` Landlock example) …"
  // wraps so the chip starts its third line. Its pill is drawn 73.7–93.7 pt down the text block, 227 pt wide.
  const chip = { x: 0, y: 72, width: 227, height: 20, shift: 1.7 };

  test("a tap on the pill opens it, and the slop reaches past each edge", () => {
    expect(chipContains(chip, 113, 83)).toBe(true);
    expect(chipContains(chip, -CHIP_TOUCH_SLOP, 83)).toBe(true);
    expect(chipContains(chip, 227 + CHIP_TOUCH_SLOP, 83)).toBe(true);
    expect(chipContains(chip, 113, 73.7 - CHIP_TOUCH_SLOP)).toBe(true);
    expect(chipContains(chip, 113, 93.7 + CHIP_TOUCH_SLOP)).toBe(true);
    expect(chipContains(chip, 113, 93.7 + CHIP_TOUCH_SLOP + 0.5)).toBe(false);
    expect(chipContains(chip, 227 + CHIP_TOUCH_SLOP + 0.5, 83)).toBe(false);
  });

  test("the pill is hit where it is drawn, with its shift", () => {
    expect(chipContains(chip, 113, 97)).toBe(true);
    expect(chipContains({ ...chip, shift: 0 }, 113, 97)).toBe(false);
  });

  test("the device pass's taps, on the line under the chip, are prose and open nothing", () => {
    // The clicks at Mirroring window (105, 409) / (110, 410) / (60, 409) landed ≈27 pt under the pill's bottom.
    expect(chipContains(chip, 108, 120)).toBe(false);
    expect(chipContains(chip, 51, 120)).toBe(false);
    // The line above (the code span) is not the chip either.
    expect(chipContains(chip, 108, 55)).toBe(false);
  });
});
