import type { PendingQuestion, PendingUiOption } from "@omp-mobile/contracts";

/**
 * Pure state and view model behind `QuestionCard` / `ApprovalCard` (T3 `PendingUserInputCard`,
 * `pendingUserInputLayout.ts`, `lib/threadActivity.ts` draft rules). The components render these views 1:1, so the
 * views are what the tests pin; nothing here imports React Native.
 */

/** Per-question answer draft, keyed by `PendingQuestion.id`. `customInput` is OMP's "Other" text. */
export type QuestionDraft = { selected: string[]; customInput: string; note?: string };

export const EMPTY_QUESTION_DRAFT: QuestionDraft = Object.freeze({ selected: [], customInput: "" }) as QuestionDraft;

/** One answer of a `PendingAnswer` `select` (contracts `PendingAnswer`). */
export interface QuestionAnswer {
  readonly questionId: string;
  readonly selected: string[];
  readonly customInput?: string;
  readonly note?: string;
}

export function optionLabel(option: PendingUiOption): string {
  return typeof option === "string" ? option : option.label;
}

/**
 * Tap on an option. Multi-select toggles it (checkbox). Single-select makes it the only answer (radio) and clears the
 * "Other" text, because OMP's Other is an exclusive choice for single-select questions.
 */
export function selectQuestionOption(
  question: PendingQuestion,
  draft: QuestionDraft | undefined,
  label: string,
): QuestionDraft {
  const current = draft ?? EMPTY_QUESTION_DRAFT;
  if (question.multi) {
    const selected = current.selected.includes(label)
      ? current.selected.filter((value) => value !== label)
      : [...current.selected, label];
    return { ...current, selected };
  }
  return { ...current, selected: [label], customInput: "" };
}

/** Typing "Other" text. For single-select, non-blank text deselects the option (OMP's Other is exclusive). */
export function changeQuestionCustomInput(
  question: PendingQuestion,
  draft: QuestionDraft | undefined,
  text: string,
): QuestionDraft {
  const current = draft ?? EMPTY_QUESTION_DRAFT;
  if (!question.multi && text.trim() !== "") return { ...current, selected: [], customInput: text };
  return { ...current, customInput: text };
}

export function isQuestionAnswered(question: PendingQuestion, draft: QuestionDraft | undefined): boolean {
  if (!draft) return false;
  if (draft.selected.length > 0) return true;
  return question.allowCustom && draft.customInput.trim() !== "";
}

/** T3 `answers !== null`: submit is possible only once every question has a selection or custom text. */
export function areQuestionsAnswered(
  questions: readonly PendingQuestion[],
  drafts: Readonly<Record<string, QuestionDraft>>,
): boolean {
  return questions.length > 0 && questions.every((question) => isQuestionAnswered(question, drafts[question.id]));
}

/**
 * The `answers` of a `PendingAnswer` `select`, in question order; `null` until every question is answered. Blank
 * custom text and notes are dropped; kept text is trimmed.
 */
export function questionDraftsToAnswers(
  questions: readonly PendingQuestion[],
  drafts: Readonly<Record<string, QuestionDraft>>,
): QuestionAnswer[] | null {
  if (!areQuestionsAnswered(questions, drafts)) return null;
  return questions.map((question) => {
    const draft = drafts[question.id] ?? EMPTY_QUESTION_DRAFT;
    const customInput = question.allowCustom ? draft.customInput.trim() : "";
    const note = draft.note?.trim() ?? "";
    return {
      questionId: question.id,
      selected: [...draft.selected],
      ...(customInput !== "" ? { customInput } : {}),
      ...(note !== "" ? { note } : {}),
    };
  });
}

const PENDING_USER_INPUT_MAX_HEIGHT = 560;
const PENDING_USER_INPUT_MIN_HEIGHT = 160;
const PENDING_USER_INPUT_VERTICAL_GAP = 12;

/** T3 `QuestionCard` default max height when the screen passes none. */
export const QUESTION_CARD_MAX_HEIGHT = PENDING_USER_INPUT_MAX_HEIGHT;

