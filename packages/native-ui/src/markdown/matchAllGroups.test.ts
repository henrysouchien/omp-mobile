import { describe, expect, test } from "bun:test";

import { matchAllWithGroups } from "./matchAllGroups";

const summarize = (matches: Iterable<RegExpMatchArray>) =>
  [...matches].map((match) => ({ text: match[0], index: match.index, groups: match.groups }));

describe("matchAllWithGroups", () => {
  // Bun's native matchAll is spec-correct; the replacement must agree with it, groups included.
  test.each([
    ["x|(?<$skip>\\\\?.)", "gsu", "a\\.xb"],
    ["(?<word>\\w+)|(?<gap>\\s+)", "g", "ab  cd"],
    ["(?:)", "gu", "a😀b"],
    ["(?<ch>)", "g", "a😀"],
  ])("matches native matchAll for /%s/%s", (source, flags, input) => {
    const regexp = new RegExp(source, flags);
    expect(summarize(matchAllWithGroups(input, regexp))).toEqual(summarize(input.matchAll(new RegExp(source, flags))));
  });

  test("starts at the pattern's lastIndex without moving it", () => {
    const regexp = /a/g;
    regexp.lastIndex = 2;
    expect(summarize(matchAllWithGroups("aaa", regexp)).map((match) => match.index)).toEqual([2]);
    expect(regexp.lastIndex).toBe(2);
  });

  test("rejects a non-global pattern, as matchAll does", () => {
    expect(() => [...matchAllWithGroups("a", /a/)]).toThrow(TypeError);
  });
});
