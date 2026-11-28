/** Where an opened line lands: 30% down the viewport (T3 source reader). */
export const TARGET_LINE_POSITION = 0.3;

/** Columns a character takes in a monospace row: 2 for East Asian wide and astral (emoji) symbols, 0 for marks. */
function charColumns(code: number): number {
  if (code >= 0xd800 && code <= 0xdbff) return 2;
  if ((code >= 0x0300 && code <= 0x036f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

/**
 * Visual rows one source line takes when wrapped at `columns` monospace columns, following UIKit's word wrap: a
 * row breaks after whitespace or after a hyphen that is not followed by a digit, trailing whitespace hangs past the
 * edge, and a word wider than a whole row breaks between characters. A tab advances to the next multiple of
 * `tabColumns`.
 */
export function wrappedRowCount(text: string, columns: number, tabColumns: number): number {
  const limit = Math.max(1, columns);
  let rows = 1;
  let column = 0;
  let at = 0;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code === 32 || code === 9) {
      column += code === 9 ? tabColumns - (column % tabColumns) : 1;
      at += 1;
      continue;
    }
    // One word: up to whitespace, or just past a hyphen that may break.
    const start = at;
    let width = 0;
    while (at < text.length) {
      const char = text.charCodeAt(at);
      if (char === 32 || char === 9) break;
      const astral = char >= 0xd800 && char <= 0xdbff;
      width += charColumns(char);
      at += astral ? 2 : 1;
      if (char === 45) {
        const next = text.charCodeAt(at);
        if (!(next >= 48 && next <= 57)) break;
      }
    }
    if (column + width <= limit) {
      column += width;
    } else if (width <= limit) {
      rows += 1;
      column = width;
    } else {
      // Too wide for any row: start it on a fresh row and break between characters.
      if (column > 0) rows += 1;
      column = 0;
      for (let char = start; char < at; ) {
        const code = text.charCodeAt(char);
        const charWidth = charColumns(code);
        if (column + charWidth > limit) {
          rows += 1;
          column = 0;
        }
        column += charWidth;
        char += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
      }
    }
  }
  return rows;
}

/**
 * Top offsets of wrapped source rows, one more than `lines` (the last entry is the content height). A row is at
 * least `pitch` tall and grows by `lineHeight` per wrapped row (`CodeLineRow` with `wrap`).
 */
export function wrappedRowOffsets(
  lines: readonly { readonly text: string }[],
  columns: number,
  tabColumns: number,
  pitch: number,
  lineHeight: number,
): Float64Array {
  const offsets = new Float64Array(lines.length + 1);
  for (let index = 0; index < lines.length; index += 1) {
    const rows = wrappedRowCount(lines[index]!.text, columns, tabColumns);
    offsets[index + 1] = offsets[index]! + Math.max(pitch, rows * lineHeight);
  }
  return offsets;
}

export interface OpeningScroll {
  /** First row on screen (`initialScrollIndex`). */
  readonly index: number;
  /** Mount scroll offset (`contentOffset`). */
  readonly offset: number;
}

/** Largest row index in `[0, rowCount)` whose top is at or above `y`; `rowOffset` must not decrease. */
function rowAtOffset(rowOffset: (index: number) => number, rowCount: number, y: number): number {
  let low = 0;
  let high = rowCount - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (rowOffset(middle) <= y) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * Where a source view opened at row `target` mounts: the first row whose top puts the target at most 30% down
 * the viewport, pulled back so the last row ends at the bottom when the target is in the last screen (UIScrollView
 * does not clamp a mount offset to the content). `rowOffset(rowCount)` is the content height. `undefined` when the
 * view opens at the top.
 */
export function openingScroll(
  target: number,
  rowOffset: (index: number) => number,
  rowCount: number,
  viewportHeight: number,
): OpeningScroll | undefined {
  if (rowCount <= 0) return undefined;
  const wanted = rowOffset(target) - viewportHeight * TARGET_LINE_POSITION;
  let index = rowAtOffset(rowOffset, rowCount, wanted);
  if (rowOffset(index) < wanted) index += 1;
  let offset = rowOffset(index);
  const end = rowOffset(rowCount) - viewportHeight;
  if (offset > end) {
    offset = Math.max(0, end);
    index = rowAtOffset(rowOffset, rowCount, offset);
  }
  return offset > 0 ? { index, offset } : undefined;
}

/**
 * `estimate` (from `wrappedRowOffsets`) with the rows drawn so far at their measured heights: the text view
 * can break a line differently from the column estimate, and rows after it must start where it really ends.
 */
export function measuredRowOffsets(estimate: Float64Array, heights: ReadonlyMap<number, number>): Float64Array {
  if (heights.size === 0) return estimate;
  const offsets = new Float64Array(estimate.length);
  for (let index = 0; index + 1 < estimate.length; index += 1) {
    offsets[index + 1] = offsets[index]! + (heights.get(index) ?? estimate[index + 1]! - estimate[index]!);
  }
  return offsets;
}

/**
 * Scroll offset that shows the row spanning `[top, bottom)` whole in a `viewport`-tall view scrolled to `scrollY`:
 * its bottom at the viewport's bottom when it ends below, its top at the top when it starts above or is
 * taller than the viewport, within `[0, contentHeight - viewport]`. Null when it is already in view.
 */
export function revealRowOffset(
  top: number,
  bottom: number,
  scrollY: number,
  viewport: number,
  contentHeight: number,
): number | null {
  let offset = scrollY;
  if (bottom > scrollY + viewport) offset = bottom - viewport;
  if (top < offset) offset = top;
  offset = Math.max(0, Math.min(offset, contentHeight - viewport));
  return Math.abs(offset - scrollY) < 1 ? null : offset;
}
