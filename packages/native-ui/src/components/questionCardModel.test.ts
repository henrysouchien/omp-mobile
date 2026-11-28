/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import type { PendingQuestion } from "@omp-mobile/contracts";

import {
  buildApprovalCardView,
  buildQuestionCardView,
  changeQuestionCustomInput,
  derivePendingUserInputMaxHeight,
  questionDraftsToAnswers,
  selectQuestionOption,
  type QuestionDraft,
} from "./questionCardModel";

const database: PendingQuestion = {
  id: "db",
  header: "Storage",
  question: "Which database?",
  options: [{ label: "SQLite", description: "Embedded, zero setup" }, { label: "Postgres", description: "Postgres" }, "Other DB"],
  recommended: 0,
  allowCustom: true,
};

const features: PendingQuestion = {
  id: "features",
  question: "Which features?",
  options: ["Auth", "Billing", "Search"],
  multi: true,
  allowCustom: true,
};

const view = (
  questions: PendingQuestion[],
  drafts: Record<string, QuestionDraft> = {},
  extra: { submitting?: boolean; canCancel?: boolean; canStop?: boolean; disabledReason?: string } = {},
) =>
  buildQuestionCardView({
    questions,
    drafts,
    submitting: extra.submitting ?? false,
    canCancel: extra.canCancel ?? true,
    canStop: extra.canStop ?? false,
    ...(extra.disabledReason !== undefined ? { disabledReason: extra.disabledReason } : {}),
  });

describe("single select", () => {
  test("renders every option as a radio with its description, recommended badge and custom field", () => {
    const card = view([database]);
    const [question] = card.questions;
    expect(card.title).toBe("Fill in the pending answers");
    expect(question!.header).toBe("Storage");
    expect(question!.hint).toBeUndefined();
    expect(
      question!.options.map((option) => [option.label, option.description ?? null, option.recommended, option.role]),
    ).toEqual([
      ["SQLite", "Embedded, zero setup", true, "radio"],
      // A description that repeats the label is hidden (T3).
      ["Postgres", null, false, "radio"],
      ["Other DB", null, false, "radio"],
    ]);
    expect(question!.options[0]!.accessibilityLabel).toBe("SQLite, recommended, Embedded, zero setup");
    expect(question!.customInput).toMatchObject({ value: "", placeholder: "Or type a custom answer" });
  });

  test("submit stays disabled and secondary until the question is answered", () => {
    expect(view([database]).submit).toMatchObject({ label: "Submit answer", enabled: false, tone: "secondary" });
    const drafts = { db: selectQuestionOption(database, undefined, "Postgres") };
    const card = view([database], drafts);
    expect(card.submit).toMatchObject({ label: "Submit answer", enabled: true, tone: "primary" });
    expect(card.questions[0]!.options.filter((option) => option.selected).map((option) => option.label)).toEqual([
      "Postgres",
    ]);
  });

  test("selecting replaces the previous choice", () => {
    const first = selectQuestionOption(database, undefined, "SQLite");
    expect(selectQuestionOption(database, first, "Postgres").selected).toEqual(["Postgres"]);
    expect(selectQuestionOption(database, first, "SQLite").selected).toEqual(["SQLite"]);
  });

  test("while submitting the button reads Sending… and every action is disabled", () => {
    const card = view([database], { db: { selected: ["SQLite"], customInput: "" } }, { submitting: true });
    expect(card.submit).toMatchObject({ label: "Sending…", enabled: false });
    expect(card.cancel).toMatchObject({ label: "Cancel", enabled: false });
  });

  test("cancel renders only when the screen can cancel", () => {
    expect(view([database], {}, { canCancel: false }).cancel).toBeUndefined();
    expect(view([database]).cancel).toMatchObject({ label: "Cancel", enabled: true });
  });

  test("VoiceOver reads an option's preview after its description", () => {
    const deploy: PendingQuestion = {
      id: "deploy",
      question: "Where to deploy?",
      options: [
        { label: "Fly", preview: "fly deploy --remote-only" },
        { label: "Render", description: "Managed", preview: "render up" },
      ],
      recommended: 1,
      allowCustom: true,
    };
    expect(view([deploy]).questions[0]!.options.map((option) => option.accessibilityLabel)).toEqual([
      "Fly, fly deploy --remote-only",
      "Render, recommended, Managed, render up",
    ]);
  });
});

describe("multi select", () => {
  test("options are checkboxes that toggle independently", () => {
    let draft = selectQuestionOption(features, undefined, "Auth");
    draft = selectQuestionOption(features, draft, "Search");
    expect(draft.selected).toEqual(["Auth", "Search"]);
    draft = selectQuestionOption(features, draft, "Auth");
    expect(draft.selected).toEqual(["Search"]);

    const [question] = view([features], { features: draft }).questions;
    expect(question!.hint).toBe("Select one or more options.");
    expect(question!.options.map((option) => [option.label, option.role, option.selected])).toEqual([
      ["Auth", "checkbox", false],
      ["Billing", "checkbox", false],
      ["Search", "checkbox", true],
    ]);
  });

  test("custom text sits alongside selected options", () => {
    const draft = changeQuestionCustomInput(features, { selected: ["Billing"], customInput: "" }, "Exports");
    expect(draft).toEqual({ selected: ["Billing"], customInput: "Exports" });
    expect(selectQuestionOption(features, draft, "Auth")).toEqual({ selected: ["Billing", "Auth"], customInput: "Exports" });
  });

  test("with several questions, submit needs every one answered and says answers", () => {
    const partial = { db: { selected: ["SQLite"], customInput: "" } };
    expect(view([database, features], partial).submit).toMatchObject({ label: "Submit answers", enabled: false });
    const full = { ...partial, features: { selected: [], customInput: "Webhooks" } };
    expect(view([database, features], full).submit).toMatchObject({ label: "Submit answers", enabled: true });
  });
});

