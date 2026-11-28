import { describe, expect, test } from "bun:test";

import { inputAssistOff } from "./composerInput";

const at = (offset: number) => ({ start: offset, end: offset });

describe("inputAssistOff", () => {
  test("commands, shell and Python lines turn assistance off for the whole draft", () => {
    for (const draft of ["/model", "  /compact now", "!ls -la", "$ print(1)"]) {
      expect(inputAssistOff(draft)).toBe(true);
      expect(inputAssistOff(draft, at(draft.length))).toBe(true);
    }
    expect(inputAssistOff("see /tmp and $HOME")).toBe(false);
  });

  test("prose keeps iOS defaults, with or without a selection", () => {
    expect(inputAssistOff("")).toBe(false);
    expect(inputAssistOff("Fix the bug", at(11))).toBe(false);
    expect(inputAssistOff("mail me@example.com", at(19))).toBe(false);
  });

  test("an @ token at the cursor turns assistance off while it is typed", () => {
    expect(inputAssistOff("@", at(1))).toBe(true);
    expect(inputAssistOff("read @src/app.ts", at(16))).toBe(true);
    // Cursor inside the token, before its end.
    expect(inputAssistOff("read @src/app.ts please", at(10))).toBe(true);
    expect(inputAssistOff("line one\n@docs", at(14))).toBe(true);
  });

  test("a quoted mention keeps assistance off across its spaces until the closing quote", () => {
    expect(inputAssistOff('open @"My Notes/a b', at(19))).toBe(true);
    expect(inputAssistOff('open @"My Notes/a b.md"', at(23))).toBe(false);
    expect(inputAssistOff('open @"My Notes/a b.md" now', at(27))).toBe(false);
  });

  test("the keyboard's smart quotes open and close a quoted mention like `\"`", () => {
    expect(inputAssistOff("open @“My Notes/a b", at(19))).toBe(true);
    expect(inputAssistOff("open @”My Notes/a b", at(19))).toBe(true);
    expect(inputAssistOff("open @“My Notes/a b.md”", at(23))).toBe(false);
    expect(inputAssistOff('open @“My Notes/a b.md" now', at(27))).toBe(false);
  });

  test("assistance returns once the cursor leaves the mention", () => {
    const draft = "read @src/app.ts and explain";
    expect(inputAssistOff(draft, at(17))).toBe(false);
    expect(inputAssistOff(draft, at(draft.length))).toBe(false);
    expect(inputAssistOff(draft, at(4))).toBe(false);
    // Without a known selection only the draft-start rule applies.
    expect(inputAssistOff(draft)).toBe(false);
  });

  test("a non-collapsed selection is judged at its end; a stale offset past the draft is clamped", () => {
    expect(inputAssistOff("read @src", { start: 0, end: 9 })).toBe(true);
    expect(inputAssistOff("read @src", at(40))).toBe(true);
  });
});
