/** Extra reach around a chip for a fingertip, in points. */
export const CHIP_TOUCH_SLOP = 4;

/** A file chip's layout frame in its text block, and its vertical transform (which layout measurement leaves out). */
export interface ChipFrame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly shift: number;
}

/**
 * Whether a touch at (`x`, `y`) in the text block lands on the chip as drawn: the pill, moved by its shift, plus
 * {@link CHIP_TOUCH_SLOP}. A touch on the text line below or above a chip is prose, not the chip (taps 26 pt
 * under a chip that starts a wrapped line opened nothing, by design).
 */
export function chipContains(frame: ChipFrame, x: number, y: number): boolean {
  const top = frame.y + frame.shift;
  return (
    x >= frame.x - CHIP_TOUCH_SLOP &&
    x <= frame.x + frame.width + CHIP_TOUCH_SLOP &&
    y >= top - CHIP_TOUCH_SLOP &&
    y <= top + frame.height + CHIP_TOUCH_SLOP
  );
}