describe("custom input", () => {
  test("typing on a single-select question deselects the option; picking an option clears the text", () => {
    const picked = selectQuestionOption(database, undefined, "SQLite");
    const typed = changeQuestionCustomInput(database, picked, "DuckDB");
    expect(typed).toEqual({ selected: [], customInput: "DuckDB" });
    expect(selectQuestionOption(database, typed, "Postgres")).toEqual({ selected: ["Postgres"], customInput: "" });
  });

  test("blank text neither deselects nor answers", () => {
    const picked = selectQuestionOption(database, undefined, "SQLite");
    expect(changeQuestionCustomInput(database, picked, "  ").selected).toEqual(["SQLite"]);
    expect(view([database], { db: { selected: [], customInput: "   " } }).submit?.enabled).toBe(false);
  });

  test("custom text alone answers the question and is sent trimmed", () => {
    const drafts = { db: changeQuestionCustomInput(database, undefined, "  DuckDB ") };
    expect(view([database], drafts).submit?.enabled).toBe(true);
    expect(questionDraftsToAnswers([database], drafts)).toEqual([{ questionId: "db", selected: [], customInput: "DuckDB" }]);
  });

  test("a question without Other shows no field and ignores stray text", () => {
    const closed: PendingQuestion = { ...database, allowCustom: false };
    expect(view([closed]).questions[0]!.customInput).toBeUndefined();
    const drafts = { db: { selected: [], customInput: "DuckDB" } };
    expect(view([closed], drafts).submit?.enabled).toBe(false);
    expect(questionDraftsToAnswers([closed], drafts)).toBeNull();
  });

  test("answers follow question order and keep a non-blank note", () => {
    const drafts = {
      features: { selected: ["Auth"], customInput: "", note: "  soon " },
      db: { selected: ["SQLite"], customInput: "" },
    };
    expect(questionDraftsToAnswers([database, features], drafts)).toEqual([
      { questionId: "db", selected: ["SQLite"] },
      { questionId: "features", selected: ["Auth"], note: "soon" },
    ]);
  });
});

test("collapsed bar counts the questions", () => {
  expect(view([database])).toMatchObject({
    eyebrow: "User input needed",
    countLabel: "1 question",
    expandAccessibilityLabel: "Expand user input, 1 question",
  });
  expect(view([database, features])).toMatchObject({
    countLabel: "2 questions",
    expandAccessibilityLabel: "Expand user input, 2 questions",
  });
});

test("the collapsed bar's Stop pill appears only when the screen can stop, and waits while sending", () => {
  expect(view([database]).stop).toBeUndefined();
  expect(view([database], {}, { canStop: true }).stop).toMatchObject({ label: "Stop", enabled: true, accessibilityLabel: "Stop" });
  expect(view([database], {}, { canStop: true, submitting: true }).stop?.enabled).toBe(false);
  // Stopping the turn is still possible when the answer itself must come from the terminal.
  expect(view([database], {}, { canStop: true, disabledReason: "Answer in the terminal" }).stop?.enabled).toBe(true);
});

test("disabledReason lists the questions read-only with the terminal instruction and no controls", () => {
  const reason = "Answer in the terminal — this OMP was started before the bridge that answers questions";
  const card = view([database, features], { db: { selected: ["SQLite"], customInput: "x" } }, { disabledReason: reason });
  expect(card.readOnly).toBe(true);
  expect(card.disabledReason).toBe(reason);
  expect(card.submit).toBeUndefined();
  expect(card.cancel).toBeUndefined();
  expect(card.questions.map((question) => question.customInput)).toEqual([undefined, undefined]);
  expect(card.questions.map((question) => question.options.map((option) => option.label))).toEqual([
    ["SQLite", "Postgres", "Other DB"],
    ["Auth", "Billing", "Search"],
  ]);
  expect(card.questions.flatMap((question) => question.options).some((option) => option.selected)).toBe(false);
});

describe("approval card", () => {
  test("shows the tool and each reason line, with the terminal instruction in place of buttons", () => {
    const card = buildApprovalCardView({ title: "Run command", toolName: "bash", reason: "approvalMode: always-ask\n\n  writes files " });
    expect(card).toEqual({
      eyebrow: "Approval needed",
      title: "Run command",
      toolName: "bash",
      reasonLines: ["approvalMode: always-ask", "writes files"],
      disabledReason: "Approve or deny in the terminal",
    });
  });

  test("a caller's disabledReason and detail win", () => {
    expect(
      buildApprovalCardView({ title: "Edit", detail: " src/a.ts ", disabledReason: "Answer in the terminal" }),
    ).toEqual({ eyebrow: "Approval needed", title: "Edit", reasonLines: [], detail: "src/a.ts", disabledReason: "Answer in the terminal" });
  });
});

test("derivePendingUserInputMaxHeight clamps the space left above the keyboard to 160…560", () => {
  const base = { navigationHeaderHeight: 100, composerOverlapHeight: 40 };
  expect(derivePendingUserInputMaxHeight({ ...base, windowHeight: 844, keyboardHeight: 336 })).toBe(356);
  expect(derivePendingUserInputMaxHeight({ ...base, windowHeight: 1400, keyboardHeight: 0 })).toBe(560);
  expect(derivePendingUserInputMaxHeight({ ...base, windowHeight: 500, keyboardHeight: 336 })).toBe(160);
  expect(derivePendingUserInputMaxHeight({ ...base, windowHeight: 844, keyboardHeight: -20 })).toBe(560);
});
