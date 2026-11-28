/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { TEXT_CHUNK_CHARS, TEXT_CHUNK_LINES, textChunks, type TextChunkOptions } from "../components/textChunks";
import { inlineChunks, inlineText, MARKDOWN_TEXT_CHUNK_BUDGETS } from "./inlineChunks";
import type { MarkdownInline } from "./model";

type Variant = "assistant" | "user";

function leaves(runs: readonly MarkdownInline[]): MarkdownInline[] {
  const result: MarkdownInline[] = [];
  for (const run of runs) {
    if ("children" in run) result.push(...leaves(run.children));
    else result.push(run);
  }
  return result;
}

function expectExactChunks(
  runs: readonly MarkdownInline[],
  variant: Variant,
  expected: string,
  options?: TextChunkOptions,
): void {
  const rendered = inlineChunks(runs, variant, options).map((chunk) => inlineText(chunk, variant));
  expect(rendered.join("")).toBe(expected);
  expect(rendered).toEqual(textChunks(expected, options));
  for (const text of rendered) {
    expect(text.length).toBeLessThanOrEqual(options?.maxChars ?? TEXT_CHUNK_CHARS);
    expect(text.split("\n").length).toBeLessThanOrEqual(options?.maxLines ?? TEXT_CHUNK_LINES);
  }
}

