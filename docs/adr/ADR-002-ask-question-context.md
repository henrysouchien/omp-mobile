# ADR-002: Ask questions carry their form context to the phone

- **Status:** Accepted, 2026-11-26
- **Scope:** OMP `ask` calls shown on the phone (`PendingUiEntry` `select` with `questions`). Phone ↔ companion wire,
  companion projection, question card. No bridge change.

## Problem

OMP 19 asks with an HTML form. Its tool description tells the agent to put what the user needs to decide inside the
form: paragraphs, lists, tables, code. The terminal draws all of it. The phone showed only each field's question,
options and preselection, so a user answering from the phone decided without the findings and trade-offs the agent
wrote. Observed 2026-11-26 on OMP 19.2.1: a `<p>` instruction above a radio group reached the terminal dialog and not
the phone.

Cause: `parseHtmlForm` (`packages/contracts/src/ask-form.ts`) reads that text but keeps it only as the fallback
question of an unlabelled field; `PendingQuestion` has no field for it.

## Decision

1. **A question's context is what OMP itself says it is.** OMP has a host that asks a form one field at a time
   (`askFieldByField`, `tools/ask.ts`) and defines the text each field's prompt carries: `fieldContexts`
   (`tools/html-form/data.ts`, v19.2.1). The phone is that kind of host, so `ask-form.ts` (already a mirror of OMP's
   `parse.ts` and `data.ts`) mirrors `fieldContexts`:
   - section titles and context blocks since the previous named field belong to the next named field;
   - text between a radio/checkbox group's own options belongs to that group, unless another named field sits among
     those options;
   - text after the last named field belongs to the last named field;
   - text that already is the field's question is left out, so it shows once;
   - context blocks are paragraphs and headings, lists (`- item` / `1. item`), preformatted text, and tables without
     controls (cells joined by ` | `, one row per line), as plain text; parts are separated by a blank line.

   One deliberate difference: the phone shows a section title as the question's `header`, so a part equal to the
   header is left out too.
2. **Wire:** `PendingQuestion.context?: string` (non-empty plain text; absent when the field has none). Optional and
   additive; `ProtocolVersion` stays 1. Legacy `{ questions }` asks have no context to carry.
3. **Projection stays in the companion.** `htmlFormToPendingQuestions` copies the parsed field's context. The bridge
   keeps sending raw `tool_execution_start` events and is not rebuilt; running OMP sessions need no restart.
4. **Phone:** `QuestionCard` draws the context above the question text, under the header, in the secondary footnote
   style, in both the answerable and the read-only card. Order follows OMP's field-by-field prompt
   (`context`, blank line, question).

## Why this fits the architecture

- **Typed data, never terminal paint** (ADR-001, `projection/entries.ts`): the phone gets text the companion derived,
  not HTML to lay out. The phone has no HTML parser and gains none.
- **Layers** (ADR-001): OMP semantics live in `contracts` (shared by bridge and companion), the wire shape in
  `contracts`, the view in `native-ui`'s pure model, and `apps/ios` only passes entries through.
- **One projection of a form:** the bridge's answer resolution and the companion's pending questions read the same
  `parseHtmlForm` output, so question ids, labels and context cannot disagree.
- **Upstream as the reference:** the rule is OMP's, cited by file and version, so a later OMP change is a diff against
  `data.ts`, not a redesign.

## Rejected alternatives

- **Markdown or structured blocks on the wire** (spans, lists, tables as typed nodes). Keeps emphasis and table
  layout, but needs a new strict schema tree and a new renderer, or a Markdown escaper for model-written text. OMP's
  own fallback is plain text; the phone can adopt richer blocks later behind a new optional field.
- **One context string per ask** (entry-level). Loses which question a paragraph belongs to in a multi-question form.
- **Reusing `PendingUiEntry.detail`.** It already means "N questions" for asks and is not drawn by the question card.
- **Sending the form HTML to the phone.** Moves OMP parsing into the app and breaks "typed data".

## Limits

- Pictures (`<img>`, inline `<svg>`) are not carried, as in OMP's `blockText`; the phone gives no hint that one exists.
- Inline emphasis (`<code>`, `<strong>`, `<em>`) is flattened; preformatted text is not drawn monospaced.
- The settled ask card in the transcript (`ToolCallView` `ask`) is unchanged: questions and answers only.
- No size cap: the form is model output and is held only while the ask is pending.

## Compatibility and rollout

The app parses companion messages strictly, so an app without `context` rejects a frame that carries it (the whole
pending-UI event or snapshot). The wire guard cannot help: it validates against the companion's own schema. Order
(INSTALL.md, Upgrade): install the app build first, then deploy the companion release
(`ompm install-service --sha <commit>`). A new app with an old companion is unaffected. Until app readers tolerate unknown fields,
every added field has this constraint.

## Verification

- `packages/contracts/test/ask-form.test.ts`: context derivation (leading paragraph, list/pre/table text, text between
  questions, trailing text, between-option text, no repeat of question or header) and its projection to
  `PendingQuestion`.
- Phone: an ask with a context paragraph, answered on the device.
