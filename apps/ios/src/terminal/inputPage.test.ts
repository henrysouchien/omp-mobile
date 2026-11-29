/// <reference types="bun" />
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { createTerminalTextInput } from "./textInput";

type PageEvent = {
  target: object;
  inputType?: string;
  cancelable?: boolean;
  data?: string;
  clipboardData?: { getData(type: string): string; setData?(type: string, data: string): void };
  dataTransfer?: { getData(type: string): string };
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  stopped: boolean;
  stopImmediatePropagation(): void;
  prevented: boolean;
  preventDefault(): void;
};
type Listener = { type: string; capture: boolean; callback: (event: PageEvent) => void };
type Field = {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  type: string;
  className: string;
  style: Record<string, string>;
  parentNode: { appendChild(child: Field): void };
  listeners: Listener[];
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  setSelectionRange(start: number, end: number): void;
  addEventListener(type: string, callback: Listener["callback"], capture?: boolean): void;
  focus(): void;
};

/** Run the actual vendor input block, with ancestor capture before xterm's target capture. */
function inputPage() {
  const source = readFileSync(new URL("../../../../scripts/ios-vendor-xterm.mjs", import.meta.url), "utf8");
  const start = source.indexOf("  var input = createTerminalTextInput();");
  const end = source.indexOf("  window.__ompTerm = {", start);
  if (start < 0 || end < 0) throw new Error("Cannot locate vendor native input and paste blocks");
  // The source is inside a JS template literal: decode its doubled backslashes exactly as
  // the generator does, without executing the generator or requiring its xterm dependency.
  const script = Function("return `" + source.slice(start, end) + "`;")() as string;
  const parentListeners: Listener[] = [];
  const sent: string[] = [];
  /** The posts that carried a latched Ctrl, by their data. */
  const ctrlSent: string[] = [];
  const pasted: string[] = [];
  const xtermEvents: string[] = [];

  function event(target: object, init: Partial<PageEvent> = {}): PageEvent {
    return {
      target,
      cancelable: true,
      stopped: false,
      prevented: false,
      ...init,
      stopImmediatePropagation() { this.stopped = true; },
      preventDefault() { this.prevented = true; },
    };
  }
  function fire(type: string, target: object, init: Partial<PageEvent> = {}): PageEvent {
    const fired = event(target, init);
    const own = fields.find((field) => field === target)?.listeners ?? [];
    const phases = [
      parentListeners.filter((listener) => listener.capture),
      own.filter((listener) => listener.capture),
      own.filter((listener) => !listener.capture),
      parentListeners.filter((listener) => !listener.capture),
    ];
    for (const listeners of phases) {
      for (const listener of listeners) {
        if (fired.stopped) return fired;
        if (listener.type === type) listener.callback(fired);
      }
    }
    return fired;
  }

  const fields: Field[] = [];
  const documentListeners: Listener[] = [];
  const document: {
    activeElement: Field | null;
    createElement(): Field;
    addEventListener(type: string, callback: Listener["callback"]): void;
  } = {
    activeElement: null,
    createElement: makeField,
    addEventListener(type, callback) { documentListeners.push({ type, callback, capture: false }); },
  };
  /** A text field as far as the page uses one; focus() moves the document's focus and fires blur then focus. */
  function makeField(): Field {
    const attributes = new Map<string, string>();
    const field: Field = {
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
      type: "",
      className: "",
      style: {},
      parentNode: { appendChild() {} },
      listeners: [],
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name) ?? null; },
      removeAttribute(name) { attributes.delete(name); },
      setSelectionRange(start, end) {
        field.selectionStart = start;
        field.selectionEnd = end;
      },
      addEventListener(type, callback, capture = false) { field.listeners.push({ type, callback, capture }); },
      focus() {
        const previous = document.activeElement;
        if (previous === field) return;
        document.activeElement = field;
        if (previous) fire("blur", previous);
        fire("focus", field);
      },
    };
    fields.push(field);
    return field;
  }

  const textarea = makeField();
  document.activeElement = textarea;
  // xterm installs these during term.open(), before the vendor block can register anything.
  for (const type of ["beforeinput", "input", "compositionstart", "compositionupdate", "compositionend", "paste"]) {
    textarea.addEventListener(type, () => {
      xtermEvents.push(type);
      textarea.value = ""; // xterm's input/composition handlers must not clear native context.
    }, true);
  }
  const container = {
    addEventListener(type: string, callback: Listener["callback"], capture = false) {
      parentListeners.push({ type, callback, capture });
    },
  };
  const term = {
    textarea,
    focus() { textarea.focus(); },
    blur() {},
    modes: { applicationCursorKeysMode: false },
    buffer: { active: { viewportY: 0, baseY: 0 } },
    scrollToBottom() {},
    attachCustomKeyEventHandler() {},
    paste(text: string) { pasted.push(text); },
  };
  const api = Function("createTerminalTextInput", "term", "container", "document", "post", script
    + "\nreturn { setPrivateInput: setPrivateInput, setCtrlInput: setCtrlInput, sealInput: sealInput, sendKey: sendKey, field: function () { return field; } };"
  )(createTerminalTextInput, term, container, document, (posted: { d: string; ctrl?: boolean }) => {
    sent.push(posted.d);
    if (posted.ctrl) ctrlSent.push(posted.d);
  }) as {
    setPrivateInput(on: boolean): void;
    setCtrlInput(on: boolean): void;
    /** What a hardware control key or arrow does before xterm sends it. */
    sealInput(): void;
    /** What the app's key row calls with its key's bytes. */
    sendKey(bytes: string): void;
    field(): Field;
  };

  /** A native event at the field the keyboard types into (or `target`), after setting that field's value. */
  function dispatch(
    type: string,
    value?: string,
    inputType = "insertText",
    target: object = api.field(),
    options: Partial<PageEvent> & { selectionStart?: number; selectionEnd?: number } = {},
  ) {
    const { selectionStart, selectionEnd, ...init } = options;
    const field = fields.find((candidate) => candidate === target);
    if (field && value !== undefined) field.value = value;
    if (field && selectionStart !== undefined) field.selectionStart = selectionStart;
    if (field && selectionEnd !== undefined) field.selectionEnd = selectionEnd;
    return fire(type, target, { inputType, ...init });
  }
  /** WebKit's selectionchange, which it fires at the document in a task of its own after a selection changes. */
  function selectionChange() {
    const fired = event(document);
    for (const listener of documentListeners) if (listener.type === "selectionchange") listener.callback(fired);
  }
  return {
    /** The field the keyboard types into now: xterm's textarea, or the password field in private input. */
    get field() { return api.field(); },
    textarea,
    document,
    term,
    sent,
    ctrlSent,
    pasted,
    xtermEvents,
    dispatch,
    selectionChange,
    setPrivate: api.setPrivateInput,
    setCtrl: api.setCtrlInput,
    controlKey: api.sealInput,
    key: api.sendKey,
  };
}

