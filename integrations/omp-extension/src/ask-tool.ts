import {
  choiceValue,
  defaultFormData,
  extractAskHtml,
  fieldError,
  formAnswers,
  formatFormResultText,
  HTML_FORM_OTHER_LABEL,
  isArrayChoice,
  parseHtmlForm,
  textValue,
  type HtmlFormAnswerSummary,
  type HtmlFormOptionNote,
  type ParsedHtmlForm,
  type PendingAnswer,
} from "@omp-mobile/contracts";
import { isRecord } from "./guards";
import type { HostLogger } from "./log";
import type { OmpPiNamespace } from "./omp-api";

/**
 * The bridge's `ask` override: an extension tool that re-registers
 * OMP's built-in `ask` name, delegates to the native built-in through `ctx.invokeTool` (the terminal dialog is
 * unchanged) and races it against a phone answer. Whichever settles first wins: a phone answer aborts only the
 * native dialog (an explicit inner signal, runner.ts:1402-1405) and returns the result the native tool would have
 * returned for the same choices; a phone cancel is OMP's user cancel (`ctx.abort()` + ToolAbortError).
 *
 * Written against OMP's `packages/coding-agent/src/tools/ask.ts` as of 19.0, where `ask` takes one HTML `<form>`:
 * the phone's answer is resolved against the parsed form and returned in the shape the native tool returns
 * (`details.answers`, `details.notes`, the `ask-result.md` text). OMP releases before 19.0 took a `questions[]`
 * argument; they are below the supported floor (`OMP_MIN_VERSION`) and the override does not register on them.
 * {@link probeAskSurfaces} checks at every `session_start` that the OMP surfaces this relies on are still there.
 *
 * Isolation: nothing here throws into OMP except `createAskOverride` itself (the caller then registers no
 * override) and `execute`, whose throws are OMP's own tool-error semantics.
 */

/** OMP ask input as the model sent it; validated structurally before the phone may answer it. */
export type AskParams = unknown;

export interface AskOverrideEvents {
  /** The native dialog is up; the phone may answer. */
  onPending(toolCallId: string, params: AskParams): void;
  /** The terminal, the phone or an abort settled it. Fires exactly once after each `onPending` (not after `withdrawAll`). */
  onSettled(toolCallId: string): void;
}

export interface AskOverride {
  /** Tool definition to pass to `pi.registerTool(...)`; `defaultInactive: true`. */
  definition: unknown;
  /** Activate on this session if it is the main agent with UI + a native `ask` to delegate to; returns whether ask is owned. Call from session_start. */
  activate(ctx: unknown, pi: unknown): boolean;
  answer(toolCallId: string, answer: PendingAnswer): "settled" | "not-pending" | "invalid";
  cancel(toolCallId: string): "settled" | "not-pending";
  /** On stop()/session switch: rejects nothing in OMP, just forgets phone-side registrations (no further events for them). */
  withdrawAll(): void;
  pending(): ReadonlyArray<{ toolCallId: string; params: AskParams }>;
}

/** `AskToolDetails` (OMP `tools/ask.ts`): the fields an answered ask carries. */
export interface AskToolDetails {
  answers?: HtmlFormAnswerSummary[];
  notes?: HtmlFormOptionNote[];
}

export interface AskToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: AskToolDetails;
}

/** `toolRenderers.ask` from `@oh-my-pi/pi-tui/tools` (packages/tui/src/tools/ask.ts:285). */
export interface AskRenderer {
  renderCall(args: unknown, options: unknown, theme: unknown): unknown;
  renderResult(result: unknown, options: unknown, theme: unknown, args?: unknown): unknown;
}

export interface AskOverrideOptions {
  /**
   * The TUI's built-in ask renderer; defaults to the one the host OMP serves as `@oh-my-pi/pi-tui/tools` (OMP ≤ 19.1).
   * Without one the override registers no render hooks.
   */
  renderer?: AskRenderer;
  logger?: HostLogger;
}

