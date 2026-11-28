/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { MarkdownBlock } from "./model";
import {
  fileChipSymbol,
  markdownBlockIndexAtLine,
  markdownBlockIndexForAnchor,
  parseMarkdown,
  parseMarkdownChunked,
  type MarkdownDocument,
} from "./parse";

const POSITION_FIELDS = new Set(["key", "offset", "end"]);

/** Strips keys/offsets so assertions read as structure. */
function shape(blocks: readonly MarkdownBlock[]): unknown {
  return JSON.parse(JSON.stringify(blocks, (field, value) => (POSITION_FIELDS.has(field) ? undefined : value)));
}

const FIXTURE = [
  "# Title with *em*",
  "",
  "Para **bold** _it_ ~~gone~~ `a&b` [site](https://example.com) ![diagram](d.png) a &amp; b\\*",
  "soft line  ",
  "hard line<br>after Array<string>",
  "",
  "- [ ] todo",
  "- [x] done",
  "  1. nested",
  "",
  "3. three",
  "4. four",
  "",
  "> quoted **x**",
  "",
  "---",
  "",
  "| Name | Qty |",
  "|:-----|----:|",
  "| `a`  | 2   |",
  "",
  "```ts title=x.ts",
  "const a = 1;",
  "```",
  "",
  "<details>raw</details>",
].join("\n");