const sentinel = "\u200b";
const del = "\u007f";

describe("terminal page native event ownership", () => {
  test("ancestor capture owns native edits before xterm's previously installed textarea listeners", () => {
    const page = inputPage();
    expect(page.field.value).toBe(sentinel);
    page.dispatch("beforeinput");
    page.dispatch("input", sentinel + "teh");
    page.dispatch("input", sentinel + "the ", "insertReplacementText");
    expect(page.sent).toEqual(["teh", del.repeat(2) + "he "]);
    expect(page.field.value).toBe(sentinel + "the ");
    expect(page.xtermEvents).toEqual([]);
  });

  test("double-space shortcut replaces the trailing space with a period, then inserts its space", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abc");
    page.dispatch("input", sentinel + "abc\u00a0", "insertText", page.field, { data: " " });
    page.field.selectionStart = 4;
    page.field.selectionEnd = 5;
    const replacement = page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "." });
    expect(replacement?.prevented).toBe(true);
    page.dispatch("input", page.field.value + "\u00a0", "insertText", page.field, { data: " " });
    expect(page.sent).toEqual(["abc", " ", " "]);
    expect(page.field.value).toBe(sentinel + "abc  ");
    expect(page.xtermEvents).toEqual([]);
  });

  test("composition capture prevents xterm interference and duplicate committed text", () => {
    const page = inputPage();
    page.dispatch("compositionstart");
    page.dispatch("input", sentinel + "ni", "insertCompositionText");
    page.dispatch("compositionupdate");
    page.dispatch("input", sentinel + "你", "insertCompositionText");
    page.dispatch("compositionend");
    page.dispatch("input", sentinel + "你", "insertFromComposition");
    expect(page.sent).toEqual(["ni", del.repeat(2) + "你"]);
    expect(page.field.value).toBe(sentinel + "你");
    expect(page.xtermEvents).toEqual([]);
  });

  test("private input retains composition only until commit and preserves literal Unicode", () => {
    const page = inputPage();
    page.setPrivate(true);
    page.dispatch("input", sentinel + "—");
    expect(page.field.value).toBe(sentinel);
    page.dispatch("compositionstart");
    page.dispatch("input", sentinel + "n", "insertCompositionText");
    expect(page.field.value).toBe(sentinel + "n");
    page.dispatch("input", sentinel + "你", "insertCompositionText");
    page.dispatch("compositionend");
    page.dispatch("input", sentinel + "你", "insertFromComposition");
    expect(page.sent).toEqual(["—", "n", del + "你"]);
    expect(page.field.value).toBe(sentinel);
    page.dispatch("input", sentinel + "a");
    expect(page.sent).toEqual(["—", "n", del + "你", "a"]);
    expect(page.field.value).toBe(sentinel);
    expect(page.xtermEvents).toEqual([]);
  });

  test("a changed edit immediately after private composition is not mistaken for its duplicate", () => {
    const page = inputPage();
    page.setPrivate(true);
    page.dispatch("compositionstart");
    page.dispatch("input", sentinel + "你", "insertCompositionText");
    page.dispatch("compositionend");
    page.dispatch("input", sentinel + "a");
    expect(page.sent).toEqual(["你", "a"]);
    expect(page.field.value).toBe(sentinel);
    expect(page.xtermEvents).toEqual([]);
  });

  test("multiline composition sends carriage returns and keeps only its last line", () => {
    const page = inputPage();
    page.dispatch("compositionstart");
    page.dispatch("compositionend", sentinel + "first\nsecond");
    page.dispatch("input", sentinel + "first\nsecond", "insertFromComposition");
    expect(page.sent).toEqual(["first\rsecond"]);
    expect(page.field.value).toBe(sentinel + "second");
    expect(page.xtermEvents).toEqual([]);
  });

  for (const privateInput of [false, true]) {
    test(`typed NBSP normalizes before subsequent edits (private=${privateInput})`, () => {
      const page = inputPage();
      page.setPrivate(privateInput);
      page.dispatch("input", sentinel + "first\u00a0");
      expect(page.sent).toEqual(["first "]);
      expect(page.field.value).toBe(privateInput ? sentinel : sentinel + "first ");
      page.dispatch("input", sentinel + (privateInput ? "" : "first\u00a0") + "next\u00a0");
      expect(page.sent).toEqual(["first ", "next "]);
      expect(page.field.value).toBe(privateInput ? sentinel : sentinel + "first next ");
      expect(page.pasted).toEqual([]);
      expect(page.xtermEvents).toEqual([]);
    });

    test(`replacement NBSP normalizes to ASCII space (private=${privateInput})`, () => {
      const page = inputPage();
      page.setPrivate(privateInput);
      page.dispatch("input", sentinel + "teh");
      page.dispatch("input", sentinel + "the\u00a0", "insertReplacementText");
      expect(page.sent).toEqual(["teh", privateInput ? "the " : del.repeat(2) + "he "]);
      expect(page.field.value).toBe(privateInput ? sentinel : sentinel + "the ");
      expect(page.pasted).toEqual([]);
      expect(page.xtermEvents).toEqual([]);
    });

    test(`composition NBSP normalizes without duplicating the commit (private=${privateInput})`, () => {
      const page = inputPage();
      page.setPrivate(privateInput);
      page.dispatch("compositionstart");
      page.dispatch("input", sentinel + "ni\u00a0", "insertCompositionText");
      expect(page.sent).toEqual(["ni "]);
      page.dispatch("compositionend", sentinel + "你\u00a0");
      page.dispatch("input", sentinel + "你\u00a0", "insertFromComposition");
      expect(page.sent).toEqual(["ni ", del.repeat(3) + "你 "]);
      expect(page.field.value).toBe(privateInput ? sentinel : sentinel + "你 ");
      expect(page.pasted).toEqual([]);
      expect(page.xtermEvents).toEqual([]);
    });

    test(`clipboard paste preserves NBSP and line endings, not typed text (private=${privateInput})`, () => {
      const page = inputPage();
      page.setPrivate(privateInput);
      const text = "\u00a0first\u00a0\r\nsecond\n\u00a0";
      page.dispatch("paste", undefined, "insertFromPaste", page.field, {
        clipboardData: { getData: (type) => type === "text/plain" ? text : "" },
      });
      expect(page.pasted).toEqual([text]);
      expect(page.sent).toEqual([]);
      expect(page.field.value).toBe(sentinel);
      expect(page.xtermEvents).toEqual([]);
    });

    for (const carrier of ["data", "dataTransfer"] as const) {
      test(`cancelable native paste via ${carrier} preserves NBSP (private=${privateInput})`, () => {
        const page = inputPage();
        page.setPrivate(privateInput);
        const text = "\u00a0first\u00a0\r\nsecond\n\u00a0";
        page.dispatch("beforeinput", undefined, "insertFromPaste", page.field, carrier === "data"
          ? { data: text }
          : { dataTransfer: { getData: (type) => type === "text/plain" ? text : "" } });
        expect(page.pasted).toEqual([text]);
        expect(page.sent).toEqual([]);
        expect(page.field.value).toBe(sentinel);
        expect(page.xtermEvents).toEqual([]);
      });

      test(`noncancelable native paste via ${carrier} preserves NBSP (private=${privateInput})`, () => {
        const page = inputPage();
        page.setPrivate(privateInput);
        const text = "\u00a0first\u00a0\r\nsecond\n\u00a0";
        page.dispatch("beforeinput", undefined, "insertFromPaste", page.field, { cancelable: false });
        page.dispatch("input", sentinel + text, "insertFromPaste", page.field, carrier === "data"
          ? { data: text }
          : { dataTransfer: { getData: (type) => type === "text/plain" ? text : "" } });
        expect(page.pasted).toEqual([text]);
        expect(page.sent).toEqual([]);
        expect(page.field.value).toBe(sentinel);
        expect(page.xtermEvents).toEqual([]);
      });
    }

    test(`noncancelable native paste extracts exact NBSP bytes (private=${privateInput})`, () => {
      const page = inputPage();
      page.setPrivate(privateInput);
      page.dispatch("input", sentinel + "prefixsuffix");
      expect(page.field.value).toBe(privateInput ? sentinel : sentinel + "prefixsuffix");
      const text = "\u00a0first\u00a0\r\nsecond\n\u00a0";
      page.dispatch("beforeinput", undefined, "insertFromPaste", page.field, { cancelable: false });
      const after = privateInput ? sentinel + text : sentinel + "prefix" + text + "suffix";
      page.dispatch("input", after, "insertFromPaste");
      expect(page.pasted).toEqual([text]);
      expect(page.sent).toEqual(["prefixsuffix"]);
      expect(page.field.value).toBe(sentinel);
      expect(page.xtermEvents).toEqual([]);
    });
  }

  test("ancestor handlers ignore events targeting other controls", () => {
    const page = inputPage();
    page.dispatch("input", undefined, "insertText", {});
    expect(page.sent).toEqual([]);
    expect(page.xtermEvents).toEqual([]);
  });
});

