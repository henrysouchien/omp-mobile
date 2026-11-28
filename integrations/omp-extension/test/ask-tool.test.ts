/**
 * The bridge's `ask` override against a fake OMP: the phone path returns what OMP's native ask returns for the same
 * choices, the terminal path passes through untouched, and every settle path (terminal, phone, cancel, outer abort,
 * withdraw) leaves one registration and one onPending/onSettled pair behind.
 */
import { expect, test } from "bun:test";
import type { PendingAnswer } from "@omp-mobile/contracts";
import { createAskOverride, probeAskSurfaces, type AskRenderer } from "../src/ask-tool";

const renderer: AskRenderer = { renderCall: () => ({}), renderResult: () => ({}) };

/** The native ask's parameters as OMP sends them since 19.0: one HTML `<form>`. */
const ASK_PARAMETERS = {
  type: "object",
  properties: {
    html: { type: "string", description: "one HTML <form>" },
  },
  required: ["html"],
};

class FakeAskTool {
  readonly label = "Ask";
  readonly description = "Ask the user to fill in a form";
  readonly parameters: unknown = structuredClone(ASK_PARAMETERS);
  readonly loadMode = "discoverable";
  readonly lenientArgValidation = true;
}

const SINGLE = {
  html: `<form><fieldset><legend>Which database?</legend>
    <label><input type="radio" name="storage" value="sqlite"> SQLite</label>
    <label><input type="radio" name="storage" value="postgres"> Postgres</label>
  </fieldset></form>`,
};
const PICK_SQLITE: PendingAnswer = { kind: "select", answers: [{ questionId: "storage", selected: ["SQLite"] }] };

/** A native ask whose dialog stays up until settled from the test or aborted through its signal (untilAborted). */
function harness(options: { kind?: string; hasUI?: boolean; hasNativeTool?: boolean; invokeTool?: boolean } = {}) {
  const sessionManager = {};
  const events: string[] = [];
  const activeTools = ["read", "bash"];
  const setActiveCalls: string[][] = [];
  const nativeCalls: Array<{
    params: unknown;
    signal: AbortSignal | undefined;
    resolve(result: unknown): void;
  }> = [];
  let aborts = 0;
  const invokeTool =
    options.invokeTool === false
      ? undefined
      : (params: unknown, invokeOptions?: { signal?: AbortSignal }) => {
          const { promise, resolve, reject } = Promise.withResolvers<unknown>();
          const signal = invokeOptions?.signal;
          nativeCalls.push({ params, signal, resolve });
          // OMP's untilAborted: the dialog closes and the native ask rejects.
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("Ask input was cancelled"), { name: "ToolAbortError" })), {
            once: true,
          });
          return promise;
        };
  const session = {
    sessionManager,
    extensionRunner: {
      hasNativeTool: (name: string) => name === "ask" && options.hasNativeTool !== false,
      // The context OMP hands a re-registered built-in's execute (extensions/wrapper.ts).
      createContext: (_model: unknown, delegation?: { toolName: string }) => ({ invokeTool: delegation?.toolName === "ask" ? invokeTool : undefined }),
    },
  };
  const api = {
    pi: {
      AskTool: FakeAskTool,
      AgentRegistry: { global: () => ({ get: (id: string) => (id === "Main" ? { session } : undefined) }) },
    },
    registerTool: () => {},
    getActiveTools: () => [...activeTools],
    setActiveTools: async (names: string[]) => {
      setActiveCalls.push(names);
    },
  };
  const override = createAskOverride(
    api,
    {
      onPending: (id) => events.push(`pending:${id}`),
      onSettled: (id) => events.push(`settled:${id}`),
    },
    { renderer },
  );
  const ctx = {
    hasUI: options.hasUI ?? true,
    agent: { kind: options.kind ?? "main", id: "Main" },
    sessionManager,
    abort: () => {
      aborts += 1;
    },
    invokeTool,
  };
  const definition = override.definition as {
    defaultInactive: boolean;
    execute(id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown): Promise<unknown>;
  };
  const activated = override.activate(ctx, api);
  const execute = (id: string, params: unknown, signal?: AbortSignal) => definition.execute(id, params, signal, undefined, ctx);
  return { api, session, override, definition, activated, execute, events, nativeCalls, setActiveCalls, aborts: () => aborts };
}

