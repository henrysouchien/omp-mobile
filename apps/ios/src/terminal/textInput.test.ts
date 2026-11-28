/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { createTerminalTextInput, type TerminalTextInput } from "./textInput";

const sentinel = "\u200b";
const del = "\u007f";

describe("createTerminalTextInput", () => {
  test("starts with an invisible sentinel and retains the whole current line", () => {
    const input = createTerminalTextInput();
    expect(input.value()).toBe(sentinel);
    const next = sentinel + "echo several words ";
    expect(input.update(next)).toBe("echo several words ");
    expect(input.value()).toBe(next);
    expect(input.update(next)).toBe("");
  });

  test("replaces teh with the without losing preceding words", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "echo teh");
    expect(input.update(sentinel + "echo the ")).toBe(del.repeat(2) + "he ");
    expect(input.value()).toBe(sentinel + "echo the ");
  });

  test("normalizes the NBSP separator after correcting teh on space", () => {
    const input = createTerminalTextInput();
    for (const text of ["t", "te", "teh"]) input.update(sentinel + text);
    expect(input.update(sentinel + "the\u00a0")).toBe(del.repeat(2) + "he ");
    expect(input.value()).toBe(sentinel + "the ");
    expect(input.update(sentinel + "the\u00a0")).toBe("");
    expect(input.update(sentinel + "the")).toBe(del);
  });

  test("QuickType trailing NBSP preserves the replacement and following DEL count", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "echo\u00a0hel");
    expect(input.update(sentinel + "echo\u00a0hello\u00a0")).toBe("lo ");
    expect(input.value()).toBe(sentinel + "echo hello ");
    expect(input.update(sentinel + "echo\u00a0help")).toBe(del.repeat(3) + "p");
    expect(input.value()).toBe(sentinel + "echo help");
  });

  test("normalizes NBSP during incremental composition in assisted and literal modes", () => {
    for (const literal of [false, true]) {
      const input = createTerminalTextInput();
      expect(input.update(sentinel + "ni\u00a0", literal)).toBe("ni ");
      expect(input.update(sentinel + "你\u00a0", literal)).toBe(del.repeat(3) + "你 ");
      expect(input.update(sentinel + "你\u00a0", literal)).toBe("");
      expect(input.update(sentinel + "你", literal)).toBe(del);
      expect(input.value()).toBe(sentinel + "你");
    }
  });

  test("restores the selected space when the shortcut period and space arrive separately with NBSP", () => {
    for (const first of [" ", "\u00a0"]) {
      for (const second of [" ", "\u00a0"]) {
        const input = createTerminalTextInput();
        expect(input.update(sentinel + "word" + first)).toBe("word ");
        expect(input.update(sentinel + "word.")).toBe("");
        expect(input.value()).toBe(sentinel + "word ");
        expect(input.update(sentinel + "word" + second + second)).toBe(" ");
        expect(input.value()).toBe(sentinel + "word  ");
      }
    }
  });

  test("handles separate native delete and insert replacement events", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "echo wrong");
    expect(input.update(sentinel + "echo ")).toBe(del.repeat(5));
    expect(input.update(sentinel + "echo right")).toBe("right");
  });

  test("rewrites an edited middle word and the unchanged suffix", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "teh last word");
    expect(input.update(sentinel + "the last word")).toBe(del.repeat(12) + "he last word");
  });

  test("accepts QuickType replacement and a following backspace undo", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "git chek");
    expect(input.update(sentinel + "git checkout ")).toBe(del + "ckout ");
    expect(input.update(sentinel + "git chek")).toBe(del.repeat(6) + "k");
    expect(input.value()).toBe(sentinel + "git chek");
    expect(input.update(sentinel + "git che")).toBe(del);
  });

  test("applies intermediate composition edits without duplicating the final event", () => {
    const input = createTerminalTextInput();
    expect(input.update(sentinel + "n")).toBe("n");
    expect(input.update(sentinel + "ni")).toBe("i");
    expect(input.update(sentinel + "你")).toBe(del.repeat(2) + "你");
    expect(input.update(sentinel + "你好")).toBe("好");
    expect(input.update(sentinel + "你好")).toBe("");
    expect(input.value()).toBe(sentinel + "你好");
  });

  test("normalizes smart quotes and dashes before sending and retaining them", () => {
    const input = createTerminalTextInput();
    expect(input.update(sentinel + "‘one’ “two” – — ‑")).toBe("'one' \"two\" -- -- -");
    expect(input.value()).toBe(sentinel + "'one' \"two\" -- -- -");
  });

  test("restores both hyphens when iOS substitutes a smart dash", () => {
    for (const dash of ["–", "—"]) {
      const input = createTerminalTextInput();
      input.update(sentinel + "x-");
      expect(input.update(sentinel + "x" + dash)).toBe("-");
      expect(input.value()).toBe(sentinel + "x--");
    }
  });

  test("literal private input preserves Unicode quotes and dashes", () => {
    const input = createTerminalTextInput();
    const text = "‘one’ “two” – — ‑";
    expect(input.update(sentinel + text, true)).toBe(text);
    expect(input.value()).toBe(sentinel + text);
    expect(input.update(sentinel + text, true)).toBe("");
  });

  test("literal private input does not rewrite a space-to-period replacement", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "word ", true);
    expect(input.update(sentinel + "word. ", true)).toBe(del + ". ");
    expect(input.value()).toBe(sentinel + "word. ");
  });

  test("private composition can retain context until the caller resets after commit", () => {
    const input = createTerminalTextInput();
    expect(input.update(sentinel + "n", true)).toBe("n");
    expect(input.update(sentinel + "你", true)).toBe(del + "你");
    input.reset();
    expect(input.value()).toBe(sentinel);
    expect(input.update(sentinel + "—", true)).toBe("—");
    input.reset();
    expect(input.value()).toBe(sentinel);
  });

  test("restores the space when WebKit replaces it with a period before the shortcut space", () => {
    const input = createTerminalTextInput();
    expect(input.update(sentinel + "abc ")).toBe("abc ");
    expect(input.update(sentinel + "abc.")).toBe("");
    expect(input.value()).toBe(sentinel + "abc ");
    expect(input.update(sentinel + "abc  ")).toBe(" ");
    expect(input.value()).toBe(sentinel + "abc  ");
    expect(input.update(sentinel + "abc ")).toBe(del);
  });

  test("keeps a period typed after a trailing space", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "abc ");
    expect(input.update(sentinel + "abc .")).toBe(".");
    expect(input.value()).toBe(sentinel + "abc .");
  });

  test("keeps intentionally inserted periods", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "word");
    expect(input.update(sentinel + "word.")).toBe(".");
    expect(input.update(sentinel + "word. ")).toBe(" ");
    expect(input.update(sentinel + "word. .")).toBe(".");
    expect(input.value()).toBe(sentinel + "word. .");
  });

  test("reset clears context without emitting input", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "first");
    expect(input.reset()).toBeUndefined();
    expect(input.value()).toBe(sentinel);
    expect(input.update(sentinel + "next")).toBe("next");
    expect(input.reset()).toBeUndefined();
    expect(input.value()).toBe(sentinel);
  });

  test("a missing sentinel forwards one boundary backspace then resets", () => {
    const input = createTerminalTextInput();
    expect(input.update("")).toBe(del);
    expect(input.value()).toBe(sentinel);
    input.update(sentinel + "text");
    expect(input.update("text")).toBe(del);
    expect(input.value()).toBe(sentinel);
  });

  test("counts deleted Unicode code points rather than UTF-16 units", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "a😀𐐀");
    expect(input.update(sentinel + "a😁")).toBe(del.repeat(2) + "😁");
    expect(input.update(sentinel + "a")).toBe(del);
    input.update(sentinel + "a😀");
    // These emoji share a high surrogate, but the replacement must delete the full point.
    expect(input.update(sentinel + "a😁")).toBe(del + "😁");
  });

  test("bounds retained context without truncating emitted input or splitting Unicode", () => {
    const input = createTerminalTextInput();
    const long = "x".repeat(10) + "😀".repeat(256);
    expect(input.update(sentinel + long)).toBe(long);
    expect(input.value()).toBe(sentinel + "😀".repeat(128));
    expect(Array.from(input.value().slice(1)).length).toBeLessThanOrEqual(256);
    const next = input.value() + "z";
    expect(input.update(next)).toBe("z");
    expect(input.value()).toBe(next);
    expect(input.update(sentinel + "😀".repeat(128))).toBe(del);
  });

  test("keeps native context for another half-capacity of keys after trimming", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "a".repeat(257));
    expect(input.value()).toBe(sentinel + "a".repeat(128));
    for (let i = 0; i < 128; i++) {
      const next = input.value() + "b";
      expect(input.update(next)).toBe("b");
      expect(input.value()).toBe(next);
    }
    expect(Array.from(input.value().slice(1)).length).toBe(256);
    expect(input.update(input.value() + "c")).toBe("c");
    expect(input.value()).toBe(sentinel + "b".repeat(127) + "c");
  });

  test("emits multiline input but retains only the final line", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "first");
    expect(input.update(sentinel + "first\nsecond\rthird")).toBe("\nsecond\rthird");
    expect(input.value()).toBe(sentinel + "third");
    expect(input.update(input.value() + "!")).toBe("!");
    expect(input.update(input.value() + "\n")).toBe("\n");
    expect(input.value()).toBe(sentinel);
  });

  test("sealed text is kept for reading edits against, and typing after it is sent as typed", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "gti sta");
    input.seal();
    expect(input.value()).toBe(sentinel + "gti sta");
    expect(input.update(sentinel + "gti stafoo")).toBe("foo");
    expect(input.update(sentinel + "gti stafo")).toBe(del);
  });

  test("a rewrite reaching into sealed text is not sent, apart from the space it ended with", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "gti sta");
    input.seal();
    input.update(sentinel + "gti stafoo");
    expect(input.update(sentinel + "hit still foo ")).toBe(" ");
    expect(input.update(sentinel + "hit still foo bar")).toBe("bar");
    expect(input.update(sentinel + "hit still foo ba")).toBe(del);
  });

  test("a replacement that shortens the sealed word is not a Backspace", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "helloo");
    input.seal();
    expect(input.update(sentinel + "hello", false, 0)).toBe("");
    expect(input.update(sentinel + "hello ")).toBe(" ");
  });

  test("a replacement that extends the sealed word is not typing", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "ls wher");
    input.seal();
    expect(input.update(sentinel + "ls where ", false, 3)).toBe(" ");
    expect(input.update(sentinel + "ls where x")).toBe("x");
  });

  test("a replacement that starts after the sealed text is an ordinary correction", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "ls ");
    input.seal();
    input.update(sentinel + "ls teh");
    expect(input.update(sentinel + "ls the ", false, 3)).toBe(del.repeat(2) + "he ");
  });

  test("Backspace into sealed text is forwarded one for one", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "abc");
    input.seal();
    expect(input.update(sentinel + "ab")).toBe(del);
    expect(input.update(sentinel + "a")).toBe(del);
    expect(input.update(sentinel + "ax")).toBe("x");
    expect(input.update(sentinel + "a")).toBe(del);
  });

  test("a correction after a sealed, finished word applies to the new word only", () => {
    const input = createTerminalTextInput();
    input.update(sentinel + "abc ");
    input.seal();
    input.update(sentinel + "abc teh");
    expect(input.update(sentinel + "abc the ")).toBe(del.repeat(2) + "he ");
  });

  test("runs from its serialized function without module scope dependencies", () => {
    const restored = Function(`return (${createTerminalTextInput.toString()})()`)() as TerminalTextInput;
    expect(restored.value()).toBe(sentinel);
    expect(restored.update(sentinel + "teh")).toBe("teh");
    expect(restored.update(sentinel + "the ")).toBe(del.repeat(2) + "he ");
    restored.reset();
    expect(restored.value()).toBe(sentinel);
  });
});