describe("parseMarkdown", () => {
  test("maps every GFM construct to the block model", () => {
    expect(shape(parseMarkdown(FIXTURE).blocks)).toEqual([
      {
        kind: "heading",
        level: 1,
        inlines: [
          { kind: "text", text: "Title with " },
          { kind: "emphasis", children: [{ kind: "text", text: "em" }] },
        ],
      },
      {
        kind: "paragraph",
        inlines: [
          { kind: "text", text: "Para " },
          { kind: "strong", children: [{ kind: "text", text: "bold" }] },
          { kind: "text", text: " " },
          { kind: "emphasis", children: [{ kind: "text", text: "it" }] },
          { kind: "text", text: " " },
          { kind: "strikethrough", children: [{ kind: "text", text: "gone" }] },
          { kind: "text", text: " " },
          { kind: "code", text: "a&b" },
          { kind: "text", text: " " },
          { kind: "link", href: "https://example.com", title: null, children: [{ kind: "text", text: "site" }] },
          { kind: "text", text: " " },
          { kind: "image", href: "d.png", alt: "diagram", title: null },
          { kind: "text", text: " a & b*" },
          { kind: "softBreak" },
          { kind: "text", text: "soft line" },
          { kind: "hardBreak" },
          { kind: "text", text: "hard line" },
          { kind: "hardBreak" },
          { kind: "text", text: "after Array<string>" },
        ],
      },
      {
        kind: "list",
        ordered: false,
        start: 1,
        items: [
          { checked: false, blocks: [{ kind: "paragraph", inlines: [{ kind: "text", text: "todo" }] }] },
          {
            checked: true,
            blocks: [
              { kind: "paragraph", inlines: [{ kind: "text", text: "done" }] },
              {
                kind: "list",
                ordered: true,
                start: 1,
                items: [{ checked: null, blocks: [{ kind: "paragraph", inlines: [{ kind: "text", text: "nested" }] }] }],
              },
            ],
          },
        ],
      },
      {
        kind: "list",
        ordered: true,
        start: 3,
        items: [
          { checked: null, blocks: [{ kind: "paragraph", inlines: [{ kind: "text", text: "three" }] }] },
          { checked: null, blocks: [{ kind: "paragraph", inlines: [{ kind: "text", text: "four" }] }] },
        ],
      },
      {
        kind: "blockquote",
        blocks: [
          {
            kind: "paragraph",
            inlines: [
              { kind: "text", text: "quoted " },
              { kind: "strong", children: [{ kind: "text", text: "x" }] },
            ],
          },
        ],
      },
      { kind: "rule" },
      {
        kind: "table",
        align: ["left", "right"],
        header: [[{ kind: "text", text: "Name" }], [{ kind: "text", text: "Qty" }]],
        rows: [[[{ kind: "code", text: "a" }], [{ kind: "text", text: "2" }]]],
      },
      { kind: "code", language: "ts", code: "const a = 1;", closed: true },
      { kind: "html", text: "<details>raw</details>" },
    ]);
  });

  test("top-level keys are kind@offset into the source and spans tile it", () => {
    const { blocks, source } = parseMarkdown(FIXTURE);
    for (const block of blocks) expect(block.key).toBe(`${block.kind}@${block.offset}`);
    expect(source.slice(blocks[0]!.offset, blocks[0]!.end)).toBe("# Title with *em*");
    expect(blocks[blocks.length - 1]!.end).toBe(source.length);
  });

  test("CRLF sources parse like LF", () => {
    expect(shape(parseMarkdown("a\r\nb\r\n\r\nc").blocks)).toEqual(shape(parseMarkdown("a\nb\n\nc").blocks));
  });

  test("tilde, indented and bare fences", () => {
    expect(shape(parseMarkdown("~~~py\nx\n~~~\n\n    indented\n\n```\nplain\n```").blocks)).toEqual([
      { kind: "code", language: "py", code: "x", closed: true },
      { kind: "code", language: null, code: "indented", closed: true },
      { kind: "code", language: null, code: "plain", closed: true },
    ]);
  });

  test("a shorter fence does not close a longer one", () => {
    expect(shape(parseMarkdown("````md\n```\ninner\n```\n````").blocks)).toEqual([
      { kind: "code", language: "md", code: "```\ninner\n```", closed: true },
    ]);
  });

  test("reference links resolve even when the definition streams in after the use", () => {
    const early = parseMarkdown("See [docs][d].\n\nMore");
    expect(shape(early.blocks.slice(0, 1))).toEqual([
      { kind: "paragraph", inlines: [{ kind: "text", text: "See [docs][d]." }] },
    ]);
    const late = parseMarkdown("See [docs][d].\n\nMore\n\n[d]: https://d.dev", early);
    const first = late.blocks[0]!;
    expect(first.kind === "paragraph" && first.inlines[1]).toEqual({
      kind: "link",
      href: "https://d.dev",
      title: null,
      children: [{ kind: "text", text: "docs" }],
    });
  });

  test("path links and path-shaped inline code become file chips; URLs, prose and bare names do not", () => {
    const inlinesOf = (source: string) => {
      const block = parseMarkdown(source).blocks[0]!;
      return block.kind === "paragraph" ? block.inlines : [];
    };
    const file = (path: string, label: string, line?: number, column?: number) => ({
      kind: "file" as const,
      path,
      label,
      ...(line === undefined ? null : { line }),
      ...(column === undefined ? null : { column }),
    });
    expect(inlinesOf("[the docs](docs/PROTOCOL.md)")).toEqual([file("docs/PROTOCOL.md", "PROTOCOL.md")]);
    expect(inlinesOf("[x](file.ts#L12)")).toEqual([file("file.ts", "file.ts:12", 12)]);
    expect(inlinesOf("[x](file.ts#L7C3)")).toEqual([file("file.ts", "file.ts:7:3", 7, 3)]);
    expect(inlinesOf("`src/app/index.ts:40:2`")).toEqual([file("src/app/index.ts", "index.ts:40:2", 40, 2)]);
    expect(inlinesOf("`./scripts/run`")).toEqual([file("./scripts/run", "run")]);
    // A harness's session-scoped file URL stays a chip; the host decides whether it resolves.
    expect(inlinesOf("`local://agent-run-plan.md`")).toEqual([file("local://agent-run-plan.md", "agent-run-plan.md")]);
    expect(inlinesOf("[plan](local://p/plan.md:9)")).toEqual([file("local://p/plan.md", "plan.md:9", 9)]);
    expect(inlinesOf("`agent://Worker`")).toEqual([{ kind: "code", text: "agent://Worker" }]);
    for (const code of ["README.md", "ls -la", "apps/ios", "example.com/a.ts", "a/b.ts c"]) {
      expect(inlinesOf(`\`${code}\``)).toEqual([{ kind: "code", text: code }]);
    }
    expect(inlinesOf("[site](https://github.com/x/y.ts)")[0]).toMatchObject({ kind: "link" });
    expect(inlinesOf("[mail](mailto:a@b.co)")[0]).toMatchObject({ kind: "link" });
    expect(inlinesOf("[route](/chat/settings)")[0]).toMatchObject({ kind: "link" });
  });

  test("a `name.md:line` code span mid-sentence after another code span is one chip with its line", () => {
    // A real transcript, verbatim; the chip opens the reader at line 35 of the bare name, relative to the cwd.
    const source =
      "**Still open for your call, low urgency:** nothing blocks. The two residual one-sentence edits " +
      "(`agent-effect-authorization…` banner; `fail-closed-local-guards.md:35` Landlock example) go to whoever " +
      "next holds those files.";
    const block = parseMarkdown(source).blocks[0]!;
    expect(block.kind === "paragraph" && block.inlines.slice(2, 5)).toEqual([
      { kind: "code", text: "agent-effect-authorization…" },
      { kind: "text", text: " banner; " },
      { kind: "file", path: "fail-closed-local-guards.md", label: "fail-closed-local-guards.md:35", line: 35 },
    ]);
  });

  test("a source line maps to the block whose span holds it", () => {
    const document = parseMarkdown("# One\n\npara\nmore\n\n\n- item\n");
    expect(document.blocks.map((block) => block.kind)).toEqual(["heading", "paragraph", "list"]);
    expect(markdownBlockIndexAtLine(document, 1)).toBe(0);
    expect(markdownBlockIndexAtLine(document, 4)).toBe(1);
    // The blank lines between blocks belong to the block above.
    expect(markdownBlockIndexAtLine(document, 6)).toBe(1);
    expect(markdownBlockIndexAtLine(document, 7)).toBe(2);
    expect(markdownBlockIndexAtLine(document, 99)).toBe(2);
    expect(markdownBlockIndexAtLine(parseMarkdown(""), 1)).toBe(-1);
  });

  test("an in-document anchor finds its heading by GitHub slug, repeats numbered", () => {
    const document = parseMarkdown("# Read me\n\n## The `files.read` route!\n\ntext\n\n## Read me\n\n### Read me");
    expect(markdownBlockIndexForAnchor(document, "#read-me")).toBe(0);
    expect(markdownBlockIndexForAnchor(document, "#the-filesread-route")).toBe(1);
    expect(markdownBlockIndexForAnchor(document, "#read-me-1")).toBe(3);
    expect(markdownBlockIndexForAnchor(document, "#Read-Me-2")).toBe(4);
    expect(markdownBlockIndexForAnchor(document, "#missing")).toBe(-1);
  });
});

