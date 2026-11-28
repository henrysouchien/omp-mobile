/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import type { ToolCallView } from "@omp-mobile/contracts";

import {
  askDetail,
  buildDiffRows,
  buildFileTree,
  parseUnifiedDiff,
  readSelectorLine,
  splitByRanges,
  type DiffRow,
} from "./model";

type AskCall = Extract<ToolCallView, { view: "ask" }>;
const askCall = (extra: Partial<AskCall>): AskCall => ({
  view: "ask",
  toolName: "ask",
  toolCallId: "q1",
  phase: "success",
  args: {
    questions: [
      { id: "deploy", header: "Deploy", question: "Where to deploy?", options: [{ label: "Render" }, { label: "Fly" }] },
      { id: "checks", question: "Which checks?", options: [{ label: "lint" }, { label: "test" }], multi: true },
    ],
  },
  questions: [
    { id: "deploy", question: "Where to deploy?", options: ["Render", "Fly"], selected: ["Render"] },
    { id: "checks", question: "Which checks?", options: ["lint", "test"], multi: true, selected: ["lint"], customInput: "typecheck" },
  ],
  ...extra,
});

describe("readSelectorLine", () => {
  test("opens at a range's first line; tail, mode and malformed selectors name none", () => {
    expect(readSelectorLine("50")).toBe(50);
    expect(readSelectorLine("50-200")).toBe(50);
    expect(readSelectorLine("50+150")).toBe(50);
    expect(readSelectorLine("5-16,960-973")).toBe(5);
    for (const selector of [undefined, "", "-60", "raw", "conflicts", "0", "12abc"]) {
      expect(readSelectorLine(selector)).toBeUndefined();
    }
  });
});

describe("askDetail", () => {
  test("an answered ask lists each question with its answer under OMP's header, not every option", () => {
    const view = askDetail(askCall({}));
    expect(view.outcome).toBeUndefined();
    expect(view.questions).toEqual([
      { key: "deploy", header: "Deploy", question: "Where to deploy?", answer: "Render", timedOut: false, multi: false },
      { key: "checks", question: "Which checks?", answer: "lint, typecheck", timedOut: false, multi: true },
    ]);
  });

  test("a pending ask keeps its options to read; nothing is chosen yet", () => {
    const pending = askDetail(
      askCall({ phase: "running", questions: [{ id: "deploy", question: "Where to deploy?", options: ["Render", "Fly"] }] }),
    );
    expect(pending.questions[0]).toMatchObject({ header: "Deploy", options: ["Render", "Fly"] });
    expect(pending.questions[0]!.answer).toBeUndefined();
  });

  test("a cancel shows OMP's text muted; a real failure shows it as an error", () => {
    const unanswered = [{ id: "deploy", question: "Where to deploy?", options: ["Render", "Fly"] }];
    const cancelled = askDetail(askCall({ phase: "error", isError: true, questions: unanswered, contentText: "Ask tool was cancelled by the user" }));
    expect(cancelled.outcome).toEqual({ tone: "muted", text: "Ask tool was cancelled by the user" });
    expect(cancelled.questions[0]!.options).toBeUndefined();
    const failed = askDetail(askCall({ phase: "error", isError: true, questions: unanswered, contentText: "Ask tool requires interactive mode" }));
    expect(failed.outcome).toEqual({ tone: "danger", text: "Ask tool requires interactive mode" });
  });
});

const lines = (rows: readonly DiffRow[]) =>
  rows.map((row) =>
    row.kind === "line" ? `${row.change}:${row.oldLine ?? "-"}:${row.newLine ?? "-"}:${row.text}` : `${row.kind}`,
  );

describe("parseUnifiedDiff", () => {
  test("numbers old/new lines from each hunk header and skips file headers", () => {
    const rows = parseUnifiedDiff(
      ["--- a/x.ts", "+++ b/x.ts", "@@ -10,3 +10,4 @@ fn", " keep", "-old", "+new", "+extra", " tail", "@@ -40 +41 @@", "-z", "+y"].join("\n"),
    );
    expect(lines(rows)).toEqual([
      "hunk",
      "context:10:10:keep",
      "del:11:-:old",
      "add:-:11:new",
      "add:-:12:extra",
      "context:12:13:tail",
      "hunk",
      "del:40:-:z",
      "add:-:41:y",
    ]);
  });

  test("pairs a change block's deletions with its additions and marks only the changed words", () => {
    const changed = (diff: string) =>
      parseUnifiedDiff(diff)
        .filter((row): row is Extract<DiffRow, { kind: "line" }> => row.kind === "line" && row.change !== "context")
        .map((row) => splitByRanges(row.text, row.ranges).filter((part) => part.changed).map((part) => part.text));
    expect(changed("@@ -1 +1 @@\n-  return foo(bar);\n+  return baz(bar);")).toEqual([["foo"], ["baz"]]);
    expect(changed("@@ -1 +1 @@\n-const total = sum(a, b);\n+const total = sum(a, b, c);")).toEqual([[], [", c"]]);
    const extra = parseUnifiedDiff("@@ -1 +1,2 @@\n-a b\n+a c\n+brand new") as Extract<DiffRow, { kind: "line" }>[];
    expect(extra.at(-1)!.ranges).toEqual([]);
  });

  test("a whole-line rewrite is not word-highlighted on top of the row tint", () => {
    const [, del, add] = parseUnifiedDiff("@@ -1 +1 @@\n-alpha\n+omega") as Extract<DiffRow, { kind: "line" }>[];
    expect(del!.ranges).toEqual([]);
    expect(add!.ranges).toEqual([]);
  });
});

test("buildDiffRows heads each file with its counts and marks an empty move", () => {
  const rows = buildDiffRows([
    { path: "a.ts", diffs: ["@@ -1 +1,2 @@\n-x\n+y\n+z"] },
    { path: "b.ts", sourcePath: "old/b.ts", diffs: [] },
  ]);
  expect(rows[0]).toMatchObject({ kind: "file", path: "a.ts", additions: 2, deletions: 1 });
  const moved = rows.findIndex((row) => row.kind === "file" && row.path === "b.ts");
  expect(rows[moved + 1]).toMatchObject({ kind: "note", text: "Moved without content changes" });
});

test("buildFileTree compresses single-child folders, lists folders first and rolls up counts", () => {
  const tree = buildFileTree([
    { path: "README.md", additions: 1, deletions: 0 },
    { path: "src/ui/components/Row.tsx", additions: 4, deletions: 2 },
    { path: "src/ui/components/Card.tsx", additions: 1, deletions: 1 },
  ]);
  expect(tree.map((node) => `${node.type}:${node.name}:+${node.additions}-${node.deletions}`)).toEqual([
    "dir:src/ui/components:+5-3",
    "file:README.md:+1-0",
  ]);
  const [dir] = tree;
  expect(dir!.type === "dir" && dir!.children.map((node) => node.name)).toEqual(["Card.tsx", "Row.tsx"]);
});