test("a phone answer returns the native result for the same choices and closes the terminal dialog; an answer the form does not allow stays pending", async () => {
  const html = `
    <form>
      <input type="hidden" name="ctx" value="v1">
      <fieldset>
        <legend>Deploy target?</legend>
        <label><input type="radio" name="env" value="staging" checked> Staging</label>
        <label><input type="radio" name="env" value="prod"> Production</label>
      </fieldset>
      <fieldset>
        <legend>Checks</legend>
        <label><input type="checkbox" name="checks" value="lint"> Lint</label>
        <label><input type="checkbox" name="checks" value="test"> Test</label>
      </fieldset>
      <label>Region <select name="region"><option value="us">US</option><option value="eu">EU</option></select></label>
      <label>Retries <input type="number" name="retries" min="1" max="5" required></label>
    </form>
  `;
  const h = harness();
  const running = h.execute("call-1", { html });
  expect(h.override.pending()).toEqual([{ toolCallId: "call-1", params: { html } }]);

  // Each carries the required `retries`, so only the named fault makes it invalid.
  const retries = { questionId: "retries", selected: [], customInput: "3" };
  const invalid: Record<string, PendingAnswer> = {
    "an option the form does not have": { kind: "select", answers: [retries, { questionId: "env", selected: ["Heroku"] }] },
    "a field the form does not have": { kind: "select", answers: [retries, { questionId: "nope", selected: ["Staging"] }] },
    "two options of a radio group": { kind: "select", answers: [retries, { questionId: "env", selected: ["Staging", "Production"] }] },
    "a radio option together with typed text": { kind: "select", answers: [retries, { questionId: "env", selected: ["Staging"], customInput: "canary" }] },
    "the same field answered twice": {
      kind: "select",
      answers: [retries, { questionId: "env", selected: ["Staging"] }, { questionId: "env", selected: ["Production"] }],
    },
    "typed text on a <select>": { kind: "select", answers: [retries, { questionId: "region", selected: [], customInput: "ap" }] },
    "a number outside min/max": { kind: "select", answers: [{ questionId: "retries", selected: [], customInput: "99" }] },
    "a required field left out": { kind: "select", answers: [{ questionId: "env", selected: ["Production"] }] },
  };
  for (const [fault, answer] of Object.entries(invalid)) expect([fault, h.override.answer("call-1", answer)]).toEqual([fault, "invalid"]);
  expect(h.override.pending().map((p) => p.toolCallId)).toEqual(["call-1"]);
  expect(h.nativeCalls[0]?.signal?.aborted).toBe(false);

  const valid: PendingAnswer = {
    kind: "select",
    answers: [
      { questionId: "env", selected: ["Production"], note: "roll out slowly" },
      { questionId: "checks", selected: ["Lint"], customInput: "smoke" },
      { questionId: "region", selected: ["EU"] },
      retries,
    ],
  };
  expect(h.override.answer("call-1", valid)).toBe("settled");
  const expectedData = { ctx: "v1", env: "prod", checks: ["lint", "smoke"], region: "eu", retries: 3 };
  expect(await running).toEqual({
    content: [
      {
        type: "text",
        text: `User answers:
${JSON.stringify(expectedData, null, 2)}
Option notes:
- Deploy target?: Production [env="prod"] — roll out slowly`,
      },
    ],
    details: {
      answers: [
        { name: "env", question: "Deploy target?", answer: "Production" },
        { name: "checks", question: "Checks", answer: "Lint, Other: smoke" },
        { name: "region", question: "Region", answer: "EU" },
        { name: "retries", question: "Retries", answer: "3" },
      ],
      notes: [{ name: "env", question: "Deploy target?", option: "Production", value: "prod", text: "roll out slowly" }],
    },
  });
  expect(h.nativeCalls[0]?.signal?.aborted).toBe(true);
  expect(h.events).toEqual(["pending:call-1", "settled:call-1"]);
  expect(h.override.pending()).toEqual([]);
  expect(h.override.answer("call-1", valid)).toBe("not-pending");
});

