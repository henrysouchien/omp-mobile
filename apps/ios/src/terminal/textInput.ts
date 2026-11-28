// Serialized into the xterm page with createTerminalTextInput.toString(). Keep all runtime
// dependencies inside the function and use only erasable TypeScript syntax.

export type TerminalTextInput = {
  reset(): void;
  seal(): void;
  value(): string;
  update(next: string, literal?: boolean, replacedFrom?: number): string;
};

/**
 * Tracks native textarea edits, not key events. Start the textarea at value(), let WebKit
 * perform each edit, then send update(textarea.value) to the PTY. Only assign value() back
 * when it differs: preserving the native value/selection keeps correction and composition
 * context alive. Composition input events can be applied incrementally; do not also send
 * compositionend.data or beforeinput.data. Repeating an unchanged value emits nothing.
 * Pass literal=true for private/password input to preserve punctuation verbatim. Native
 * nonbreaking spaces always become ASCII spaces; paste bypasses this typing context.
 *
 * The terminal cursor must be at the end of this retained input. Replacements rewrite the
 * suffix using one DEL per Unicode code point (not UTF-16 unit or display cell). Newlines
 * received through update are emitted, but only the final line is retained. This is local
 * typing context, not a model of shell line editing.
 *
 * Two ways to end that context, neither of which emits anything:
 * - seal(): the shell's line changed by something the keyboard did not type (a key row key, a
 *   control key, a paste). The textarea is left alone: iOS may still deliver a correction of what
 *   it holds, and answers a value rewritten under its keyboard with edits of its own. What was typed stays in the textarea
 *   only so the next edits can be read against it. Typing after it is sent as usual and a Backspace
 *   into it is forwarded. A rewrite of it is not sent, apart from the space it ended with: iOS
 *   correcting a word that began before the seal, or a tapped suggestion for one. Pass update()
 *   the code point where a replacement starts (the selection at beforeinput), because a
 *   replacement that only shortens or extends the sealed word ("helloo" to "hello", "wher" to
 *   "where") reads like a Backspace or like typing otherwise.
 * - reset(): the keyboard starts over too (its own Return, a keyboard that closed, a password
 *   field after each key). The caller assigns value() back to the textarea.
 */
export function createTerminalTextInput(): TerminalTextInput {
  const sentinel = "\u200b";
  const maxLength = 256;
  let context = "";
  // Code points at the start of context that the shell's line no longer has.
  let sealed = 0;

  function reset(): void {
    context = "";
    sealed = 0;
  }

  return {
    reset,
    seal: function (): void {
      sealed = Array.from(context).length;
    },
    value: function (): string {
      return sentinel + context;
    },
    update: function (next: string, literal = false, replacedFrom?: number): string {
      // Backspace can consume the invisible prefix when the retained context is empty.
      // Forward that one deletion even though the textarea has no preceding character.
      if (!next.startsWith(sentinel)) {
        reset();
        return "\u007f";
      }

      // WebKit uses NBSP for keyboard-assisted/trailing spaces. Normalize before both
      // correction detection and diffing so retained context matches what reached the PTY.
      let text = next.slice(sentinel.length).replace(/\u00a0/g, " ");
      if (!literal) {
        text = text.replace(/[\u2018-\u201b]/g, "'")
          .replace(/[\u201c-\u201f]/g, '"')
          // Smart dashes replace two typed hyphens; preserve both in terminal commands.
          .replace(/[\u2013\u2014]/g, "--")
          .replace(/[\u2010-\u2012\u2015]/g, "-");

        // Captured WebKit shape: insertReplacementText data "." selects the trailing
        // space and substitutes ".", then a separate insertText adds the shortcut space.
        // Undo only that substitution. A typed period, including "word " then ".", is not it.
        if (context.endsWith(" ") && text === context.slice(0, -1) + ".") {
          text = context.slice(0, -1) + " ";
        }
      }

      const previousPoints = Array.from(context);
      const nextPoints = Array.from(text);
      let shared = 0;
      while (shared < previousPoints.length && shared < nextPoints.length
        && previousPoints[shared] === nextPoints[shared]) {
        shared++;
      }
      let output: string;
      const intoSealed = shared < sealed;
      const rewritesSealed = (replacedFrom !== undefined && replacedFrom < sealed)
        || (intoSealed && nextPoints.length !== shared);
      if (rewritesSealed) {
        // None of it is on the shell's line, so none of the rewrite is sent but the space it
        // ended with: the user typed that, or tapped a suggestion that carries it.
        output = text.endsWith(" ") && !context.endsWith(" ") ? " " : "";
        sealed = nextPoints.length;
      } else if (intoSealed) {
        // Backspace into sealed text: the user is deleting on the shell's line, whatever is there.
        output = "\u007f".repeat(previousPoints.length - shared);
        sealed = shared;
      } else {
        output = "\u007f".repeat(previousPoints.length - shared) + nextPoints.slice(shared).join("");
      }

      // Bound only after diffing: trimmed context has already reached the PTY and must
      // not turn into deletions. Trim to half capacity only when full: trimming one point
      // per key would reassign the textarea on every subsequent edit, losing native context.
      // Count code points so neither the limit nor the trim splits a surrogate pair.
      const lineStart = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
      const line = text.slice(lineStart);
      const linePoints = Array.from(line);
      const kept = linePoints.length > maxLength ? linePoints.slice(-maxLength / 2) : linePoints;
      context = kept.join("");
      sealed = Math.max(0, sealed - (nextPoints.length - kept.length));
      return output;
    },
  };
}
