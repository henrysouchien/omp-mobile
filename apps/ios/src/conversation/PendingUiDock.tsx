import { useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";

import type { AnswerDraft, OperationSupport } from "@omp-mobile/client-core";
import type { PendingAnswer, PendingQuestion, PendingUiEntry } from "@omp-mobile/contracts";
import {
  AppText,
  ApprovalCard,
  changeQuestionCustomInput,
  EMPTY_QUESTION_DRAFT,
  QuestionCard,
  questionDraftsToAnswers,
  selectQuestionOption,
  useTheme,
  type QuestionDraft,
} from "@omp-mobile/native-ui";

import { bridgeTooOld } from "../client/presentation";
import { PillButton } from "../ui/Buttons";

/** Answers of a select ask, as `omp.answer` carries them. */
export type SelectAnswers = Extract<PendingAnswer, { kind: "select" }>["answers"];

/** The pending ask the phone can answer now: OMP's select with its questions, answerable, on a live view. */
export function answerableQuestion(entries: readonly PendingUiEntry[], live: boolean): PendingUiEntry | null {
  if (!live) return null;
  return entries.find((entry) => entry.answerable && entry.kind === "select" && (entry.questions?.length ?? 0) > 0) ?? null;
}

/**
 * Why a pending question is answered in the terminal only. An OMP whose bridge predates the answer lane advertises
 * `omp.answer-ui` as "no host API" (or not at all): updating the extension is the fix; any other refusal
 * carries the bridge's own reason.
 */
function readOnlyReason(answerSupport: OperationSupport): string {
  if (answerSupport.support === "supported") return "Answer in the terminal";
  if (bridgeTooOld(answerSupport)) {
    return "Answer in the terminal — update the OMP Mobile extension and start a new OMP session to answer from the phone";
  }
  return `Answer in the terminal — ${answerSupport.reason}`;
}

/** A read-only prompt without OMP's ask questions (confirm/input) drawn as the one question it asks. */
function entryQuestions(entry: PendingUiEntry): PendingQuestion[] {
  if (entry.questions && entry.questions.length > 0) return entry.questions;
  return [{ id: entry.id, question: entry.title, options: entry.options ?? [], allowCustom: false }];
}

const NO_SELECTIONS: Readonly<Record<string, readonly string[]>> = {};
const NO_QUESTION_DRAFTS: Record<string, QuestionDraft> = {};
const noop = () => undefined;

export interface PendingUiDockProps {
  /** client-core `answerablePendingUi`: every pending prompt, none answerable while the view is stale. */
  readonly entries: readonly PendingUiEntry[];
  /** `answerableQuestion(entries, live)`: when set it owns the composer's slot. */
  readonly question: PendingUiEntry | null;
  readonly answerSupport: OperationSupport;
  readonly answerDrafts: ReadonlyMap<string, AnswerDraft>;
  readonly onChangeCustomInput: (interactionId: string, questionId: string, text: string) => void;
  /** The interaction whose answer is on the wire (or accepted and not yet dropped by OMP). */
  readonly submittingId: string | null;
  readonly onSubmit: (entry: PendingUiEntry, answers: SelectAnswers) => void;
  readonly onCancel: (entry: PendingUiEntry) => void;
  readonly onOpenTerminal: () => void;
  /** Stops OMP's turn (as the composer's Stop does); the question card offers it while OMP runs (T3 `onStopThread`). */
  readonly onStop?: () => void;
  /** Expanded question card cap (T3 `derivePendingUserInputMaxHeight`). */
  readonly maxHeight: number;
  /** Home-indicator padding while the card stands in for the composer. */
  readonly bottomInset: number;
}

/**
 * OMP's pending prompts above the composer (T3 `ThreadDetailScreen` pending slot). An answerable ask replaces the
 * composer with `QuestionCard`; anything else (tool approvals, asks this OMP cannot take from the phone, a stale
 * view) is a read-only card above the composer that says to answer in the terminal. One prompt shows at a time,
 * as OMP blocks on one; the card leaves only when OMP's `pending-ui` drops it.
 */
export function PendingUiDock({
  entries,
  question,
  answerSupport,
  answerDrafts,
  onChangeCustomInput,
  submittingId,
  onSubmit,
  onCancel,
  onOpenTerminal,
  onStop,
  maxHeight,
  bottomInset,
}: PendingUiDockProps) {
  const { space } = useTheme();
  /** Chosen option labels by interaction id, then question id (only the typed text is persisted). */
  const [selections, setSelections] = useState<Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>>({});
  /** Collapse is per prompt (T3 keys it by request id). */
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const entry = question ?? entries[0] ?? null;

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsedIds((ids) => {
      const next = new Set(ids);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  if (entry === null) return null;
  const more = entries.length - 1;
  const moreLine =
    more > 0 ? (
      <AppText variant="caption" tone="muted" style={{ paddingHorizontal: space[1] }}>
        {more === 1 ? "1 more prompt is waiting in OMP" : `${more} more prompts are waiting in OMP`}
      </AppText>
    ) : null;

  if (entry === question) {
    const questions = entry.questions ?? [];
    const chosen = selections[entry.id] ?? NO_SELECTIONS;
    const typed = answerDrafts.get(entry.id)?.customInputs;
    const drafts: Record<string, QuestionDraft> = {};
    for (const q of questions) drafts[q.id] = { selected: [...(chosen[q.id] ?? [])], customInput: typed?.[q.id] ?? "" };
    /** Selections stay in memory; typed "Other" text goes to the persisted answer drafts. */
    const change = (questionId: string, next: (q: PendingQuestion, previous: QuestionDraft) => QuestionDraft) => {
      const q = questions.find((candidate) => candidate.id === questionId);
      if (!q) return;
      const previous = drafts[questionId] ?? EMPTY_QUESTION_DRAFT;
      const updated = next(q, previous);
      setSelections((all) => ({ ...all, [entry.id]: { ...all[entry.id], [questionId]: updated.selected } }));
      if (updated.customInput !== previous.customInput) onChangeCustomInput(entry.id, questionId, updated.customInput);
    };
    return (
      <View style={{ paddingHorizontal: space[4], paddingBottom: bottomInset + space[3], gap: space[3] }}>
        {moreLine}
        <QuestionCard
          questions={questions}
          drafts={drafts}
          onSelectOption={(questionId, label) =>
            change(questionId, (q, previous) => selectQuestionOption(q, previous, label))
          }
          onChangeCustomInput={(questionId, text) =>
            change(questionId, (q, previous) => changeQuestionCustomInput(q, previous, text))
          }
          onSubmit={() => {
            // The card enables Submit only once every question is answered; `null` means it is not.
            const answers = questionDraftsToAnswers(questions, drafts);
            if (answers !== null) onSubmit(entry, answers);
          }}
          onCancel={() => onCancel(entry)}
          onStop={onStop}
          submitting={submittingId === entry.id}
          collapsed={collapsedIds.has(entry.id)}
          onToggleCollapsed={() => toggleCollapsed(entry.id)}
          maxHeight={maxHeight}
          testID="pending-question"
        />
      </View>
    );
  }

  // Tool approvals keep ApprovalCard's own "Approve or deny in the terminal": OMP offers no route for them.
  return (
    <View style={{ paddingHorizontal: space[4], paddingBottom: space[3], gap: space[3] }}>
      {moreLine}
      {entry.kind === "tool-approval" ? (
        <ApprovalCard
          title={entry.title}
          toolName={entry.toolName}
          reason={entry.reason}
          detail={entry.detail}
          testID="pending-approval"
        />
      ) : (
        <QuestionCard
          questions={entryQuestions(entry)}
          drafts={NO_QUESTION_DRAFTS}
          onSelectOption={noop}
          onChangeCustomInput={noop}
          onSubmit={noop}
          submitting={false}
          collapsed={collapsedIds.has(entry.id)}
          onToggleCollapsed={() => toggleCollapsed(entry.id)}
          onStop={onStop}
          disabledReason={readOnlyReason(answerSupport)}
          maxHeight={maxHeight}
          testID="pending-question-readonly"
        />
      )}
      <PillButton kind="secondary" label="Open terminal" onPress={onOpenTerminal} style={styles.start} />
    </View>
  );
}

const styles = StyleSheet.create({
  start: { alignSelf: "flex-start" },
});