describe("private input types into a password field", () => {
  test("turning it on moves the keyboard from xterm's textarea to a password field, and off moves it back", () => {
    const page = inputPage();
    page.setPrivate(true);
    expect(page.field).not.toBe(page.textarea);
    expect(page.field.type).toBe("password");
    expect(page.document.activeElement).toBe(page.field);
    page.setPrivate(false);
    expect(page.field).toBe(page.textarea);
    expect(page.document.activeElement).toBe(page.textarea);
  });

  test("an unfocused terminal stays unfocused when private input is turned on", () => {
    const page = inputPage();
    page.document.activeElement = null;
    page.setPrivate(true);
    expect(page.document.activeElement).toBeNull();
  });

  test("xterm focusing its textarea, as it does on every tap, hands the keyboard back to the password field", () => {
    const page = inputPage();
    page.setPrivate(true);
    page.term.focus();
    expect(page.document.activeElement).toBe(page.field);
    expect(page.field.type).toBe("password");
  });

  test("a hidden keyboard stays hidden across the switch", () => {
    const page = inputPage();
    page.textarea.setAttribute("inputmode", "none");
    page.setPrivate(true);
    expect(page.field.getAttribute("inputmode")).toBe("none");
    expect(page.textarea.getAttribute("inputmode")).toBeNull();
    page.field.removeAttribute("inputmode");
    page.setPrivate(false);
    expect(page.textarea.getAttribute("inputmode")).toBeNull();
  });

  test("the password field never keeps what was typed, and Backspace on it reaches the shell", () => {
    const page = inputPage();
    page.setPrivate(true);
    page.dispatch("input", sentinel + "s");
    page.dispatch("input", sentinel + "3");
    expect(page.field.value).toBe(sentinel);
    page.dispatch("input", "", "deleteContentBackward");
    expect(page.sent).toEqual(["s", "3", del]);
    expect(page.field.value).toBe(sentinel);
  });

  test("typing at the textarea is not taken while the password field has the keyboard", () => {
    const page = inputPage();
    page.setPrivate(true);
    page.dispatch("input", sentinel + "leak", "insertText", page.textarea);
    expect(page.sent).toEqual([]);
  });

  test("Return, Ctrl+letter and arrows from the password field are encoded for the shell", () => {
    const page = inputPage();
    page.setPrivate(true);
    const enter = page.dispatch("keydown", undefined, undefined, page.field, { key: "Enter" });
    page.dispatch("keydown", undefined, undefined, page.field, { key: "c", ctrlKey: true });
    page.dispatch("keydown", undefined, undefined, page.field, { key: "ArrowUp" });
    page.term.modes.applicationCursorKeysMode = true;
    page.dispatch("keydown", undefined, undefined, page.field, { key: "ArrowUp" });
    expect(enter.prevented).toBe(true);
    expect(page.sent).toEqual(["\r", "\u0003", "\u001b[A", "\u001bOA"]);
  });

  test("a typed character's keydown in the password field is left to the native edit", () => {
    const page = inputPage();
    page.setPrivate(true);
    const key = page.dispatch("keydown", undefined, undefined, page.field, { key: "a" });
    const backspace = page.dispatch("keydown", undefined, undefined, page.field, { key: "Backspace" });
    expect(key.prevented).toBe(false);
    expect(backspace.prevented).toBe(false);
    expect(page.sent).toEqual([]);
  });
});

