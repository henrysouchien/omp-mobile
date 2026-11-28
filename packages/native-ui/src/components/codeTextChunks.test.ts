/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { HighlightedCode } from "../markdown/highlight";
import { codeTextChunks, type CodeTextRows } from "./codeTextChunks";
import { TEXT_CHUNK_CHARS, TEXT_CHUNK_LINES } from "./textChunks";

const source = (rows: CodeTextRows) => rows.flat().map((chunk) => chunk.source).join("");
const displayed = (rows: CodeTextRows) => rows.map((row) => row.map((chunk) => chunk.text).join("")).join("\n");

function expectBounded(rows: CodeTextRows) {
  for (const chunk of rows.flat()) {
    expect(chunk.source.length).toBeLessThanOrEqual(TEXT_CHUNK_CHARS);
    expect(chunk.text.split("\n").length).toBeLessThanOrEqual(TEXT_CHUNK_LINES);
    if (chunk.tokens) expect(chunk.tokens.map((token) => token.content).join("")).toBe(chunk.text);
  }
}

describe("codeTextChunks", () => {
  test("bounds plain and streaming code without adding blank lines between native text views", () => {
    const code = `${Array.from({ length: 100 }, (_, index) => (index % 7 === 0 ? "" : `const value${index} = ${index};`)).join("\n")}\n`;
    const rows = codeTextChunks(code, null);
    expect(rows.length).toBeGreaterThan(1);
    expect(source(rows)).toBe(code);
    expect(displayed(rows)).toBe(code);
    expect(rows.flat().every((chunk) => chunk.tokens === null)).toBe(true);
    expectBounded(rows);
  });

  test("keeps forced long-line fragments on the same horizontal row and restarts following lines at the left", () => {
    const longLine = "0123456789".repeat(400);
    const code = `before\n${longLine}\nafter\nlast`;
    const rows = codeTextChunks(code, null);
    const continued = rows.find((row) => row.length > 1)!;
    expect(continued).toBeDefined();
    expect(continued.map((chunk) => chunk.text).join("")).toBe(longLine);
    expect(rows.at(-1)!.map((chunk) => chunk.text).join("")).toBe("after\nlast");
    expect(source(rows)).toBe(code);
    expect(displayed(rows)).toBe(code);
    expectBounded(rows);
  });

  test("partitions a whole-fence highlighted token across multiple character budgets without losing its styles", () => {
    const content = "e\u0301👩🏽‍💻".repeat(700);
    const styled = { content, color: "#123456", fontStyle: 3 };
    const rows = codeTextChunks(content, [[styled]]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.length).toBeGreaterThan(1);
    expect(source(rows)).toBe(content);
    expect(displayed(rows)).toBe(content);
    expect(
      rows.flat().flatMap((chunk) => chunk.tokens!).every((token) =>
        token.color === styled.color && token.fontStyle === styled.fontStyle),
    ).toBe(true);
    expectBounded(rows);
  });

  test("carries multiline highlighted contents through row seams, empty lines, and trailing newlines", () => {
    const line = "/* comment text */";
    const code = `${[line, ...Array.from({ length: 90 }, (_, index) => (index % 5 === 0 ? "" : line)), ""].join("\n")}`;
    const lines: HighlightedCode = code.split("\n").map((content) => [
      { content: content.slice(0, 3), color: "#aa5500", fontStyle: 1 },
      { content: content.slice(3), color: "#0055aa", fontStyle: 2 },
    ]);
    const rows = codeTextChunks(code, lines);
    expect(source(rows)).toBe(code);
    expect(displayed(rows)).toBe(code);
    expectBounded(rows);
    expect(
      rows.flat().flatMap((chunk) => chunk.tokens!).filter((token) => token.content.includes("comment"))
        .every((token) => token.color === "#0055aa" && token.fontStyle === 2),
    ).toBe(true);
  });

  test("does not leave a carriage return at CRLF row seams", () => {
    const code = "value\r\n".repeat(100);
    const rows = codeTextChunks(code, null);
    expect(source(rows)).toBe(code);
    for (const row of rows.slice(0, -1)) expect(row.at(-1)!.text.endsWith("\r")).toBe(false);
    expectBounded(rows);
  });
});
