import { describe, expect, test } from "bun:test";
import {
  choiceValue,
  defaultFormData,
  extractAskHtml,
  fieldError,
  formAnswers,
  formatFormResultText,
  htmlFormToPendingQuestions,
  parseHtmlForm,
  textValue,
} from "../src";

describe("OMP 19.0 HTML form ask parser & formatter", () => {
  test("parses fieldsets, radio/checkbox groups, select, text/number, hidden inputs and defaults", () => {
    const html = `
      <form>
        <input type="hidden" name="token" value="abc">
        <fieldset>
          <legend>Deployment</legend>
          <p>Target environment?</p>
          <label><input type="radio" name="env" value="staging" checked> Staging &mdash; safe</label>
          <label><input type="radio" name="env" value="prod"> Production</label>
        </fieldset>
        <fieldset>
          <legend>Checks</legend>
          <label><input type="checkbox" name="checks" value="lint" checked> Lint</label>
          <label><input type="checkbox" name="checks" value="unit"> Unit tests</label>
          <label><input type="checkbox" name="checks" value="e2e" disabled> E2E</label>
        </fieldset>
        <label for="region">Region</label>
        <select id="region" name="region">
          <option value="us-east">US East</option>
          <option value="eu-west" selected>EU West</option>
        </select>
        <label>Retries <input type="number" name="retries" value="2" min="0" max="5" required></label>
        <label>Notes <textarea name="notes" placeholder="Optional"></textarea></label>
      </form>
    `;

    const form = parseHtmlForm(html);
    expect(form.hidden).toEqual([["token", "abc"]]);
    expect(form.fields.map((f) => [f.name, f.kind, f.question])).toEqual([
      ["env", "choice", "Target environment?"],
      ["checks", "choice", "Checks"],
      ["region", "choice", "Region"],
      ["retries", "text", "Retries"],
      ["notes", "text", "Notes"],
    ]);

    expect(defaultFormData(form)).toEqual({
      token: "abc",
      env: "staging",
      checks: ["lint"],
      region: "eu-west",
      retries: 2,
      notes: "",
    });

    const pending = htmlFormToPendingQuestions(form);
    expect(pending).toEqual([
      {
        id: "env",
        question: "Target environment?",
        header: "Deployment",
        options: ["Staging — safe", "Production"],
        recommended: 0,
        allowCustom: true,
      },
      {
        id: "checks",
        question: "Checks",
        options: ["Lint", "Unit tests"],
        multi: true,
        allowCustom: true,
      },
      {
        id: "region",
        question: "Region",
        options: ["US East", "EU West"],
        recommended: 1,
        allowCustom: false,
      },
      {
        id: "retries",
        question: "Retries",
        options: [],
        allowCustom: true,
      },
      {
        id: "notes",
        question: "Notes",
        options: [],
        allowCustom: true,
      },
    ]);

    const submitted = {
      token: "abc",
      env: "canary",
      checks: ["lint", "unit", "smoke"],
      region: "us-east",
      retries: textValue(form.fields[3] as Extract<(typeof form.fields)[number], { kind: "text" }>, "3"),
      notes: "ship carefully",
    };
    expect(formAnswers(form, submitted)).toEqual([
      { name: "env", question: "Target environment?", answer: "Other: canary" },
      { name: "checks", question: "Checks", answer: "Lint, Unit tests, Other: smoke" },
      { name: "region", question: "Region", answer: "US East" },
      { name: "retries", question: "Retries", answer: "3" },
      { name: "notes", question: "Notes", answer: "ship carefully" },
    ]);
    expect(
      formatFormResultText(submitted, [
        { name: "region", question: "Region", option: "US East", value: "us-east", text: "closest" },
      ]),
    ).toBe(
      `User answers:\n${JSON.stringify(submitted, null, 2)}\nOption notes:\n- Region: US East [region="us-east"] — closest`,
    );
  });

  test("validates required, numeric bounds, email, url, and suppresses automatic Other when already present", () => {
    const form = parseHtmlForm(`
      <form>
        <fieldset>
          <legend>Choice</legend>
          <label><input type="radio" name="c" value="a" required> A</label>
          <label><input type="radio" name="c" value="other"> Other option</label>
        </fieldset>
        <label>Count <input type="number" name="n" min="1" max="10" required></label>
        <label>Email <input type="email" name="mail"></label>
        <label>Link <input type="url" name="link"></label>
      </form>
    `);
    const [choice, num, mail, link] = form.fields;
    expect(choice?.kind === "choice" && choice.other).toBe(false);
    expect(fieldError(choice!, undefined)).toBe("Required");
    expect(choiceValue(choice as Extract<typeof choice, { kind: "choice" }>, new Set([0]))).toBe("a");
    expect(fieldError(num!, "")).toBe("Required");
    expect(fieldError(num!, 0)).toBe("Must be at least 1");
    expect(fieldError(num!, 11)).toBe("Must be at most 10");
    expect(fieldError(num!, 5)).toBeUndefined();
    expect(fieldError(mail!, "bad")).toBe("Enter an email address");
    expect(fieldError(mail!, "a@b.co")).toBeUndefined();
    expect(fieldError(link!, "not-a-url")).toBe("Enter a full URL");
    expect(fieldError(link!, "https://example.com")).toBeUndefined();
  });

  test("extractAskHtml handles string, { html }, and legacy { questions }", () => {
    expect(extractAskHtml("<form><input name='x'></form>")).toBe("<form><input name='x'></form>");
    expect(extractAskHtml({ html: "<form><input name='x'></form>" })).toBe("<form><input name='x'></form>");
    const converted = extractAskHtml({
      questions: [{ id: "q", question: "Pick one?", options: [{ label: "A", description: "fast" }, { label: "B" }], recommended: 0 }],
    });
    expect(converted).toContain('<fieldset><legend>Pick one?</legend>');
    expect(converted).toContain('value="A" checked> A — fast</label>');
    expect(extractAskHtml({ questions: [] })).toBeUndefined();
  });

  test("each question carries the form text around it once: before it, between its options, after the last", () => {
    const form = parseHtmlForm(`
      <form>
        <p>The migration touches <code>users</code> and <b>cannot</b> be undone.</p>
        <ul><li>Staging was migrated on Monday</li><li>Prod has 2M rows</li></ul>
        <fieldset>
          <legend>Rollout</legend>
          <p>Where should it run first?</p>
          <label><input type="radio" name="env" value="staging" checked> Staging</label>
          <p>Prod needs a maintenance window.</p>
          <label><input type="radio" name="env" value="prod"> Prod</label>
        </fieldset>
        <table><tr><th>Step</th><th>Time</th></tr><tr><td>Backfill</td><td>40 min</td></tr></table>
        <pre>ALTER TABLE users
  ADD COLUMN plan text;</pre>
        <img src="plan.png" alt="Plan diagram">
        <label>Window <input type="text" name="window"></label>
        <p>Nothing runs until you submit.</p>
      </form>
    `);
    expect(htmlFormToPendingQuestions(form)).toEqual([
      {
        id: "env",
        question: "Where should it run first?",
        header: "Rollout",
        context:
          "The migration touches users and cannot be undone.\n\n- Staging was migrated on Monday\n- Prod has 2M rows\n\nProd needs a maintenance window.",
        options: ["Staging", "Prod"],
        recommended: 0,
        allowCustom: true,
      },
      {
        id: "window",
        question: "Window",
        context: "Step | Time\nBackfill | 40 min\n\nALTER TABLE users\n  ADD COLUMN plan text;\n\nNothing runs until you submit.",
        options: [],
        allowCustom: true,
      },
    ]);
  });

  test("a form whose only text is its questions carries no context", () => {
    const form = parseHtmlForm(`
      <form>
        <fieldset><legend>Database</legend>
          <label><input type="radio" name="db" value="sqlite"> SQLite</label>
          <label><input type="radio" name="db" value="pg"> Postgres</label>
        </fieldset>
        <p>Which checks?</p>
        <label><input type="checkbox" name="checks" value="lint"> Lint</label>
        <label><input type="checkbox" name="checks" value="unit"> Unit</label>
      </form>
    `);
    expect(htmlFormToPendingQuestions(form).map((question) => "context" in question)).toEqual([false, false]);
  });
});
