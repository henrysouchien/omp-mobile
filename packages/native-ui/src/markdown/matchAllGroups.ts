/**
 * Hermes (React Native 0.86.3, iOS) yields `String.prototype.matchAll` results without `groups`: named captures
 * are present on `RegExp.prototype.exec` results but `groups` is `undefined` on matchAll's. Shiki's JavaScript
 * engine converts Oniguruma grammars with `oniguruma-to-es`, whose `regex-utilities` helpers destructure
 * `match.groups.$skip` from matchAll. Every pattern with a possessive quantifier (most of the bash grammar) then
 * throws, and those fences render plain.
 */

/** Spec `String.prototype.matchAll` over a global RegExp, built on `exec` so each match keeps its `groups`. */
export function* matchAllWithGroups(input: string, regexp: RegExp): Generator<RegExpExecArray, void, undefined> {
  if (!regexp.global) throw new TypeError("matchAll requires a global RegExp");
  const Species = (regexp.constructor as RegExpConstructor | undefined) ?? RegExp;
  const matcher = new Species(regexp, regexp.flags);
  matcher.lastIndex = regexp.lastIndex;
  const fullUnicode = regexp.unicode || regexp.flags.includes("v");
  for (;;) {
    const match = matcher.exec(input);
    if (match === null) return;
    yield match;
    if (match[0] === "") {
      // AdvanceStringIndex: step over a whole surrogate pair in unicode mode.
      const index = matcher.lastIndex;
      const code = input.codePointAt(index);
      matcher.lastIndex = index + (fullUnicode && code !== undefined && code > 0xffff ? 2 : 1);
    }
  }
}

/** Replaces the host's `matchAll` with `matchAllWithGroups` for RegExp arguments when the host drops `groups`. */
export function installMatchAllGroupsFix(): void {
  const probe = "a".matchAll(/(?<g>a)/g).next().value;
  if (probe?.groups !== undefined) return;
  const hostMatchAll = String.prototype.matchAll;
  Object.defineProperty(String.prototype, "matchAll", {
    configurable: true,
    writable: true,
    // Non-RegExp arguments (strings) have no named groups; the host handles them.
    value: function matchAll(this: unknown, regexp: RegExp) {
      return regexp instanceof RegExp ? matchAllWithGroups(String(this), regexp) : hostMatchAll.call(String(this), regexp);
    },
  });
}