/** OMP's text for a user cancel of the rich dialog (ask.ts:739,787). */
export const ASK_CANCELLED_BY_USER = "Ask tool was cancelled by the user";
/** OMP's text when the dialog is aborted from outside (ask.ts:806). */
export const ASK_INPUT_CANCELLED = "Ask input was cancelled";
/** OMP's text when ask runs without an interactive UI (ask.ts:604). */
export const ASK_REQUIRES_INTERACTIVE = "Ask tool requires interactive mode";

/** Structural twin of OMP's `ToolAbortError` (tools/tool-errors.ts): OMP keys tool errors on name and message only. */
export class ToolAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolAbortError";
  }
}

// Dynamic imports because static cannot work: `@oh-my-pi/pi-tui` is not a dependency of this package — only the host
// OMP serves it (compiled binaries map package-export subpaths for extensions, legacy-pi-compat.ts). `.catch` on each
// import also keeps `bun build` from failing on the unresolvable specifier (it stays a runtime import).
const [tuiTools, tuiRender]: unknown[] = await Promise.all([
  // @ts-expect-error -- resolved by the host OMP at runtime; not installed in this workspace.
  import("@oh-my-pi/pi-tui/tools").catch(() => undefined),
  // @ts-expect-error -- resolved by the host OMP at runtime; not installed in this workspace.
  import("@oh-my-pi/pi-tui/render").catch(() => undefined),
]);
/**
 * OMP's built-in ask renderer, where the host exports one (OMP ≤ 19.1). OMP 19.2 rewrote pi-tui and exports neither
 * surface: the override then registers no render hooks and OMP draws its generic tool card for `ask` calls (a
 * same-named extension tool without hooks never gets the built-in's presenter, transcript.tsx `#presentCard`). The
 * dialog the user answers is the native tool's either way, so the phone lane does not depend on this.
 */
const hostRenderer = ((): AskRenderer | undefined => {
  const ask = isRecord(tuiTools) && isRecord(tuiTools.toolRenderers) ? tuiTools.toolRenderers.ask : undefined;
  const markFramed = isRecord(tuiRender) ? tuiRender.markFramedBlockComponent : undefined;
  if (!isRecord(ask) || typeof ask.renderCall !== "function" || typeof ask.renderResult !== "function") return undefined;
  if (typeof markFramed !== "function") return undefined;
  const builtIn = ask as unknown as AskRenderer;
  return {
    renderCall: (args, options, theme) => builtIn.renderCall(args, options, theme),
    // The TUI lays out an extension tool's unframed result (the ask renderer's plain error/cancel line) padded and
    // state-tinted, a built-in's flush (tool-execution.ts:1066-1068 vs :1146): marking it framed keeps the terminal
    // identical to the native ask.
    renderResult: (result, options, theme, args) => {
      const component = builtIn.renderResult(result, options, theme, args);
      return isRecord(component) ? markFramed(component) : component;
    },
  };
})();

/** `sanitizeCarriageReturns` (@oh-my-pi/pi-tui/render/render-utils.ts:35). */
function sanitizeCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replaceAll("\r\n", "\n").replace(/\r+/g, " ");
}

/** A trimmed-empty custom text or note is no answer (the dialog clears it, ask-dialog.ts:917-922). */
function presentText(text: string | undefined): string | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  return sanitizeCarriageReturns(text);
}

/**
 * Resolves a phone answer against an OMP 19.0 parsed HTML `<form>` and returns the exact result shape
 * (`details.answers`, optional `details.notes`, and `ask-result.md` text) native `AskTool` produces, or
 * undefined when the answer violates the form's options or constraints.
 */
