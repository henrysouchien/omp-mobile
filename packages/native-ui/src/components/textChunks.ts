export const TEXT_CHUNK_CHARS = 1200;
export const TEXT_CHUNK_LINES = 24;

export interface TextChunkOptions {
  readonly maxChars?: number;
  readonly maxLines?: number;
  readonly boundary?: "prose" | "line" | "hard";
}

const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const GRAPHEME_EXTEND = /[\p{Mark}\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]/u;

/** Hermes versions without Segmenter still keep combining accents, emoji joins and flag pairs together. */
function fallbackGraphemeEnd(text: string, start: number, end: number): number {
  let boundary = start;
  let previous = "";
  let regionalCount = 0;
  for (let offset = start; offset <= end && offset < text.length;) {
    const point = text.codePointAt(offset)!;
    const char = String.fromCodePoint(point);
    const regional = point >= 0x1f1e6 && point <= 0x1f1ff;
    const joined = GRAPHEME_EXTEND.test(char) || char === "\u200d" || previous === "\u200d"
      || (previous === "\r" && char === "\n") || (regional && regionalCount % 2 === 1);
    if (!joined) boundary = offset;
    regionalCount = regional ? regionalCount + 1 : 0;
    previous = char;
    offset += char.length;
  }
  return boundary;
}

function safeEnd(text: string, start: number, end: number, segments: Intl.Segments | null): number {
  if (end >= text.length) return text.length;
  const boundary = segments?.containing(end)?.index ?? fallbackGraphemeEnd(text, start, end);
  if (boundary > start) return boundary;
  // A pathological single grapheme can exceed the entire budget. Keep the native view bounded,
  // but never cut a UTF-16 surrogate pair or CRLF even in that case.
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if ((before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
    || (before === 13 && after === 10)) end--;
  return end > start ? end : Math.min(text.length, start + 2);
}

function budgetEnd(text: string, start: number, chars: number, lines: number): number {
  let end = Math.min(text.length, start + chars);
  let lineCount = 1;
  for (let i = start; i < end; i++) {
    if (text.charCodeAt(i) === 10 && ++lineCount > lines) {
      end = i;
      break;
    }
  }
  return end;
}

/** Shared hard budget for previews and native text chunks; offsets are UTF-16 indices. */
export function boundedTextEnd(text: string, start: number, chars: number, lines: number): number {
  const end = budgetEnd(text, start, chars, lines);
  return safeEnd(text, start, end, segmenter?.segment(text) ?? null);
}

/**
 * Bounded native text payloads, with exact concatenation (including all whitespace).
 * Prefer source lines, then prose sentence/word boundaries; unbroken runs still obey the hard budget.
 */
export function textChunks(text: string, options: TextChunkOptions = {}): string[] {
  const chars = Math.max(2, options.maxChars ?? TEXT_CHUNK_CHARS);
  const lines = Math.max(2, options.maxLines ?? TEXT_CHUNK_LINES);
  const boundary = options.boundary ?? "prose";
  const segments = segmenter?.segment(text) ?? null;
  const chunks: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = budgetEnd(text, start, chars, lines);
    if (end < text.length && boundary !== "hard") {
      const window = text.slice(start, end);
      const newline = window.lastIndexOf("\n");
      if (newline >= 0) end = start + newline + 1;
      else if (boundary === "prose") {
        const floor = Math.floor(window.length / 2);
        let word = -1;
        let sentence = -1;
        for (let i = floor; i < window.length; i++) {
          if (/\s/u.test(window[i]!)) {
            word = i + 1;
            if (/[.!?。！？]/u.test(window[i - 1] ?? "")) sentence = word;
          }
        }
        if (sentence > 0 || word > 0) end = start + (sentence > 0 ? sentence : word);
      }
    }
    end = safeEnd(text, start, end, segments);
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}
