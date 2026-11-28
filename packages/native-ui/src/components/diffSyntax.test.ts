/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { HighlightToken } from "../markdown/highlight";
import { diffLineSegments, isMarkdownPath, languageForPath, planDiffSyntax } from "./diffSyntax";
import { buildDiffRows, parseUnifiedDiff, type DiffRow } from "./ToolDetail/model";

describe("languageForPath", () => {
  test("maps extensions and special file names to bundled grammars", () => {
    expect(languageForPath("apps/ios/src/App.tsx")).toBe("tsx");
    expect(languageForPath("packages/x/index.ts")).toBe("typescript");
    expect(languageForPath("README.md")).toBe("markdown");
    expect(languageForPath("docs/guide.MARKDOWN")).toBe("markdown");
    expect(languageForPath("tools/run.py")).toBe("python");
    expect(languageForPath("scripts/setup.sh")).toBe("bash");
    expect(languageForPath("ci/deploy/Dockerfile")).toBe("docker");
    expect(languageForPath("home/.zshrc")).toBe("bash");
  });

  test("renders plain without a grammar, an extension, or on dotted directories", () => {
    expect(languageForPath("Makefile")).toBeNull();
    expect(languageForPath("notes/todo.cobol")).toBeNull();
    expect(languageForPath("config/.env")).toBeNull();
    expect(languageForPath("a.ts/LICENSE")).toBeNull();
    expect(languageForPath("weird.")).toBeNull();
    expect(languageForPath("src/constructor")).toBeNull();
    expect(languageForPath("src/x.constructor")).toBeNull();
  });

  test("names Markdown documents for the reader's rendered view, including session file URLs", () => {
    expect(languageForPath("docs/page.mdx")).toBe("markdown");
    for (const path of ["README.md", "docs/a.MARKDOWN", "site/x.mdx", "local://agent-run-plan.md", "~/notes/n.md"]) {
      expect(isMarkdownPath(path)).toBe(true);
    }
    for (const path of ["src/md.ts", "notes/md", "a.md/LICENSE", "x.mdown"]) {
      expect(isMarkdownPath(path)).toBe(false);
    }
  });
});

describe("planDiffSyntax", () => {
  const lineRows = (rows: readonly DiffRow[]) =>
    rows.filter((row): row is Extract<DiffRow, { kind: "line" }> => row.kind === "line");

  test("tokenizes old and new sides as contiguous source and maps each row to its side's line", () => {
    const rows = buildDiffRows([
      { path: "src/a.ts", diffs: ["@@ -1,3 +1,3 @@\n const a = `\n-old\n+new\n+more\n tail`;"] },
    ]);
    const plan = planDiffSyntax(rows);
    expect(plan.blocks.map((block) => [block.path, block.language, block.code])).toEqual([
      ["src/a.ts", "typescript", "const a = `\nold\ntail`;"],
      ["src/a.ts", "typescript", "const a = `\nnew\nmore\ntail`;"],
    ]);
    const painted = lineRows(rows).map((row) => {
      const ref = plan.lines.get(row.key)!;
      return `${row.change}:${plan.blocks[ref.block]!.code.split("\n")[ref.line]}`;
    });
    // Every row paints from a line holding its own text; context comes from the new side.
    expect(painted).toEqual(["context:const a = `", "del:old", "add:new", "add:more", "context:tail`;"]);
    expect(plan.lines.get(lineRows(rows)[0]!.key)!.block).toBe(1);
  });

  test("keeps files apart and skips files without a grammar or without a side", () => {
    const rows = buildDiffRows([
      { path: "notes.txt", diffs: ["@@ -1 +1 @@\n-a\n+b"] },
      { path: "new.py", diffs: ["@@ -0,0 +1,2 @@\n+x = 1\n+y = 2"] },
      { path: "gone.sh", diffs: ["@@ -1 +0,0 @@\n-echo hi"] },
    ]);
    const plan = planDiffSyntax(rows);
    expect(plan.blocks.map((block) => [block.path, block.code])).toEqual([
      ["new.py", "x = 1\ny = 2"],
      ["gone.sh", "echo hi"],
    ]);
    const plain = lineRows(rows).filter((row) => row.text === "a" || row.text === "b");
    expect(plain.every((row) => !plan.lines.has(row.key))).toBe(true);
  });

  test("a headerless single-file diff uses the given path", () => {
    const rows = parseUnifiedDiff("@@ -1 +1 @@\n-let a = 1\n+let a = 2");
    expect(planDiffSyntax(rows).blocks).toEqual([]);
    expect(planDiffSyntax(rows, "src/x.js").blocks.map((block) => block.language)).toEqual(["javascript", "javascript"]);
  });
});

describe("diffLineSegments", () => {
  const token = (content: string, color: string | null, fontStyle = 0): HighlightToken => ({ content, color, fontStyle });

  test("cuts syntax tokens at word-diff range edges", () => {
    const text = "const answer = 42;";
    const tokens = [token("const", "#k"), token(" answer ", null), token("=", "#o"), token(" ", null), token("42", "#n"), token(";", null)];
    // "answer = 4" changed: starts mid-token, spans tokens, ends mid-token.
    const segments = diffLineSegments(text, [{ start: 6, end: 16 }], tokens);
    expect(segments.map((s) => [s.text, s.color, s.changed])).toEqual([
      ["const", "#k", false],
      [" ", null, false],
      ["answer ", null, true],
      ["=", "#o", true],
      [" ", null, true],
      ["4", "#n", true],
      ["2", "#n", false],
      [";", null, false],
    ]);
    expect(segments.map((s) => s.text).join("")).toBe(text);
  });

  test("renders plain with word ranges when tokens are missing or don't spell the line", () => {
    const plain = [
      ["ab", null, false],
      ["cd", null, true],
      ["e", null, false],
    ];
    const pick = (text: string, tokens?: HighlightToken[]) =>
      diffLineSegments(text, [{ start: 2, end: 4 }], tokens).map((s) => [s.text, s.color, s.changed]);
    expect(pick("abcde")).toEqual(plain);
    expect(pick("abcde", [token("abcdef", "#x")])).toEqual(plain);
    expect(pick("abcde", [])).toEqual(plain);
  });

  test("keeps font style bits and yields nothing for an empty line", () => {
    expect(diffLineSegments("# t", [], [token("# t", "#h", 2)])).toEqual([
      { text: "# t", color: "#h", fontStyle: 2, changed: false },
    ]);
    expect(diffLineSegments("", [], [])).toEqual([]);
  });
});
