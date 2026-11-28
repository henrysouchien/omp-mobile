/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { userMessageChunks, userMessagePreview } from "./userMessageText";

describe("userMessagePreview", () => {
  test("keeps empty and short markdown unchanged", () => {
    for (const text of ["", "**hello**\n`world`", "x".repeat(600), Array(8).fill("line").join("\n")]) {
      expect(userMessagePreview(text)).toEqual({ text, collapsed: false });
    }
  });

  test("collapses above either the 600 character or eight raw line limit", () => {
    expect(userMessagePreview("x".repeat(601))).toEqual({ text: "x".repeat(600), collapsed: true });
    expect(userMessagePreview(Array(9).fill("line").join("\n"))).toEqual({
      text: Array(8).fill("line").join("\n"), collapsed: true,
    });
    expect(userMessagePreview("\n".repeat(8))).toEqual({ text: "\n".repeat(7), collapsed: true });
  });

  test("never cuts a surrogate pair or CRLF at a preview boundary", () => {
    expect(userMessagePreview("x".repeat(599) + "😀!").text).toBe("x".repeat(599));
    expect(userMessagePreview("x".repeat(599) + "\r\n!").text).toBe("x".repeat(599));
    expect(userMessagePreview(Array(9).fill("line").join("\r\n")).text).toBe(Array(8).fill("line").join("\r\n"));
  });
});

describe("userMessageChunks", () => {
  test("uses hard character and raw line limits without losing any whitespace", () => {
    const inputs = [
      "", "short", "x".repeat(1200), "x".repeat(1201), "x".repeat(100_000),
      " \t\r\n".repeat(20_000), "\n".repeat(1000), Array(25).fill("line").join("\n"),
      "x".repeat(1199) + "😀" + "y".repeat(1200),
      "x".repeat(1199) + "\r\n" + "y".repeat(1200),
      "😀日本語e\u0301 \t\r\n".repeat(1000),
    ];
    for (const text of inputs) {
      const chunks = userMessageChunks(text);
      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(1200);
        expect(chunk.split("\n").length).toBeLessThanOrEqual(24);
        expect(/^[\uDC00-\uDFFF]/.test(chunk)).toBe(false);
        expect(/[\uD800-\uDBFF]$/.test(chunk)).toBe(false);
        expect(chunk.endsWith("\r")).toBe(false);
      }
    }
  });

  test("retains exact character and line chunk boundaries", () => {
    expect(userMessageChunks("x".repeat(1200) + "y")).toEqual(["x".repeat(1200), "y"]);
    expect(userMessageChunks("\n".repeat(24))).toEqual(["\n".repeat(23), "\n"]);
    expect(userMessageChunks("")).toEqual([]);
  });
});
