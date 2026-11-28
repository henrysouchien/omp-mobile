import type { HighlightedCode, HighlightToken } from "../markdown/highlight";
import { textChunks } from "./textChunks";

export interface CodeTextChunk {
  /** Exact source, including the newline replaced by a row boundary when displayed. */
  readonly source: string;
  readonly text: string;
  readonly tokens: readonly HighlightToken[] | null;
}

export type CodeTextRows = readonly (readonly CodeTextChunk[])[];

/**
 * Bounded native text views, grouped into rows. A very long source line continues horizontally;
 * subsequent source lines start back at the left edge rather than below its final fragment.
 */
export function codeTextChunks(code: string, lines: HighlightedCode | null): CodeTextRows {
  const sourceRows: string[][] = [];
  let row: string[] = [];
  for (const chunk of textChunks(code, { boundary: "line" })) {
    const newline = chunk.indexOf("\n");
    if (row.length > 0 && newline >= 0) {
      row.push(chunk.slice(0, newline + 1));
      sourceRows.push(row);
      row = [];
      const rest = chunk.slice(newline + 1);
      if (rest) row.push(rest);
    } else {
      row.push(chunk);
    }
    if (row.at(-1)?.endsWith("\n")) {
      sourceRows.push(row);
      row = [];
    }
  }
  if (row.length > 0) sourceRows.push(row);

  const tokens = lines ? sourceTokens(lines) : null;
  let current = tokens?.next().value;
  let tokenOffset = 0;
  return sourceRows.map((sourceRow, rowIndex) =>
    sourceRow.map((source, chunkIndex) => {
      // Adjacent rows already supply this line break. Keeping it in the text view adds a blank line.
      const trimNewline = rowIndex < sourceRows.length - 1 && chunkIndex === sourceRow.length - 1;
      const text = trimNewline ? source.slice(0, source.endsWith("\r\n") ? -2 : -1) : source;
      const runs: HighlightToken[] | null = tokens ? [] : null;
      if (tokens) {
        let consumed = 0;
        while (current && consumed < source.length) {
          const length = Math.min(current.content.length - tokenOffset, source.length - consumed);
          const visibleLength = Math.min(length, Math.max(0, text.length - consumed));
          if (visibleLength > 0) {
            runs!.push(
              tokenOffset === 0 && visibleLength === current.content.length
                ? current
                : { ...current, content: current.content.slice(tokenOffset, tokenOffset + visibleLength) },
            );
          }
          consumed += length;
          tokenOffset += length;
          if (tokenOffset === current.content.length) {
            current = tokens.next().value;
            tokenOffset = 0;
          }
        }
      }
      return { source, text, tokens: runs };
    }),
  );
}

/** Keep whole-fence grammar state; only partition the resulting token contents for native views. */
function* sourceTokens(lines: HighlightedCode): Generator<HighlightToken, undefined, undefined> {
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    yield* lines[lineIndex]!;
    if (lineIndex < lines.length - 1) yield { content: "\n", color: null, fontStyle: 0 };
  }
}