function resolveHtmlFormAnswer(
  form: ParsedHtmlForm,
  answer: Extract<PendingAnswer, { kind: "select" }>,
): AskToolResult | undefined {
  const namedFields = [];
  const seenNames = new Set<string>();
  for (const field of form.fields) {
    if (!field.name || seenNames.has(field.name)) continue;
    seenNames.add(field.name);
    namedFields.push(field);
  }
  if (namedFields.length === 0) return undefined;

  const byName = new Map<string, (typeof answer.answers)[number]>();
  for (const entry of answer.answers) {
    if (!seenNames.has(entry.questionId) || byName.has(entry.questionId)) return undefined;
    byName.set(entry.questionId, entry);
  }

  const data: Record<string, string | number | string[]> = defaultFormData(form);
  const notes: HtmlFormOptionNote[] = [];

  for (const field of namedFields) {
    const entry = byName.get(field.name);
    if (!entry) {
      if (fieldError(field, data[field.name]) !== undefined) return undefined;
      continue;
    }

    const questionText = field.question || field.name;
    const noteText = presentText(entry.note);

    if (field.kind === "text") {
      if (entry.selected.length > 0) return undefined;
      const rawText = entry.customInput === undefined ? "" : sanitizeCarriageReturns(entry.customInput);
      const val = textValue(field, rawText);
      if (fieldError(field, val) !== undefined) return undefined;
      data[field.name] = val;
      if (noteText !== undefined) {
        notes.push({ name: field.name, question: questionText, option: questionText, value: String(val), text: noteText });
      }
      continue;
    }

    const picked = new Set<number>();
    for (const label of entry.selected) {
      const cleanLabel = label.replace(/\s+/g, " ").trim();
      const optionIndex = field.options.findIndex(
        (opt) => !opt.disabled && (opt.label === label || opt.label.replace(/\s+/g, " ").trim() === cleanLabel || opt.value === label),
      );
      if (optionIndex < 0) return undefined;
      picked.add(optionIndex);
    }

    const customInput = presentText(entry.customInput);
    if (customInput !== undefined && !field.other) return undefined;

    if (!isArrayChoice(field)) {
      if (picked.size > 1 || (picked.size === 1 && customInput !== undefined)) return undefined;
      // Radio / single <select>: the dialog requires a selection or "Other" text; lone checkbox may be unchecked.
      if (!field.multi && picked.size === 0 && customInput === undefined) return undefined;
    }

    const val = choiceValue(field, picked, customInput);
    if (fieldError(field, val) !== undefined) return undefined;
    if (val === undefined) delete data[field.name];
    else data[field.name] = val;

    if (noteText !== undefined) {
      const chosenOptions = field.options.filter((_, idx) => picked.has(idx));
      const optionLabels = chosenOptions.map((o) => o.label.replace(/\s+/g, " ").trim() || o.value);
      const optionValues = chosenOptions.map((o) => o.value);
      if (customInput !== undefined) {
        optionLabels.push(HTML_FORM_OTHER_LABEL);
        optionValues.push(customInput);
      }
      notes.push({
        name: field.name,
        question: questionText,
        option: optionLabels.join(", ") || questionText,
        value: optionValues.join(", "),
        text: noteText,
      });
    }
  }

  const answers = formAnswers(form, data);
  const details: AskToolDetails = {
    answers,
    ...(notes.length > 0 ? { notes } : {}),
  };
  const text = formatFormResultText(data, notes.length > 0 ? notes : undefined);
  return { content: [{ type: "text", text }], details };
}

// ---------------------------------------------------------------------------------------------------------------
// Structural views of the OMP surfaces used here (extensions/types.ts, runner.ts).

interface InvokeOptions {
  signal?: AbortSignal;
  onUpdate?: unknown;
}

interface ExecuteContext {
  hasUI?: unknown;
  agent?: { kind?: unknown };
  abort?: () => void;
  invokeTool?: (params: Record<string, unknown>, options?: InvokeOptions) => Promise<unknown>;
}

interface ActivationApi {
  getActiveTools(): unknown;
  setActiveTools(names: string[]): unknown;
}

// ---------------------------------------------------------------------------------------------------------------
// Self-check: the OMP surfaces the override relies on, each named as the bridge reads it when missing.