describe("a key row key", () => {
  test("follows a correction iOS committed when the key was tapped", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "echo helloabc");
    page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "hello and", selectionStart: 6, selectionEnd: 14 });
    page.dispatch("input", sentinel + "echo hello and", "insertReplacementText");
    page.key("\u0003");
    expect(page.sent).toEqual(["echo helloabc", del.repeat(3) + " and", "\u0003"]);
  });

  test("that reaches the page before the correction leaves the correction unsent", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "echo helloabc");
    page.key("\u0003");
    page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "hello and", selectionStart: 6, selectionEnd: 14 });
    page.dispatch("input", sentinel + "echo hello and", "insertReplacementText");
    page.dispatch("input", sentinel + "echo hello andls");
    expect(page.sent).toEqual(["echo helloabc", "\u0003", "ls"]);
  });

  test("is never given a latched Ctrl", () => {
    const page = inputPage();
    page.setCtrl(true);
    page.key("\t");
    expect(page.ctrlSent).toEqual([]);
  });
});

describe("a latched Ctrl", () => {
  test("is spent on the first typed edit only", () => {
    const page = inputPage();
    page.setCtrl(true);
    page.dispatch("input", sentinel + "u");
    page.dispatch("input", sentinel + "uy");
    expect(page.sent).toEqual(["u", "y"]);
    expect(page.ctrlSent).toEqual(["u"]);
  });

  test("is not spent on a correction iOS commits when Ctrl is tapped", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "echo helloabc");
    page.setCtrl(true);
    page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "hello and", selectionStart: 6, selectionEnd: 14 });
    page.dispatch("input", sentinel + "echo hello and", "insertReplacementText");
    page.dispatch("input", sentinel + "echo hello andu");
    expect(page.sent).toEqual(["echo helloabc", "u"]);
    expect(page.ctrlSent).toEqual(["u"]);
  });
});