describe("fileChipSymbol", () => {
  test("picks a per-type symbol by basename, then the longest known extension, else a plain document", () => {
    expect(fileChipSymbol("docs/PLAN.md")).toBe("doc.richtext");
    expect(fileChipSymbol("src/app.test.ts")).toBe("chevron.left.forwardslash.chevron.right");
    expect(fileChipSymbol("deploy/Dockerfile")).toBe("shippingbox");
    expect(fileChipSymbol("./.env")).toBe("gearshape");
    expect(fileChipSymbol("~/.ssh/known_hosts")).toBe("doc");
    expect(fileChipSymbol("big.LOG")).toBe("doc.plaintext");
    expect(fileChipSymbol("archive.tar.gz")).toBe("archivebox");
  });
});

describe("parseMarkdownChunked", () => {
  const LONG = [
    "# Plan",
    "",
    "Intro with a [ref link][spec] defined at the end.",
    "",
    "```ts",
    "const a = 1;",
    "",
    "",
    "const b = 2;",
    "```",
    "",
    "| a | b |",
    "| - | - |",
    "| 1 | 2 |",
    "",
    "- loose item one",
    "",
    "- loose item two",
    "",
    "  continued paragraph",
    "",
    "1. first",
    "",
    "2. second",
    "",
    "    indented code",
    "",
    "    still code",
    "",
    "<!-- a comment",
    "",
    "spanning a blank line -->",
    "",
    "~~~",
    "tilde fence",
    "",
    "```",
    "~~~",
    "",
    "> quote",
    "",
    "Closing [ref link][spec].",
    "",
    "[spec]: https://example.com/spec",
    "",
  ].join("\n");
  const positions = (document: MarkdownDocument) => document.blocks.map(({ key, offset, end }) => [key, offset, end]);

  test("matches a whole-document parse in block kinds, offsets and content at any chunk size", () => {
    const full = parseMarkdown(LONG);
    for (const chunkLines of [1, 2, 3, 5, 80]) {
      const chunked = parseMarkdownChunked(LONG, { chunkLines });
      expect(positions(chunked)).toEqual(positions(full));
      expect(shape(chunked.blocks)).toEqual(shape(full.blocks));
    }
    // A reference defined in a later chunk still resolves in an earlier one.
    const intro = parseMarkdownChunked(LONG, { chunkLines: 1 }).blocks[1]!;
    expect(intro.kind === "paragraph" && intro.inlines[1]).toMatchObject({ kind: "link", href: "https://example.com/spec" });
  });

  test("never cuts inside a fence, even one full of blank lines", () => {
    const body = Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? `line ${index}` : "")).join("\n");
    const source = `Intro\n\n\`\`\`\`md\n${body}\n\n\`\`\`\nnot a closer\n\`\`\`\`\n\nAfter\n`;
    const blocks = parseMarkdownChunked(source, { chunkLines: 1 }).blocks;
    expect(blocks.map((block) => block.kind)).toEqual(["paragraph", "code", "paragraph"]);
    const fence = blocks[1]!;
    expect(fence.kind === "code" && fence.closed && fence.code).toBe(`${body}\n\n\`\`\`\nnot a closer`);
  });
});