/** `new api.pi.AskTool({})`: the native ask's fields the override re-registers under (ask.ts `AskTool`). */
interface NativeAsk {
  label: string;
  description: string;
  parameters: unknown;
  loadMode: string;
  summary?: unknown;
  examples?: unknown;
  lenientArgValidation?: unknown;
}

/**
 * The native ask's `parameters` as JSON Schema, the form OMP sends the model: an ArkType schema is converted the way
 * pi-ai `arkToWireSchema` does; a plain JSON Schema object is read as is.
 */
function wireSchema(parameters: unknown): unknown {
  if (typeof parameters !== "function") return parameters;
  if (!("toJsonSchema" in parameters) || typeof parameters.toJsonSchema !== "function") return undefined;
  return parameters.toJsonSchema({ target: "draft-2020-12", fallback: (ctx: { base: unknown }) => ctx.base });
}

/** The native ask must take OMP's HTML `<form>` argument (`{ html: string }`); empty when it does. */
function parameterGaps(parameters: unknown): string[] {
  const schema = wireSchema(parameters);
  const html = isRecord(schema) && isRecord(schema.properties) ? schema.properties.html : undefined;
  return isRecord(html) && html.type === "string" ? [] : ["AskTool.parameters html"];
}

function readNativeAsk(api: unknown): { native?: NativeAsk; missing: string[] } {
  const AskTool = isRecord(api) && isRecord(api.pi) ? api.pi.AskTool : undefined;
  if (typeof AskTool !== "function") return { missing: ["api.pi.AskTool"] };
  let built: unknown;
  try {
    built = new (AskTool as new (session: object) => unknown)({});
  } catch {
    return { missing: ["api.pi.AskTool"] };
  }
  if (!isRecord(built)) return { missing: ["api.pi.AskTool"] };
  const native = built;
  const missing = (["label", "description", "loadMode"] as const).filter((key) => typeof native[key] !== "string").map((key) => `AskTool.${key}`);
  try {
    missing.push(...parameterGaps(native.parameters));
  } catch {
    missing.push("AskTool.parameters");
  }
  if (missing.length > 0) return { missing };
  return {
    missing,
    native: {
      label: native.label as string,
      description: native.description as string,
      parameters: native.parameters,
      loadMode: native.loadMode as string,
      summary: native.summary,
      examples: native.examples,
      lenientArgValidation: native.lenientArgValidation,
    },
  };
}

/**
 * The session surfaces the registered override needs: `hasNativeTool` (activate) and, where OMP built a native ask,
 * the `ctx.invokeTool` OMP hands a re-registered built-in's `execute`, read from the factory OMP uses for it
 * (extensions/wrapper.ts: `runner.createContext(undefined, { toolName })`).
 */
function sessionGaps(session: unknown): string[] {
  const runner = isRecord(session) && isRecord(session.extensionRunner) ? session.extensionRunner : undefined;
  if (typeof runner?.hasNativeTool !== "function") return ["session.extensionRunner.hasNativeTool"];
  let hasNativeAsk: unknown;
  try {
    hasNativeAsk = runner.hasNativeTool("ask");
  } catch {
    return ["session.extensionRunner.hasNativeTool"];
  }
  // No native ask on this session: nothing to delegate to, so ownership (not a surface) keeps the lane off.
  if (hasNativeAsk !== true) return [];
  try {
    const ctx: unknown = typeof runner.createContext === "function" ? runner.createContext(undefined, { toolName: "ask" }) : undefined;
    if (isRecord(ctx) && typeof ctx.invokeTool === "function") return [];
  } catch {
    // Reported as the missing delegation below.
  }
  return ["ctx.invokeTool"];
}

/**
 * Ask-lane self-check of a main session: every OMP surface the override relies on, named as the bridge reads it;
 * empty when all are present. The host's ask renderer is not one of them (see `hostRenderer`).
 */
