/** The composer's text selection in UTF-16 offsets (React Native `TextInput` selection); collapsed when start = end. */
export interface ComposerSelection {
  readonly start: number;
  readonly end: number;
}

/**
 * Whether iOS capitalization is off for this draft: a draft OMP reads as a slash command, a `!` shell line or a `$`
 * Python line (case-sensitive grammar from the first character), or a cursor inside an `@` file mention
 * (`@src/app.ts`, `@"My Notes/a b.md"`; the keyboard's smart quotes `“`/`”` count as `"`), so iOS never capitalizes a
 * command or a path while it is typed. Without a known selection only the draft-start rule applies. Autocorrect and
 * spell check are not governed by this: the composer keeps them on (T3 parity).
 */
export function inputAssistOff(value: string, selection?: ComposerSelection): boolean {
  if (/^\s*[/!$]/.test(value)) return true;
  if (!selection) return false;
  const beforeCursor = value.slice(0, Math.min(selection.end, value.length));
  // An unquoted mention runs to the cursor without whitespace; a quoted one may hold spaces until its closing quote.
  return /(?:^|\s)@(?:["“”][^"“”\n]*|\S*)$/.test(beforeCursor);
}