test("a call in the older questions[] form is offered to the phone as the form OMP turns it into", async () => {
  const h = harness();
  const params = { questions: [{ id: "storage", question: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres" }] }] };
  const running = h.execute("call-1", params);
  expect(h.events).toEqual(["pending:call-1"]);
  expect(h.nativeCalls[0]?.params).toBe(params);
  expect(h.override.answer("call-1", PICK_SQLITE)).toBe("settled");
  expect(await running).toMatchObject({ details: { answers: [{ name: "storage", question: "Which database?", answer: "SQLite" }] } });
});

test("a terminal answer passes through untouched and later phone answers find nothing pending", async () => {
  const h = harness();
  const running = h.execute("call-1", SINGLE);
  const native = { content: [{ type: "text", text: 'User answers:\n{\n  "storage": "postgres"\n}' }], details: { answers: [] } };
  h.nativeCalls[0]?.resolve(native);
  expect(await running).toBe(native);
  expect(h.override.answer("call-1", PICK_SQLITE)).toBe("not-pending");
  expect(h.override.cancel("call-1")).toBe("not-pending");
  expect(h.events).toEqual(["pending:call-1", "settled:call-1"]);
});

test("a phone cancel is OMP's user cancel: the turn is aborted and the call fails like Esc", async () => {
  const h = harness();
  const running = h.execute("call-1", SINGLE);
  expect(h.override.cancel("call-1")).toBe("settled");
  const error = await running.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toMatchObject({ name: "ToolAbortError", message: "Ask tool was cancelled by the user" });
  expect(h.aborts()).toBe(1);
  expect(h.nativeCalls[0]?.signal?.aborted).toBe(true);
  expect(h.events).toEqual(["pending:call-1", "settled:call-1"]);
  // A `cancel` answer takes the same route.
  const again = harness();
  const second = again.execute("call-2", SINGLE);
  expect(again.override.answer("call-2", { kind: "cancel" })).toBe("settled");
  await expect(second).rejects.toMatchObject({ message: "Ask tool was cancelled by the user" });
  expect(again.aborts()).toBe(1);
});

test("an outer abort (turn abort, session switch, shutdown) withdraws the phone registration", async () => {
  const h = harness();
  const outer = new AbortController();
  const running = h.execute("call-1", SINGLE, outer.signal);
  outer.abort();
  await expect(running).rejects.toMatchObject({ name: "ToolAbortError", message: "Ask input was cancelled" });
  expect(h.aborts()).toBe(0);
  expect(h.override.pending()).toEqual([]);
  expect(h.events).toEqual(["pending:call-1", "settled:call-1"]);
  expect(h.override.answer("call-1", PICK_SQLITE)).toBe("not-pending");
});

test("a call with no form control to answer goes straight to the native tool and is never offered to the phone", async () => {
  for (const params of [{}, { html: "<form><p>No inputs</p></form>" }, { html: "" }, { questions: [] }]) {
    const h = harness();
    const running = h.execute("call-1", params);
    expect(h.events).toEqual([]);
    expect(h.override.pending()).toEqual([]);
    expect(h.nativeCalls[0]?.params).toBe(params);
    const native = { content: [{ type: "text", text: "Error: …" }], details: {} };
    h.nativeCalls[0]?.resolve(native);
    expect(await running).toBe(native);
  }
});

test("only a main session with UI and a native ask is owned; others run the native ask alone", async () => {
  const main = harness();
  expect(main.definition.defaultInactive).toBe(true);
  expect(main.activated).toBe(true);
  expect(main.setActiveCalls).toEqual([["read", "bash", "ask"]]);

  for (const options of [{ kind: "sub" }, { hasUI: false }, { hasNativeTool: false }]) {
    const h = harness(options);
    expect(h.activated).toBe(false);
    expect(h.setActiveCalls).toEqual([]);
    const running = h.execute("call-1", SINGLE);
    expect(h.events).toEqual([]);
    h.nativeCalls[0]?.resolve({ content: [], details: {} });
    await running;
  }
});

test("without a native ask to delegate to the call fails closed like OMP's headless ask", async () => {
  const h = harness({ invokeTool: false });
  // OMP would hand the override no `ctx.invokeTool`, so it never takes ask over.
  expect(h.activated).toBe(false);
  await expect(h.execute("call-1", SINGLE)).rejects.toMatchObject({
    name: "ToolAbortError",
    message: "Ask tool requires interactive mode",
  });
  expect(h.aborts()).toBe(1);
});

test("withdrawAll forgets phone registrations without touching the terminal dialog", async () => {
  const h = harness();
  const running = h.execute("call-1", SINGLE);
  h.override.withdrawAll();
  expect(h.override.pending()).toEqual([]);
  expect(h.override.answer("call-1", PICK_SQLITE)).toBe("not-pending");
  expect(h.nativeCalls[0]?.signal?.aborted).toBe(false);
  const native = { content: [{ type: "text", text: "User answers:\n{}" }], details: {} };
  h.nativeCalls[0]?.resolve(native);
  expect(await running).toBe(native);
  expect(h.events).toEqual(["pending:call-1"]);
});

/** An `AskTool` like OMP's with `patch` over its fields (`undefined` drops one). */
function askToolWith(patch: Record<string, unknown>) {
  return class {
    constructor() {
      Object.assign(this, new FakeAskTool(), patch);
    }
  };
}

/** What `ask` took before OMP 19.0, which is below the supported floor. */
const QUESTIONS_PARAMETERS = {
  type: "object",
  properties: { questions: { type: "array", items: { type: "object", properties: { id: { type: "string" }, question: { type: "string" } } } } },
  required: ["questions"],
};

test("an OMP without AskTool, or whose ask does not take an HTML form, gets no override", () => {
  const events = { onPending: () => {}, onSettled: () => {} };
  expect(() => createAskOverride({ pi: {} }, events)).toThrow("ask override unavailable: api.pi.AskTool missing");
  for (const parameters of [{ type: "object" }, QUESTIONS_PARAMETERS]) {
    expect(() => createAskOverride({ pi: { AskTool: askToolWith({ parameters }) } }, events)).toThrow(
      "ask override unavailable: AskTool.parameters html missing",
    );
  }
});

test("the override carries render hooks only where the host OMP exports its ask renderer", () => {
  const events = { onPending: () => {}, onSettled: () => {} };
  const api = { pi: { AskTool: FakeAskTool } };
  // This workspace serves no `@oh-my-pi/pi-tui` renderer, like OMP 19.2+: OMP then draws its generic tool card.
  const plain = createAskOverride(api, events).definition as Record<string, unknown>;
  expect(["renderCall" in plain, "renderResult" in plain, typeof plain.execute]).toEqual([false, false, "function"]);
  const drawn = createAskOverride(api, events, { renderer }).definition as Record<string, unknown>;
  expect([typeof drawn.renderCall, typeof drawn.renderResult]).toEqual(["function", "function"]);
});

test("the ask self-check names each missing surface; a complete OMP has none", () => {
  const { api, session } = harness();
  const probe = (patch: Record<string, unknown> = {}, onSession: unknown = session) => probeAskSurfaces({ ...api, ...patch }, onSession);
  const withAskTool = (tool: unknown) => probe({ pi: { ...api.pi, AskTool: tool } });

  expect(probe()).toEqual([]);
  for (const name of ["registerTool", "getActiveTools", "setActiveTools"]) expect(probe({ [name]: undefined })).toEqual([`api.${name}`]);

  expect(withAskTool(undefined)).toEqual(["api.pi.AskTool"]);
  expect(
    withAskTool(
      class {
        constructor() {
          throw new Error("needs a session");
        }
      },
    ),
  ).toEqual(["api.pi.AskTool"]);
  for (const field of ["label", "description", "loadMode"]) expect(withAskTool(askToolWith({ [field]: undefined }))).toEqual([`AskTool.${field}`]);
  for (const parameters of [{ type: "object" }, { type: "object", properties: { html: { type: "number" } } }, QUESTIONS_PARAMETERS]) {
    expect(withAskTool(askToolWith({ parameters }))).toEqual(["AskTool.parameters html"]);
  }
  // ArkType parameters are read through their JSON Schema conversion, as OMP sends them.
  expect(withAskTool(askToolWith({ parameters: Object.assign(() => true, { toJsonSchema: () => structuredClone(ASK_PARAMETERS) }) }))).toEqual([]);
  const unconvertible = Object.assign(() => true, {
    toJsonSchema: () => {
      throw new Error("unconvertible");
    },
  });
  expect(withAskTool(askToolWith({ parameters: unconvertible }))).toEqual(["AskTool.parameters"]);

  const runner = session.extensionRunner;
  expect(probe({}, { ...session, extensionRunner: { createContext: runner.createContext } })).toEqual(["session.extensionRunner.hasNativeTool"]);
  expect(probe({}, { ...session, extensionRunner: { hasNativeTool: runner.hasNativeTool } })).toEqual(["ctx.invokeTool"]);
  expect(probe({}, { ...session, extensionRunner: { ...runner, createContext: () => ({}) } })).toEqual(["ctx.invokeTool"]);
  // A session without a native ask has nothing to delegate to: ownership keeps the lane off, not a missing surface.
  expect(probe({}, harness({ hasNativeTool: false }).session)).toEqual([]);
});
