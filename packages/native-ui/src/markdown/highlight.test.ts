/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import {
  highlightCode,
  highlightCodeProgressive,
  peekHighlightedCode,
  resolveHighlightLanguage,
  type HighlightedCode,
} from "./highlight";

const text = (lines: HighlightedCode) => lines.map((line) => line.map((token) => token.content).join(""));

describe("highlightCode", () => {
  // First in the file, so no fence grammar has been loaded by another test yet.
  test("Markdown source colors fenced code in its own grammar on the first highlight", async () => {
    const code = ["# Plan", "", "```ts", "const answer: number = 42;", "```", "", "~~~ rust", "fn main() {}", "~~~"].join("\n");
    const lines = await highlightCode(code, "md", "light");
    expect(text(lines!)).toEqual(code.split("\n"));
    const colorOf = (line: number, content: string) => lines![line]!.find((token) => token.content.includes(content))?.color;
    expect(colorOf(3, "const")).toMatch(/^#[0-9a-f]{6}/i);
    expect(colorOf(3, "const")).not.toBe(colorOf(3, "answer"));
    expect(colorOf(7, "fn")).not.toBe(colorOf(7, "main"));
  });

  test("resolves aliases and rejects languages without a bundled grammar", () => {
    expect(resolveHighlightLanguage("TS")).toBe("typescript");
    expect(resolveHighlightLanguage("sh")).toBe("bash");
    expect(resolveHighlightLanguage("brainfuck")).toBeNull();
    expect(resolveHighlightLanguage(null)).toBeNull();
  });

  test("tokenizes per line with theme colors, then serves the cache synchronously", async () => {
    const code = "const answer: number = 42;\n// done";
    expect(peekHighlightedCode(code, "ts", "dark")).toBeUndefined();
    const lines = await highlightCode(code, "ts", "dark");
    expect(lines).not.toBeNull();
    expect(lines!.map((line) => line.map((token) => token.content).join(""))).toEqual(code.split("\n"));
    const keyword = lines![0]!.find((token) => token.content === "const");
    expect(keyword?.color).toMatch(/^#[0-9a-f]{6}/i);
    // The comment line is italic-free but colored differently from the keyword.
    expect(lines![1]![0]!.color).not.toBe(keyword?.color);
    expect(peekHighlightedCode(code, "typescript", "dark")).toBe(lines!);
    // Light and dark are separate entries with different palettes.
    const light = await highlightCode(code, "ts", "light");
    expect(light![0]!.find((token) => token.content === "const")?.color).not.toBe(keyword?.color);
  });

  test("unsupported language settles as plain without tokenizing", async () => {
    expect(peekHighlightedCode("x", "cobol-9000", "light")).toBeNull();
    expect(await highlightCode("x", "cobol-9000", "light")).toBeNull();
  });

  test("maxChars lifts the default size limit for one call", async () => {
    const big = `${"const x = 1;\n".repeat(8_000)}// end`;
    expect(big.length).toBeGreaterThan(100_000);
    expect(peekHighlightedCode(big, "ts", "dark")).toBeNull();
    expect(await highlightCode(big, "ts", "dark")).toBeNull();
    expect(peekHighlightedCode(big, "ts", "dark", { maxChars: 50 })).toBeNull();
    const lines = await highlightCode(big, "ts", "dark", { maxChars: 1 << 20 });
    expect(lines).toHaveLength(8_001);
    // The cache entry is shared; only the limit differs per call.
    expect(peekHighlightedCode(big, "ts", "dark", { maxChars: 1 << 20 })).toBe(lines!);
  });
});

describe("highlightCodeProgressive", () => {
  test("delivers growing prefixes top-down that end at every line, then serves the cache at once", async () => {
    const code = Array.from({ length: 500 }, (_, index) => `let v${index} = ${index};`).join("\n");
    const deliveries: HighlightedCode[] = [];
    const progress = highlightCodeProgressive(code, "ts", "light", (lines) => deliveries.push(lines));
    const done = await progress.done;
    expect(deliveries.length).toBeGreaterThan(1);
    deliveries.reduce((previous, lines) => {
      expect(lines.length).toBeGreaterThan(previous);
      return lines.length;
    }, 0);
    expect(text(deliveries.at(-1)!)).toEqual(code.split("\n"));
    expect(text(done!)).toEqual(code.split("\n"));

    const replay: HighlightedCode[] = [];
    highlightCodeProgressive(code, "ts", "light", (lines) => replay.push(lines));
    expect(replay).toEqual([done!]);
  });

  test("a block comment spanning a batch boundary keeps its comment color past the boundary", async () => {
    const code = ["/*", ...Array.from({ length: 300 }, (_, index) => `inside ${index} const`), "*/", "const after = 1;"].join(
      "\n",
    );
    const lines = await highlightCode(code, "ts", "dark", { maxChars: 1 << 20 });
    const commentColor = lines![1]![0]!.color;
    expect(lines![250]!.map((token) => token.color)).toEqual([commentColor]);
    expect(lines!.at(-1)!.find((token) => token.content === "const")?.color).not.toBe(commentColor);
  });

  test("cancelling the only listener stops the job without caching a partial result", async () => {
    const code = Array.from({ length: 2_000 }, (_, index) => `x${index} = ${index}`).join("\n");
    let delivered = 0;
    const progress = highlightCodeProgressive(code, "python", "dark", () => {
      delivered += 1;
      progress.cancel();
    });
    expect(await progress.done).toBeNull();
    expect(delivered).toBe(1);
    expect(peekHighlightedCode(code, "python", "dark")).toBeUndefined();
  });
});