/**
 * Reserve for a portrait iPhone keyboard with the QuickType bar until a real height has been observed (T3
 * `ESTIMATED_KEYBOARD_HEIGHT`). Overestimating only costs card height; underestimating overshoots on first open.
 */
export const ESTIMATED_KEYBOARD_HEIGHT = 336;

/** T3 `derivePendingUserInputMaxHeight`: min(560, max(160, window − keyboard − header − composer overlap − 12)). */
export function derivePendingUserInputMaxHeight(input: {
  readonly windowHeight: number;
  readonly keyboardHeight: number;
  readonly navigationHeaderHeight: number;
  readonly composerOverlapHeight: number;
}): number {
  const available =
    input.windowHeight -
    Math.max(0, input.keyboardHeight) -
    Math.max(0, input.navigationHeaderHeight) -
    Math.max(0, input.composerOverlapHeight) -
    PENDING_USER_INPUT_VERTICAL_GAP;
  return Math.min(PENDING_USER_INPUT_MAX_HEIGHT, Math.max(PENDING_USER_INPUT_MIN_HEIGHT, available));
}

const USER_INPUT_EYEBROW = "User input needed";
const CUSTOM_ANSWER_PLACEHOLDER = "Or type a custom answer";
const MULTI_SELECT_HINT = "Select one or more options.";

export interface QuestionOptionView {
  readonly key: string;
  readonly label: string;
  /** Hidden when it repeats the label (T3). */
  readonly description?: string;
  /** OMP's option preview text. */
  readonly preview?: string;
  readonly recommended: boolean;
  readonly selected: boolean;
  /** VoiceOver role: checkbox for multi-select, radio for single-select. */
  readonly role: "radio" | "checkbox";
  readonly accessibilityLabel: string;
}

export interface QuestionView {
  readonly id: string;
  readonly header?: string;
  /** The form text OMP attaches to this question (ADR-002), drawn above it. */
  readonly context?: string;
  readonly question: string;
  readonly multi: boolean;
  /** "Select one or more options." for multi-select, as T3 web. */
  readonly hint?: string;
  readonly options: readonly QuestionOptionView[];
  /** The "Other" field; absent when OMP offers none or the card is read-only. */
  readonly customInput?: { readonly value: string; readonly placeholder: string; readonly accessibilityLabel: string };
}

export interface QuestionCardAction {
  readonly label: string;
  readonly enabled: boolean;
  readonly accessibilityLabel: string;
  readonly accessibilityHint?: string;
}

export interface QuestionCardView {
  /** True when `disabledReason` is set: no option taps, no text field, no buttons. */
  readonly readOnly: boolean;
  readonly eyebrow: string;
  readonly title: string;
  /** "1 question" / "N questions" (collapsed bar). */
  readonly countLabel: string;
  readonly expandAccessibilityLabel: string;
  readonly collapseAccessibilityLabel: string;
  readonly disabledReason?: string;
  readonly questions: readonly QuestionView[];
  /** Primary when every question is answered (T3), secondary otherwise; absent when read-only. */
  readonly submit?: QuestionCardAction & { readonly tone: "primary" | "secondary" };
  readonly cancel?: QuestionCardAction;
  /** T3's Stop pill on the collapsed bar (`onStopThread`); present only when the screen can stop the turn. */
  readonly stop?: QuestionCardAction;
}

export interface QuestionCardViewInput {
  readonly questions: readonly PendingQuestion[];
  readonly drafts: Readonly<Record<string, QuestionDraft>>;
  readonly submitting: boolean;
  readonly canCancel: boolean;
  readonly canStop: boolean;
  readonly disabledReason?: string;
}

function optionView(
  question: PendingQuestion,
  draft: QuestionDraft | undefined,
  option: PendingUiOption,
  index: number,
  readOnly: boolean,
): QuestionOptionView {
  const label = optionLabel(option);
  const description = typeof option === "string" || option.description === label ? undefined : option.description;
  const preview = typeof option === "string" ? undefined : option.preview;
  const recommended = question.recommended === index;
  const selected = !readOnly && (draft?.selected.includes(label) ?? false);
  return {
    key: `${index}:${label}`,
    label,
    ...(description ? { description } : {}),
    ...(preview ? { preview } : {}),
    recommended,
    selected,
    role: question.multi ? "checkbox" : "radio",
    // VoiceOver reads everything the row shows, in visual order (the preview was missing).
    accessibilityLabel: [label, recommended ? "recommended" : null, description ?? null, preview ?? null]
      .filter(Boolean)
      .join(", "),
  };
}