describe("inlineChunks", () => {
  test("exports context budgets without changing shared helper defaults", () => {
    expect(MARKDOWN_TEXT_CHUNK_BUDGETS).toEqual({
      prose: { maxChars: 2400, maxLines: 80 },
      narrow: { maxChars: 600, maxLines: 24 },
    });
    expect(TEXT_CHUNK_CHARS).toBe(1200);
    expect(TEXT_CHUNK_LINES).toBe(24);
  });

  test("keeps ordinary 600–2000 character styled and linked prose in one native view", () => {
    for (const length of [600, 601, 1200, 1600, 2000]) {
      const text = "An ordinary selectable paragraph with styled and linked words. ".repeat(40).slice(0, length);
      const runs: readonly MarkdownInline[] = [
        { kind: "text", text: text.slice(0, 100) },
        { kind: "strong", children: [{ kind: "text", text: text.slice(100, 300) }] },
        {
          kind: "link",
          href: "https://example.com/prose",
          title: "Paragraph link",
          children: [{ kind: "emphasis", children: [{ kind: "text", text: text.slice(300) }] }],
        },
      ];
      for (const variant of ["assistant", "user"] as const) {
        const chunks = inlineChunks(runs, variant, MARKDOWN_TEXT_CHUNK_BUDGETS.prose);
        expect(chunks).toHaveLength(1);
        expect(chunks[0]).toBe(runs);
        expect(inlineText(chunks[0]!, variant)).toBe(text);
        expectExactChunks(runs, variant, text, MARKDOWN_TEXT_CHUNK_BUDGETS.prose);
      }
    }
  });

  test("bounds 64K styled linked prose to 2400 characters and 80 lines losslessly", () => {
    const text = "A linked sentence in a giant paragraph. ".repeat(1800).slice(0, 65_536);
    const runs: readonly MarkdownInline[] = [{
      kind: "link",
      href: "https://example.com/giant",
      title: "Giant paragraph",
      children: [{ kind: "strong", children: [{ kind: "text", text }] }],
    }];
    expect(text).toHaveLength(65_536);
    for (const variant of ["assistant", "user"] as const) {
      const chunks = inlineChunks(runs, variant, MARKDOWN_TEXT_CHUNK_BUDGETS.prose);
      expect(chunks.length).toBeGreaterThan(27);
      expectExactChunks(runs, variant, text, MARKDOWN_TEXT_CHUNK_BUDGETS.prose);
      for (const chunk of chunks) {
        expect(chunk[0]).toMatchObject({
          kind: "link",
          href: "https://example.com/giant",
          title: "Giant paragraph",
          children: [{ kind: "strong" }],
        });
      }
    }
  });

  test("bounds many-line prose paragraphs to 80 lines independently of character length", () => {
    const runs: MarkdownInline[] = [];
    for (let i = 0; i < 200; i++) {
      if (i > 0) runs.push({ kind: "hardBreak" });
      runs.push({ kind: "text", text: "line" });
    }
    const text = Array.from({ length: 200 }, () => "line").join("\n");
    expect(text.length).toBeLessThan(MARKDOWN_TEXT_CHUNK_BUDGETS.prose.maxChars);
    for (const variant of ["assistant", "user"] as const) {
      const chunks = inlineChunks(runs, variant, MARKDOWN_TEXT_CHUNK_BUDGETS.prose);
      expect(chunks.length).toBeGreaterThan(1);
      expectExactChunks(runs, variant, text, MARKDOWN_TEXT_CHUNK_BUDGETS.prose);
      expect(chunks.flatMap((chunk) => leaves(chunk)).filter((run) => run.kind === "hardBreak")).toHaveLength(199);
    }
  });

  test("keeps narrow heading and table-style content within 600 characters and 24 lines", () => {
    const fixtures: readonly (readonly MarkdownInline[])[] = [
      [{ kind: "strong", children: [{ kind: "text", text: "A long heading ".repeat(150) }] }],
      [{
        kind: "link",
        href: "https://example.com/cell",
        title: "Table cell",
        children: [{ kind: "text", text: "cell\n".repeat(70) }],
      }],
    ];
    for (const runs of fixtures) {
      for (const variant of ["assistant", "user"] as const) {
        const text = inlineText(runs, variant);
        const chunks = inlineChunks(runs, variant, MARKDOWN_TEXT_CHUNK_BUDGETS.narrow);
        expect(chunks.length).toBeGreaterThan(1);
        expectExactChunks(runs, variant, text, MARKDOWN_TEXT_CHUNK_BUDGETS.narrow);
      }
    }
  });

  test("uses rendered labels, variant breaks and atomic file attachments", () => {
    const runs: readonly MarkdownInline[] = [
      { kind: "text", text: "text" },
      { kind: "softBreak" },
      { kind: "code", text: "code" },
      { kind: "hardBreak" },
      { kind: "image", href: "alt.png", alt: "alt", title: "unused" },
      { kind: "image", href: "title.png", alt: "", title: "title" },
      { kind: "image", href: "empty.png", alt: "", title: null },
      { kind: "file", path: "src/file.ts", label: "file.ts:12", line: 12 },
      { kind: "emphasis", children: [{ kind: "text", text: "end" }] },
    ];
    expect(inlineText(runs, "assistant")).toBe("text code\nalttitleImage\uFFFCend");
    expect(inlineText(runs, "user")).toBe("text\ncode\nalttitleImage\uFFFCend");
  });

  test("reuses short and empty ASTs without mutating metadata", () => {
    const runs: readonly MarkdownInline[] = Object.freeze([
      Object.freeze({ kind: "link", href: "https://example.com", title: "site", children: Object.freeze([]) }),
      Object.freeze({ kind: "text", text: "" }),
    ]);
    expect(inlineChunks(runs, "assistant")).toEqual([runs]);
    expect(inlineChunks(runs, "assistant")[0]).toBe(runs);
    const empty: readonly MarkdownInline[] = [];
    expect(inlineChunks(empty, "user")[0]).toBe(empty);
  });

  test("bounds a giant styled paragraph and preserves every character", () => {
    const text = "A styled sentence. ".repeat(1700);
    const runs: readonly MarkdownInline[] = [
      { kind: "strong", children: [{ kind: "text", text }] },
    ];
    const chunks = inlineChunks(runs, "assistant");
    expect(chunks.length).toBeGreaterThan(20);
    expectExactChunks(runs, "assistant", text);
    for (const chunk of chunks) {
      expect(chunk).toHaveLength(1);
      expect(chunk[0]?.kind).toBe("strong");
      expect(leaves(chunk).every((leaf) => leaf.kind === "text")).toBe(true);
    }
    expect(runs).toEqual([{ kind: "strong", children: [{ kind: "text", text }] }]);
  });

  test("reopens nested links and every enclosing style with their metadata", () => {
    const text = "linked code ".repeat(950);
    const runs: readonly MarkdownInline[] = [{
      kind: "link",
      href: "https://outer.example/path?q=1",
      title: "Outer title",
      children: [{
        kind: "strong",
        children: [{
          kind: "link",
          href: "https://inner.example/#section",
          title: "Inner title",
          children: [{
            kind: "emphasis",
            children: [{ kind: "strikethrough", children: [{ kind: "code", text }] }],
          }],
        }],
      }],
    }];
    expectExactChunks(runs, "assistant", text);
    for (const chunk of inlineChunks(runs, "assistant")) {
      const code = leaves(chunk)[0]!;
      expect(code?.kind).toBe("code");
      expect(chunk).toEqual([{
        kind: "link",
        href: "https://outer.example/path?q=1",
        title: "Outer title",
        children: [{
          kind: "strong",
          children: [{
            kind: "link",
            href: "https://inner.example/#section",
            title: "Inner title",
            children: [{
              kind: "emphasis",
              children: [{ kind: "strikethrough", children: [code] }],
            }],
          }],
        }],
      }]);
    }
  });

  test("retains all break objects and seam newlines for both variants", () => {
    const runs: MarkdownInline[] = [];
    for (let i = 0; i < 80; i++) {
      runs.push(
        { kind: "text", text: `line ${i}` },
        { kind: "softBreak" },
        { kind: "emphasis", children: [{ kind: "hardBreak" }, { kind: "hardBreak" }] },
      );
    }
    for (const variant of ["assistant", "user"] as const) {
      const expected = Array.from({ length: 80 }, (_, i) => `line ${i}${variant === "assistant" ? " " : "\n"}\n\n`).join("");
      expectExactChunks(runs, variant, expected);
      const chunks = inlineChunks(runs, variant);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.slice(0, -1).some((chunk) => inlineText(chunk, variant).endsWith("\n"))).toBe(true);
      const chunkLeaves = chunks.flatMap((chunk) => leaves(chunk));
      expect(chunkLeaves.filter((run) => run.kind === "softBreak")).toHaveLength(80);
      expect(chunkLeaves.filter((run) => run.kind === "hardBreak")).toHaveLength(160);
      for (const run of runs.flatMap((run) => leaves([run]))) {
        if (run.kind === "softBreak" || run.kind === "hardBreak") expect(chunkLeaves.includes(run)).toBe(true);
      }
    }
  });

  test("uses grapheme boundaries across style runs, including split surrogate pairs", () => {
    const graphemes = [
      ["👩", "\u200d", "💻"],
      ["e", "\u0301"],
      ["🇺", "🇸"],
      ["👍", "🏽"],
      ["\ud83d", "\ude00"],
    ];
    for (const parts of graphemes) {
      const prefix = "a".repeat(TEXT_CHUNK_CHARS - 1);
      const suffix = "z".repeat(TEXT_CHUNK_CHARS + 100);
      const runs: MarkdownInline[] = [{ kind: "text", text: prefix }];
      parts.forEach((text, index) => {
        runs.push({ kind: index % 2 === 0 ? "strong" : "emphasis", children: [{ kind: "text", text }] });
      });
      runs.push({ kind: "text", text: suffix });
      const chunks = inlineChunks(runs, "assistant");
      expect(inlineText(chunks[0]!, "assistant")).toBe(prefix);
      expect(inlineText(chunks[1]!, "assistant").startsWith(parts.join(""))).toBe(true);
      expectExactChunks(runs, "assistant", prefix + parts.join("") + suffix);
      expect(leaves(chunks[1]!).slice(0, parts.length)).toEqual(parts.map((text) => ({ kind: "text", text })));
    }
  });

  test("counts giant file labels as one character and preserves chip object identity", () => {
    const file: MarkdownInline = Object.freeze({
      kind: "file",
      path: "src/very-long-file.ts",
      label: "very-long-file.ts".repeat(900),
      line: 42,
      column: 9,
    });
    const runs: readonly MarkdownInline[] = [{
      kind: "strong",
      children: Array.from({ length: TEXT_CHUNK_CHARS + 1 }, () => file),
    }];
    const chunks = inlineChunks(runs, "assistant");
    expect(chunks).toHaveLength(2);
    expectExactChunks(runs, "assistant", "\uFFFC".repeat(TEXT_CHUNK_CHARS + 1));
    const files = chunks.flatMap((chunk) => leaves(chunk));
    expect(files).toHaveLength(TEXT_CHUNK_CHARS + 1);
    expect(files.every((run) => run === file)).toBe(true);
  });

  test("splits image fallback labels without losing image link and title metadata", () => {
    for (const useTitle of [false, true]) {
      const text = "image label ".repeat(500);
      const image: MarkdownInline = {
        kind: "image",
        href: "https://example.com/diagram.png",
        alt: useTitle ? "" : text,
        title: useTitle ? text : "Diagram title",
      };
      const runs = [image];
      expectExactChunks(runs, "assistant", text);
      for (const chunk of inlineChunks(runs, "assistant")) {
        const part = chunk[0];
        expect(part?.kind).toBe("image");
        if (part?.kind !== "image") throw new Error("Expected an image fragment");
        expect(part.href).toBe(image.href);
        expect(part.title).toBe(image.title);
        expect(part.alt).toBe(inlineText(chunk, "assistant"));
      }
      expect(image.alt).toBe(useTitle ? "" : text);
    }
  });

  test("forwards narrower native-view budgets to the shared boundary helper", () => {
    const text = "漢字".repeat(900) + "\nshort\n".repeat(12);
    const runs: readonly MarkdownInline[] = [{ kind: "strong", children: [{ kind: "text", text }] }];
    const options = { maxChars: 600, maxLines: 4, boundary: "line" } as const;
    const rendered = inlineChunks(runs, "assistant", options).map((chunk) => inlineText(chunk, "assistant"));
    expect(rendered).toEqual(textChunks(text, options));
    expect(rendered.join("")).toBe(text);
    for (const chunk of rendered) {
      expect(chunk.length).toBeLessThanOrEqual(600);
      expect(chunk.split("\n").length).toBeLessThanOrEqual(4);
    }
  });
});