describe("a key the keyboard did not type (a control key, an arrow)", () => {
  test("leaves the field as the keyboard knows it, and what is typed next reaches the shell as typed", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.controlKey();
    expect(page.field.value).toBe(sentinel + "abcdef");
    page.dispatch("input", sentinel + "abcdefecho");
    expect(page.sent).toEqual(["abcdef", "echo"]);
  });

  test("iOS correcting the old word together with the new one changes nothing on the shell but the space", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.controlKey();
    page.dispatch("input", sentinel + "abcdefecho");
    page.dispatch("input", sentinel + "backedecho\u00a0", "insertReplacementText");
    expect(page.sent).toEqual(["abcdef", "echo", " "]);
  });

  test("a correction without a space sends nothing, and the space that follows is typed once", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.controlKey();
    page.dispatch("input", sentinel + "abcdefecho");
    page.dispatch("input", sentinel + "derecho", "insertReplacementText");
    page.dispatch("input", sentinel + "derecho ");
    expect(page.sent).toEqual(["abcdef", "echo", " "]);
  });

  test("a correction that only shortens the old word is not taken for a Backspace", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "helloo");
    page.controlKey();
    page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "hello", selectionStart: 1, selectionEnd: 7 });
    page.dispatch("input", sentinel + "hello", "insertReplacementText");
    page.dispatch("input", sentinel + "hello ");
    expect(page.sent).toEqual(["helloo", " "]);
  });

  test("a correction that only extends the old word is not taken for typing", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "wher");
    page.controlKey();
    page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "where ", selectionStart: 1, selectionEnd: 5 });
    page.dispatch("input", sentinel + "where\u00a0", "insertReplacementText");
    expect(page.sent).toEqual(["wher", " "]);
  });

  test("a correction of a word typed after the key is applied, wherever the old text ends", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abc ");
    page.controlKey();
    page.dispatch("input", sentinel + "abc teh");
    page.dispatch("beforeinput", undefined, "insertReplacementText", page.field, { data: "the ", selectionStart: 5, selectionEnd: 8 });
    page.dispatch("input", sentinel + "abc the ", "insertReplacementText");
    expect(page.sent).toEqual(["abc ", "teh", del.repeat(2) + "he "]);
  });

  test("a later word is corrected as usual", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.controlKey();
    page.dispatch("input", sentinel + "abcdefecho teh");
    page.dispatch("input", sentinel + "abcdefecho the ", "insertReplacementText");
    expect(page.sent).toEqual(["abcdef", "echo teh", del.repeat(2) + "he "]);
  });

  test("Backspace past what was typed since the key still reaches the shell", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.controlKey();
    page.dispatch("input", sentinel + "abcdefx");
    page.dispatch("input", sentinel + "abcdef", "deleteContentBackward");
    page.dispatch("input", sentinel + "abcde", "deleteContentBackward");
    expect(page.sent).toEqual(["abcdef", "x", del, del]);
  });

  test("a latched Ctrl takes the next typed key and nothing else, without the field being rewritten", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "echo their ");
    page.controlKey();
    page.setCtrl(true);
    expect(page.field.value).toBe(sentinel + "echo their ");
    page.dispatch("input", sentinel + "echo their u");
    expect(page.sent).toEqual(["echo their ", "u"]);
    page.setCtrl(false);
    expect(page.field.value).toBe(sentinel + "echo their u");
  });

  test("the keyboard's own Return empties the field, and the next word is corrected", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.dispatch("beforeinput", undefined, "insertLineBreak");
    expect(page.field.value).toBe(sentinel);
    page.dispatch("input", sentinel + "teh");
    page.dispatch("input", sentinel + "the ", "insertReplacementText");
    expect(page.sent).toEqual(["abcdef", "\r", "teh", del.repeat(2) + "he "]);
  });

  test("a keyboard that closed by a blur leaves an empty field", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "abcdef");
    page.controlKey();
    page.dispatch("blur");
    expect(page.field.value).toBe(sentinel);
    page.dispatch("input", sentinel + "teh");
    expect(page.sent).toEqual(["abcdef", "teh"]);
  });
});