describe("streaming", () => {
  const PREFIX = "Intro paragraph.\n\n- one\n- two\n\n";

  test("an unclosed fence stays open, then closes without remounting earlier blocks", () => {
    const partial = parseMarkdown(`${PREFIX}\`\`\`ts\nconst a = 1;\nconst b`);
    expect(shape(partial.blocks.slice(-1))).toEqual([
      { kind: "code", language: "ts", code: "const a = 1;\nconst b", closed: false },
    ]);

    const fenceOnly = parseMarkdown(`${PREFIX}\`\`\`ts`, undefined);
    expect(shape(fenceOnly.blocks.slice(-1))).toEqual([{ kind: "code", language: "ts", code: "", closed: false }]);

    const shortCloser = parseMarkdown(`${PREFIX}\`\`\`ts\nx\n\`\``);
    expect(shape(shortCloser.blocks.slice(-1))).toEqual([
      { kind: "code", language: "ts", code: "x\n``", closed: false },
    ]);

    const full = parseMarkdown(`${PREFIX}\`\`\`ts\nconst a = 1;\nconst b = 2;\n\`\`\`\n\nDone.`, partial);
    expect(full.blocks.map((block) => block.key)).toEqual(["paragraph@0", "list@18", "code@31", "paragraph@68"]);
    expect(shape(full.blocks.slice(2))).toEqual([
      { kind: "code", language: "ts", code: "const a = 1;\nconst b = 2;", closed: true },
      { kind: "paragraph", inlines: [{ kind: "text", text: "Done." }] },
    ]);
    // Unchanged leading blocks are the same objects, so memoized views skip re-render.
    expect(full.blocks[0]).toBe(partial.blocks[0]!);
    expect(full.blocks[1]).toBe(partial.blocks[1]!);
  });

  test("incremental parse matches a full parse at every split point", () => {
    let previous: MarkdownDocument | undefined;
    for (let end = 1; end <= FIXTURE.length; end += 7) {
      const incremental = parseMarkdown(FIXTURE.slice(0, end), previous);
      expect(shape(incremental.blocks)).toEqual(shape(parseMarkdown(FIXTURE.slice(0, end)).blocks));
      previous = incremental;
    }
    expect(shape(parseMarkdown(FIXTURE, previous).blocks)).toEqual(shape(parseMarkdown(FIXTURE).blocks));
  });

  test("setext underline turns the trailing paragraph into a heading with a new key", () => {
    const before = parseMarkdown("Lead\n\nTitle");
    const after = parseMarkdown("Lead\n\nTitle\n---", before);
    expect(after.blocks[0]).toBe(before.blocks[0]!);
    expect(after.blocks[1]!.key).toBe("heading@6");
  });

  test("a non-append edit falls back to a full parse", () => {
    const before = parseMarkdown("one\n\ntwo");
    const after = parseMarkdown("ONE\n\ntwo", before);
    expect(after.blocks[0]).not.toBe(before.blocks[0]!);
    expect(after.blocks[1]).toBe(before.blocks[1]!);
  });
});
