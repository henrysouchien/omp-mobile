/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { detectComposerTrigger, mentionItem, mentionText, normalizeMentionQuotes, replaceTrigger } from "./composerTrigger";

const at = (value: string, cursor = value.length) => detectComposerTrigger(value, { start: cursor, end: cursor });

describe("detectComposerTrigger", () => {
  test("a `/name` opening the draft is a command up to the cursor", () => {
    expect(at("/rev")).toEqual({ kind: "command", query: "rev", rangeStart: 0, rangeEnd: 4 });
    expect(at("/")).toEqual({ kind: "command", query: "", rangeStart: 0, rangeEnd: 1 });
    expect(at("/review", 3)).toEqual({ kind: "command", query: "re", rangeStart: 0, rangeEnd: 7 });
  });

  test("a command with arguments, a `/` mid-draft or after a space is no command", () => {
    expect(at("/review now")).toBeNull();
    expect(at("see /tmp")).toBeNull();
    expect(at(" /review")).toBeNull();
  });

  test("an `@` token at the cursor is a path, anywhere in the draft", () => {
    expect(at("@")).toEqual({ kind: "path", query: "", rangeStart: 0, rangeEnd: 1 });
    expect(at("look at @src/ma")).toEqual({ kind: "path", query: "src/ma", rangeStart: 8, rangeEnd: 15 });
    expect(at("a\n@doc")).toEqual({ kind: "path", query: "doc", rangeStart: 2, rangeEnd: 6 });
    // The token runs on past the cursor to the next space, which a pick replaces.
    expect(at("@readme now", 3)).toEqual({ kind: "path", query: "re", rangeStart: 0, rangeEnd: 7 });
  });

  test("an `@` inside a word, a finished token, or a ranged selection is nothing", () => {
    expect(at("me@example.com")).toBeNull();
    expect(at("@src/main.ts ")).toBeNull();
    expect(detectComposerTrigger("@src", { start: 0, end: 4 })).toBeNull();
  });

  test("an open `@\"` quote spans spaces, through its closing quote", () => {
    expect(at('@"my do')).toEqual({ kind: "path", query: "my do", rangeStart: 0, rangeEnd: 7 });
    expect(at('see @"my docs/x.md" ok', 10)).toEqual({ kind: "path", query: "my d", rangeStart: 4, rangeEnd: 19 });
    expect(at('@"my docs/x.md" @')).toEqual({ kind: "path", query: "", rangeStart: 16, rangeEnd: 17 });
    expect(at('say "hi @x')).toEqual({ kind: "path", query: "x", rangeStart: 8, rangeEnd: 10 });
  });

  test("the keyboard's smart quotes open and close a quoted mention; a pick writes ASCII quotes", () => {
    expect(at("@“a b")).toEqual({ kind: "path", query: "a b", rangeStart: 0, rangeEnd: 5 });
    expect(at("@”a b")).toEqual({ kind: "path", query: "a b", rangeStart: 0, rangeEnd: 5 });
    expect(at("see @“my docs/x.md” ok", 10)).toEqual({ kind: "path", query: "my d", rangeStart: 4, rangeEnd: 19 });
    expect(at("@“my docs/x.md” @")).toEqual({ kind: "path", query: "", rangeStart: 16, rangeEnd: 17 });
    expect(at("said “hi @x")).toEqual({ kind: "path", query: "x", rangeStart: 9, rangeEnd: 11 });
    const value = "open @“a b” now";
    expect(replaceTrigger(value, at(value, 9)!, mentionText("a b.md", "file"), true)).toEqual({
      value: 'open @"a b.md" now',
      cursor: 15,
    });
  });

  test("a cursor past the draft (a stale report) clamps to its end", () => {
    expect(detectComposerTrigger("@a", { start: 9, end: 9 })).toEqual({
      kind: "path",
      query: "a",
      rangeStart: 0,
      rangeEnd: 2,
    });
  });
});

describe("mentionText", () => {
  test("OMP's `@path`, quoted when spaced; a folder ends in `/` with its quote left open", () => {
    expect(mentionText("src/main.ts", "file")).toBe("@src/main.ts");
    expect(mentionText("docs/a b.md", "file")).toBe('@"docs/a b.md"');
    expect(mentionText("src", "dir")).toBe("@src/");
    expect(mentionText("my docs", "dir")).toBe('@"my docs/');
  });
});

describe("mentionItem", () => {
  test("name, parent folder, and a VoiceOver name with the kind and full path", () => {
    expect(mentionItem({ path: "docs/PLAN.md", kind: "file" })).toEqual({
      key: "docs/PLAN.md",
      label: "PLAN.md",
      detail: "docs",
      kind: "file",
      accessibilityLabel: "File docs/PLAN.md",
    });
    expect(mentionItem({ path: "docs", kind: "dir" })).toEqual({
      key: "docs",
      label: "docs/",
      detail: undefined,
      kind: "dir",
      accessibilityLabel: "Folder docs",
    });
  });
});

describe("normalizeMentionQuotes", () => {
  test("smart quotes of an `@` mention become ASCII; prose quotes and plain mentions stay", () => {
    expect(normalizeMentionQuotes("check @“a b.md” now")).toBe('check @"a b.md" now');
    expect(normalizeMentionQuotes('@“a b.md" and @”c d.md”')).toBe('@"a b.md" and @"c d.md"');
    expect(normalizeMentionQuotes("he said “hi” about @“a b.md”")).toBe('he said “hi” about @"a b.md"');
    expect(normalizeMentionQuotes("open @“my docs/x")).toBe('open @"my docs/x');
    expect(normalizeMentionQuotes("mail me@“x” today")).toBe("mail me@“x” today");
    const plain = 'read @src/app.ts and @"a b.md"';
    expect(normalizeMentionQuotes(plain)).toBe(plain);
  });
});

describe("replaceTrigger", () => {
  test("a file replaces the whole token and the cursor ends past one space", () => {
    const value = "look at @ma please";
    const trigger = at(value, 10)!;
    expect(replaceTrigger(value, trigger, "@src/main.ts", true)).toEqual({
      value: "look at @src/main.ts please",
      cursor: 21,
    });
    expect(replaceTrigger("@ma", at("@ma")!, "@src/main.ts", true)).toEqual({ value: "@src/main.ts ", cursor: 13 });
  });

  test("a folder keeps the cursor right after it", () => {
    expect(replaceTrigger("@sr", at("@sr")!, "@src/", false)).toEqual({ value: "@src/", cursor: 5 });
  });

  test("a command fills `/name ` for arguments", () => {
    expect(replaceTrigger("/rev", at("/rev")!, "/review", true)).toEqual({ value: "/review ", cursor: 8 });
  });
});