describe("a selection in the hidden field (the edit menu's Select All)", () => {
  for (const privateInput of [false, true]) {
    test(`collapses to the end, so a latched Ctrl and the next key send that key alone (private=${privateInput})`, () => {
      const page = inputPage();
      page.setPrivate(privateInput);
      page.dispatch("input", sentinel + "CHIP_OWN");
      page.controlKey();
      page.setCtrl(true);
      const all = page.field.value;
      page.field.selectionStart = 0;
      page.field.selectionEnd = all.length;
      page.selectionChange();
      expect(page.field.selectionStart).toBe(all.length);
      expect(page.field.selectionEnd).toBe(all.length);
      // WebKit inserts each key at the caret, now at the end.
      page.dispatch("input", all + "u");
      page.dispatch("input", page.field.value + "x");
      expect(page.sent).toEqual(["CHIP_OWN", "u", "x"]);
      expect(page.ctrlSent).toEqual(["u"]);
    });
  }

  test("marked text being composed keeps the keyboard's selection", () => {
    const page = inputPage();
    page.dispatch("compositionstart");
    page.dispatch("input", sentinel + "nihao", "insertCompositionText", page.field, { selectionStart: 1, selectionEnd: 3 });
    page.selectionChange();
    expect(page.field.selectionStart).toBe(1);
    expect(page.field.selectionEnd).toBe(3);
  });

  for (const type of ["copy", "cut"]) {
    test(`${type} puts its text on the pasteboard without the invisible prefix and edits nothing`, () => {
      const page = inputPage();
      page.dispatch("input", sentinel + "CHIP_OWN");
      const copied: string[] = [];
      const clipboardData = { getData: () => "", setData: (kind: string, data: string) => { copied.push(kind, data); } };
      const event = page.dispatch(type, undefined, undefined, page.field, { clipboardData, selectionStart: 0, selectionEnd: 9 });
      expect(event.prevented).toBe(true);
      expect(copied).toEqual(["text/plain", "CHIP_OWN"]);
      expect(page.field.value).toBe(sentinel + "CHIP_OWN");
      expect(page.sent).toEqual(["CHIP_OWN"]);
    });
  }

  test("a copy with nothing selected in the field is left to xterm, which copies the terminal's selection", () => {
    const page = inputPage();
    page.dispatch("input", sentinel + "CHIP_OWN");
    const event = page.dispatch("copy", undefined, undefined, page.field, { selectionStart: 9, selectionEnd: 9 });
    expect(event.prevented).toBe(false);
    expect(event.stopped).toBe(false);
  });
});
