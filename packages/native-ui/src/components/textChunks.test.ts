/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { boundedTextEnd, textChunks, TEXT_CHUNK_CHARS, TEXT_CHUNK_LINES } from "./textChunks";

function expectBounded(text: string, boundary: "prose" | "line" | "hard" = "prose") {
  const chunks = textChunks(text, { boundary });
  expect(chunks.join("")).toBe(text);
  for (const chunk of chunks) {
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThanOrEqual(TEXT_CHUNK_CHARS);
    expect(chunk.split("\n").length).toBeLessThanOrEqual(TEXT_CHUNK_LINES);
    expect(/^[\uDC00-\uDFFF]/.test(chunk)).toBe(false);
    expect(/[\uD800-\uDBFF]$/.test(chunk)).toBe(false);
  }
  return chunks;
}

describe("native text chunks", () => {
  test("bounds the 64K assistant paragraph without hiding or changing any text", () => {
    const paragraph = Array.from({ length: 1000 }, (_, i) => `Sentence ${i}: assistant prose stays selectable. `).join("").padEnd(65_536, "x");
    expect(expectBounded(paragraph).length).toBeGreaterThan(50);
    expectBounded("x".repeat(65_536));
    expectBounded("日本語".repeat(22_000));
    expectBounded("\n".repeat(1000));
  });

  test("prefers sentences, then whitespace, without trimming either side", () => {
    expect(textChunks("One sentence. Words continue here", { maxChars: 22 })).toEqual([
      "One sentence. ", "Words continue here",
    ]);
    expect(textChunks("one two three four", { maxChars: 9 })).toEqual(["one two ", "three ", "four"]);
  });

  test("code chunks prefer whole lines and still bound an oversized line", () => {
    const code = "first\nsecond\n" + "x".repeat(3000) + "\nlast\n";
    const chunks = expectBounded(code, "line");
    expect(chunks[0]).toBe("first\nsecond\n");
    expect(chunks.slice(1, -1).every((chunk) => !chunk.includes("\n"))).toBe(true);
    expectBounded(Array.from({ length: 500 }, (_, i) => `line ${i}\r\n`).join(""), "line");
  });

  test("never cuts surrogate pairs, CRLF, accents, emoji joins or regional flags", () => {
    const units = ["😀", "e\u0301", "👩🏽‍💻", "🇯🇵", "\r\n", "क्‍ष"];
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const unit of units) {
      for (const prefix of [1195, 1196, 1197, 1198, 1199]) {
        const text = "x".repeat(prefix) + unit.repeat(1000);
        const boundaries = new Set(Array.from(segmenter.segment(text), (part) => part.index));
        let end = 0;
        for (const chunk of expectBounded(text, "hard")) {
          end += chunk.length;
          if (end < text.length) expect(boundaries.has(end)).toBe(true);
        }
      }
    }
  });

  test("retains preview hard edges and makes progress for an over-budget grapheme", () => {
    expect(boundedTextEnd("x".repeat(599) + "e\u0301!", 0, 600, 8)).toBe(599);
    expect(boundedTextEnd("x".repeat(599) + "\r\n!", 0, 600, 8)).toBe(599);
    expectBounded("a" + "\u0301".repeat(5000), "hard");
    expect(textChunks("")).toEqual([]);
  });
});