export function buildQuestionCardView(input: QuestionCardViewInput): QuestionCardView {
  const readOnly = input.disabledReason !== undefined;
  const count = input.questions.length;
  const countLabel = `${count} question${count === 1 ? "" : "s"}`;
  const answered = areQuestionsAnswered(input.questions, input.drafts);
  const questions = input.questions.map((question): QuestionView => {
    const draft = input.drafts[question.id];
    const multi = question.multi === true;
    return {
      id: question.id,
      ...(question.header ? { header: question.header } : {}),
      ...(question.context ? { context: question.context } : {}),
      question: question.question,
      multi,
      ...(multi ? { hint: MULTI_SELECT_HINT } : {}),
      options: question.options.map((option, index) => optionView(question, draft, option, index, readOnly)),
      ...(question.allowCustom && !readOnly
        ? {
            customInput: {
              value: draft?.customInput ?? "",
              placeholder: CUSTOM_ANSWER_PLACEHOLDER,
              accessibilityLabel: `Custom answer${question.header ? ` for ${question.header}` : ""}`,
            },
          }
        : {}),
    };
  });
  const stop: QuestionCardAction | undefined = input.canStop
    ? {
        label: "Stop",
        enabled: !input.submitting,
        accessibilityLabel: "Stop",
        accessibilityHint: "Stops OMP's turn.",
      }
    : undefined;
  if (readOnly) {
    return {
      readOnly,
      eyebrow: USER_INPUT_EYEBROW,
      title: "OMP is waiting for an answer",
      countLabel,
      expandAccessibilityLabel: `Expand user input, ${countLabel}`,
      collapseAccessibilityLabel: "Collapse user input",
      disabledReason: input.disabledReason,
      questions,
      ...(stop ? { stop } : {}),
    };
  }
  const submitLabel = count === 1 ? "Submit answer" : "Submit answers";
  return {
    readOnly,
    eyebrow: USER_INPUT_EYEBROW,
    title: "Fill in the pending answers",
    countLabel,
    expandAccessibilityLabel: `Expand user input, ${countLabel}`,
    collapseAccessibilityLabel: "Collapse user input",
    questions,
    submit: {
      label: input.submitting ? "Sending…" : submitLabel,
      enabled: answered && !input.submitting,
      tone: answered ? "primary" : "secondary",
      accessibilityLabel: input.submitting ? "Sending answer" : submitLabel,
      ...(answered || input.submitting ? {} : { accessibilityHint: "Answer every question first." }),
    },
    ...(input.canCancel
      ? {
          cancel: {
            label: "Cancel",
            enabled: !input.submitting,
            accessibilityLabel: "Cancel question",
            accessibilityHint: "Stops OMP's turn, like Escape in the terminal.",
          },
        }
      : {}),
    ...(stop ? { stop } : {}),
  };
}

export const APPROVAL_DEFAULT_DISABLED_REASON = "Approve or deny in the terminal";

export interface ApprovalCardView {
  readonly eyebrow: string;
  readonly title: string;
  readonly toolName?: string;
  /** OMP's reason text, one entry per non-blank line. */
  readonly reasonLines: readonly string[];
  readonly detail?: string;
  /** Shown in place of Allow/Deny: OMP offers no phone route for approvals. */
  readonly disabledReason: string;
}

export function buildApprovalCardView(input: {
  readonly title: string;
  readonly toolName?: string;
  readonly reason?: string;
  readonly detail?: string;
  readonly disabledReason?: string;
}): ApprovalCardView {
  const reasonLines = (input.reason ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const detail = input.detail?.trim();
  return {
    eyebrow: "Approval needed",
    title: input.title,
    ...(input.toolName ? { toolName: input.toolName } : {}),
    reasonLines,
    ...(detail ? { detail } : {}),
    disabledReason: input.disabledReason ?? APPROVAL_DEFAULT_DISABLED_REASON,
  };
}