export function probeAskSurfaces(api: unknown, session: unknown): string[] {
  const record = isRecord(api) ? api : {};
  return [
    ...readNativeAsk(api).missing,
    ...(["registerTool", "getActiveTools", "setActiveTools"] as const).filter((name) => typeof record[name] !== "function").map((name) => `api.${name}`),
    ...sessionGaps(session),
  ];
}

type Outcome =
  | { kind: "native"; result: unknown }
  | { kind: "native-error"; error: unknown }
  | { kind: "answer"; result: AskToolResult }
  | { kind: "cancel" };

interface PendingAsk {
  params: AskParams;
  form: ParsedHtmlForm;
  /** First decider wins; false once the ask is decided. */
  decide(outcome: Outcome): boolean;
}

export function createAskOverride(api: unknown, events: AskOverrideEvents, options: AskOverrideOptions = {}): AskOverride {
  const renderer = options.renderer ?? hostRenderer;
  const { native, missing } = readNativeAsk(api);
  if (!native) throw new Error(`ask override unavailable: ${missing.join(", ")} missing`);
  // Structural view of OMP's injected namespace (omp-api.ts); each member is checked before use.
  const pi = (isRecord(api) && isRecord(api.pi) ? api.pi : undefined) as OmpPiNamespace | undefined;

  const warn = (message: string, detail?: unknown) => {
    try {
      if (options.logger) options.logger.warn(`omp-mobile-bridge: ${message}`, detail);
      else pi?.logger?.warn?.(`omp-mobile-bridge: ${message}`, detail);
    } catch {
      // Logging must not throw into OMP.
    }
  };
  const emit = (name: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      warn(`ask ${name} listener failed`, error);
    }
  };

  const interactions = new Map<string, PendingAsk>();
  let owned = false;

  const execute = async (
    toolCallId: string,
    params: AskParams,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    rawCtx: unknown,
  ): Promise<unknown> => {
    const ctx = isRecord(rawCtx) ? (rawCtx as ExecuteContext) : undefined;
    const invoke = typeof ctx?.invokeTool === "function" ? ctx.invokeTool.bind(ctx) : undefined;
    if (!invoke) {
      // No native ask to delegate to (e.g. a session that cannot prompt): fail closed like native (ask.ts:602-605).
      ctx?.abort?.();
      throw new ToolAbortError(ASK_REQUIRES_INTERACTIVE);
    }
    const nativeParams = isRecord(params) ? params : {};
    const eligible = owned && ctx?.hasUI === true && ctx.agent?.kind === "main" && !signal?.aborted && !interactions.has(toolCallId);
    let form: ParsedHtmlForm | undefined;
    if (eligible) {
      const html = extractAskHtml(params);
      const parsed = html === undefined ? undefined : parseHtmlForm(html);
      if (parsed?.fields.some((field) => field.name)) form = parsed;
    }
    // Not this bridge's session, or a call with no form control to answer: the native tool alone answers it.
    if (!form) return invoke(nativeParams);

    const inner = new AbortController();
    const abortInner = () => inner.abort();
    signal?.addEventListener("abort", abortInner, { once: true });
    const { promise: decided, resolve } = Promise.withResolvers<Outcome>();
    let settled = false;
    const decide = (outcome: Outcome): boolean => {
      if (settled) return false;
      settled = true;
      resolve(outcome);
      return true;
    };
    const entry: PendingAsk = { params, form, decide };
    interactions.set(toolCallId, entry);
    try {
      emit("onPending", () => events.onPending(toolCallId, params));
      invoke(nativeParams, { signal: inner.signal, onUpdate }).then(
        (result) => decide({ kind: "native", result }),
        (error: unknown) => decide({ kind: "native-error", error }),
      );
      const outcome = await decided;
      switch (outcome.kind) {
        case "native":
          return outcome.result;
        case "native-error":
          throw outcome.error;
        case "answer":
          // Closes the terminal dialog; the native call then rejects with "Ask input was cancelled", unobserved.
          inner.abort();
          return outcome.result;
        case "cancel":
          inner.abort();
          ctx?.abort?.();
          throw new ToolAbortError(ASK_CANCELLED_BY_USER);
      }
    } finally {
      signal?.removeEventListener("abort", abortInner);
      // A withdrawn registration (withdrawAll) gets no further events.
      if (interactions.get(toolCallId) === entry) {
        interactions.delete(toolCallId);
        emit("onSettled", () => events.onSettled(toolCallId));
      }
    }
  };

  const definition = {
    name: "ask",
    label: native.label,
    description: native.description,
    parameters: native.parameters,
    ...(typeof native.summary === "string" ? { summary: native.summary } : {}),
    ...(Array.isArray(native.examples) ? { examples: native.examples } : {}),
    ...(typeof native.lenientArgValidation === "boolean" ? { lenientArgValidation: native.lenientArgValidation } : {}),
    loadMode: native.loadMode,
    approval: "read",
    strict: true,
    concurrency: "exclusive",
    mergeCallAndResult: true,
    // Inactive until `activate` claims a main session with UI: extension factories rebind in subagents, which must
    // not gain an `ask` they lacked (ask.ts:576-578).
    defaultInactive: true,
    execute,
    ...(renderer
      ? {
          renderCall: (args: unknown, renderOptions: unknown, theme: unknown) => renderer.renderCall(args, renderOptions, theme),
          renderResult: (result: unknown, renderOptions: unknown, theme: unknown, args?: unknown) =>
            renderer.renderResult(result, renderOptions, theme, args),
        }
      : {}),
  };

  return {
    definition,

    activate(rawCtx, rawPi) {
      owned = false;
      try {
        if (!isRecord(rawCtx) || rawCtx.hasUI !== true || !isRecord(rawCtx.agent) || rawCtx.agent.kind !== "main") return false;
        const agentId = rawCtx.agent.id;
        if (typeof agentId !== "string") return false;
        // `AgentRegistry` is a class (a function), so it is read through the typed view, not `isRecord`.
        const session = pi?.AgentRegistry?.global?.().get(agentId)?.session;
        if (!session || session.isDisposed || session.sessionManager !== rawCtx.sessionManager) return false;
        // Only where OMP built a native ask (UI sessions whose tool plan includes it) and hands the override its
        // `ctx.invokeTool`; never add one it left out.
        const runner = isRecord(session.extensionRunner) ? session.extensionRunner : undefined;
        if (typeof runner?.hasNativeTool !== "function" || runner.hasNativeTool("ask") !== true) return false;
        if (sessionGaps(session).length > 0) return false;
        if (!isRecord(rawPi) || typeof rawPi.getActiveTools !== "function" || typeof rawPi.setActiveTools !== "function") return false;
        const activation = rawPi as unknown as ActivationApi;
        const active = activation.getActiveTools();
        if (!Array.isArray(active)) return false;
        if (!active.includes("ask")) {
          Promise.resolve(activation.setActiveTools([...active.filter((name) => typeof name === "string"), "ask"])).catch(
            (error: unknown) => warn("ask activation failed", error),
          );
        }
        owned = true;
        return true;
      } catch (error) {
        warn("ask activate failed", error);
        return false;
      }
    },

    answer(toolCallId, answer) {
      try {
        const entry = interactions.get(toolCallId);
        if (!entry) return "not-pending";
        if (answer.kind === "cancel") return entry.decide({ kind: "cancel" }) ? "settled" : "not-pending";
        const result = resolveHtmlFormAnswer(entry.form, answer);
        if (!result) return "invalid";
        return entry.decide({ kind: "answer", result }) ? "settled" : "not-pending";
      } catch (error) {
        warn("ask answer failed", error);
        return "invalid";
      }
    },

    cancel(toolCallId) {
      const entry = interactions.get(toolCallId);
      return entry?.decide({ kind: "cancel" }) ? "settled" : "not-pending";
    },

    withdrawAll() {
      interactions.clear();
    },

    pending() {
      return [...interactions].map(([toolCallId, entry]) => ({ toolCallId, params: entry.params }));
    },
  };
}
