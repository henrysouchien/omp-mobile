import type { z } from "zod";
import { IsoTimestamp } from "./identity";
import { describeIssues, type MessageIssue } from "./messages";

/**
 * Repair: making a decoded message fit a strict schema by giving up as little of it as possible. One set of rules
 * serves both readers that must not fail on a value they do not know: the companion, for what a newer OMP sends
 * (`WireGuard`), and the app, for what a newer companion sends (`parseTolerant`).
 *
 * Rules:
 *  - an unknown key is removed; an invalid optional field is removed; `runState`/`role` fall back to `unknown`
 *    and `answerable` to false;
 *  - a transcript entry or pending prompt that stays invalid becomes a valid placeholder with the same id;
 *  - an invalid row of a list whose rows stand alone (hosts, agents, queued prompts, commands, models, saved
 *    sessions, capability operations, a raw snapshot's tools/bus/approvals, plus `RepairOptions.rowLists`) is
 *    dropped, as is a repeat of an earlier row's key;
 *  - anything else cannot be repaired: the message is refused whole.
 * Nothing here weakens a schema. A message is accepted only when the strict schema accepts the repaired value.
 */

export interface RepairOptions {
  /** More lists whose rows are independent, by field name, besides the built-in ones. */
  rowLists?: readonly string[];
  /** Text of the notice standing in for a transcript entry; `kind` is the unreadable entry's, when it has a plain one. */
  entryText?(kind: string | null): string;
  /** Title of the prompt standing in for an unreadable pending prompt; it is never answerable. */
  pendingTitle?: string;
}

/** One thing a message had that the schema does not accept: where, which zod code, and the offending enum value or keys. */
export interface RepairProblem {
  path: string;
  code: string;
  message: string;
  received?: string;
}

type Path = (string | number)[];
type Container = Record<string | number, unknown>;
type UnitKind = "entry" | "entry-field" | "pending" | "row" | "body";

const MAX_ROUNDS = 8;
const MAX_MESSAGE_CHARS = 160;
const MAX_RECEIVED_CHARS = 48;

/** Arrays whose elements are independent rows: an invalid element is dropped without failing its list. */
const ROW_LISTS: Record<string, true> = {
  agents: true,
  queued: true,
  commands: true,
  models: true,
  thinkingLevels: true,
  operations: true,
  hosts: true,
  sessions: true,
};
const PENDING_KINDS: Record<string, true> = { select: true, confirm: true, input: true, "tool-approval": true };
/** Lists of a raw snapshot (`ipc.raw.snapshot.ok`): rows only at the frame's top level, where they are independent. */
const TOP_LEVEL_ROWS: Record<string, true> = { tools: true, bus: true, approvals: true };
/** A required field whose enum has a neutral member: an unknown value reads as that member instead of failing the row. */
const FALLBACKS: Readonly<Record<string, unknown>> = { runState: "unknown", role: "unknown", answerable: false };

const DEFAULT_ENTRY_TEXT = (kind: string | null) => `OMP sent an item this phone could not show${kind === null ? "" : ` (${kind})`}.`;
const DEFAULT_PENDING_TITLE = "OMP is waiting on a prompt this phone cannot show. Answer it in the terminal.";

function isObject(value: unknown): value is Container {
  return typeof value === "object" && value !== null;
}

function resolve(root: unknown, path: Path): unknown {
  let node = root;
  for (const segment of path) {
    if (!isObject(node)) return undefined;
    node = node[segment];
  }
  return node;
}

function pathOf(issue: z.core.$ZodIssue): Path {
  return issue.path.filter((segment): segment is string | number => typeof segment !== "symbol");
}

/** One repair round: the edits for a set of issues, applied together so array indexes stay valid while planning. */
class Round {
  failed = false;
  private readonly edits: (() => void)[] = [];
  private readonly splices = new Map<unknown[], Set<number>>();

  constructor(
    private readonly root: unknown,
    /** Leaf paths already edited in an earlier round: edited again means the field is required, so its unit goes. */
    private readonly attempted: Set<string>,
    /** Units already replaced by a placeholder. */
    private readonly replaced: Set<string>,
    private readonly options: RepairOptions,
  ) {}

  add(issue: z.core.$ZodIssue): void {
    const path = pathOf(issue);
    if (issue.code === "unrecognized_keys") {
      const object = resolve(this.root, path);
      if (isObject(object)) for (const key of issue.keys) this.edits.push(() => delete object[key]);
      return;
    }
    const last = path[path.length - 1];
    if (issue.code === "custom" && issue.message.startsWith("duplicate ") && typeof last === "number") {
      this.splice(path.slice(0, -1), last);
      return;
    }
    const unit = this.deepestUnit(path);
    const atUnit = unit !== null && unit.len === path.length;
    const leafKey = path.join("\u0000");
    if (!atUnit && issue.code !== "invalid_union" && last !== undefined && !this.attempted.has(leafKey)) {
      this.attempted.add(leafKey);
      const parent = resolve(this.root, path.slice(0, -1));
      if (isObject(parent) && last in parent) {
        if (Array.isArray(parent)) this.splice(path.slice(0, -1), last as number);
        else if (typeof last === "string" && last in FALLBACKS && parent[last] !== FALLBACKS[last]) this.edits.push(() => (parent[last] = FALLBACKS[last]));
        else this.edits.push(() => delete parent[last]);
        return;
      }
    }
    if (!unit) {
      this.failed = true;
      return;
    }
    this.dropUnit(path.slice(0, unit.len), unit.kind);
  }

  apply(): void {
    for (const edit of this.edits) edit();
    for (const [array, indexes] of this.splices) for (const index of [...indexes].sort((a, b) => b - a)) array.splice(index, 1);
  }

  /** The nearest list element or field (at or above `len` segments of `path`) that can be dropped or replaced alone. */
  private unitAt(path: Path, len: number): UnitKind | null {
    const last = path[len - 1];
    const parent = path[len - 2];
    if (typeof last === "number") {
      if (parent === "transcript") return "entry";
      if (parent === "pendingUi" || parent === "entries") return "pending";
      if (parent === "bodies") return "body";
      if (typeof parent === "string" && (ROW_LISTS[parent] || this.options.rowLists?.includes(parent) || (len === 2 && TOP_LEVEL_ROWS[parent]))) return "row";
      return null;
    }
    // `transcript-append`: `body.entry` of an `app.event`, or `bodies[i].entry` of a snapshot.
    if (last === "entry" && (parent === "body" || (typeof parent === "number" && path[len - 3] === "bodies"))) return "entry-field";
    return null;
  }

  private deepestUnit(path: Path): { len: number; kind: UnitKind } | null {
    for (let len = path.length; len > 0; len--) {
      const kind = this.unitAt(path, len);
      if (kind) return { len, kind };
    }
    return null;
  }

  private splice(arrayPath: Path, index: number): void {
    const array = resolve(this.root, arrayPath);
    if (!Array.isArray(array)) return;
    const indexes = this.splices.get(array) ?? new Set<number>();
    indexes.add(index);
    this.splices.set(array, indexes);
  }

  /** A valid entry standing in for one that cannot be read: same id (and time), so cursors and later updates line up. */
  private placeholderEntry(original: unknown): Container | null {
    if (!isObject(original) || typeof original.id !== "string" || original.id === "") return null;
    const kind = typeof original.kind === "string" && /^[A-Za-z]{1,24}$/.test(original.kind) ? original.kind : null;
    const entry: Container = {
      id: original.id,
      kind: "notice",
      level: "warning",
      text: (this.options.entryText ?? DEFAULT_ENTRY_TEXT)(kind),
      source: "companion",
      partial: false,
    };
    if (typeof original.timestamp === "string" && IsoTimestamp.safeParse(original.timestamp).success) entry.timestamp = original.timestamp;
    return entry;
  }

  /** A valid, never answerable prompt standing in for one that cannot be read. */
  private placeholderPending(original: unknown): Container | null {
    if (!isObject(original) || typeof original.id !== "string" || original.id === "") return null;
    return {
      id: original.id,
      kind: typeof original.kind === "string" && PENDING_KINDS[original.kind] ? original.kind : "input",
      title: this.options.pendingTitle ?? DEFAULT_PENDING_TITLE,
      answerable: false,
      backendExpiresAt: null,
    };
  }

  private dropUnit(unitPath: Path, kind: UnitKind): void {
    const key = unitPath[unitPath.length - 1]!;
    const container = resolve(this.root, unitPath.slice(0, -1));
    if (!isObject(container)) {
      this.failed = true;
      return;
    }
    const unitKey = unitPath.join("\u0000");
    if ((kind === "entry" || kind === "pending" || kind === "entry-field") && !this.replaced.has(unitKey)) {
      const placeholder = kind === "pending" ? this.placeholderPending(container[key]) : this.placeholderEntry(container[key]);
      if (placeholder) {
        this.replaced.add(unitKey);
        this.edits.push(() => (container[key] = placeholder));
        return;
      }
    }
    // The conversation itself cannot be dropped from a snapshot; a field cannot be dropped from its event.
    if (kind === "entry-field" || (kind === "body" && isObject(container[key]) && (container[key].ns === "omp.conversation" || container[key].ns === "omp.subagent-transcript"))) {
      this.failed = true;
      return;
    }
    this.splice(unitPath.slice(0, -1), key as number);
  }
}

/**
 * Repairs `wire` in place until `schema` accepts it. `issues` are the ones `schema.safeParse(wire)` just reported.
 * Returns the accepted parse, or null when the rounds run out or something that cannot go would have to. May throw
 * on a value zod itself throws on; callers that must not throw catch it.
 */
export function repairWire(schema: z.ZodType, wire: unknown, issues: z.core.$ZodIssue[], options: RepairOptions = {}): { data: unknown } | null {
  const attempted = new Set<string>();
  const replaced = new Set<string>();
  let current = issues;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const plan = new Round(wire, attempted, replaced, options);
    for (const issue of current) plan.add(issue);
    if (plan.failed) return null;
    plan.apply();
    const next = schema.safeParse(wire);
    if (next.success) return { data: next.data };
    current = next.error.issues;
  }
  return null;
}

/** What a log line may say about an issue: its path, code and message, and the rejected enum value or key names, never content. */
export function describeProblem(issue: z.core.$ZodIssue, root: unknown): RepairProblem {
  const path = issue.path.map(String);
  const problem: RepairProblem = { path: path.join("."), code: issue.code, message: issue.message.slice(0, MAX_MESSAGE_CHARS) };
  if (issue.code === "unrecognized_keys") problem.received = issue.keys.join(",").slice(0, MAX_RECEIVED_CHARS);
  // The value of a rejected enum/literal field is protocol metadata (a new thinking level, a new status), never content.
  else if (issue.code === "invalid_value") {
    const value = resolve(root, pathOf(issue));
    if (typeof value === "string" && value.length <= MAX_RECEIVED_CHARS) problem.received = value;
  }
  return problem;
}

export type TolerantResult<M> =
  /** `repaired` lists what was given up to make the message fit; empty when it fitted as sent. */
  | { ok: true; message: M; repaired: RepairProblem[] }
  | { ok: false; issues: MessageIssue[]; error: string };

/**
 * `parseWith` for a reader that must survive a newer sender: a message the strict schema rejects is repaired (see
 * the rules above) and parsed again. Accepts a decoded value, which is not modified, or a JSON string. Never throws.
 */
export function parseTolerant<S extends z.ZodType>(schema: S, raw: unknown, options: RepairOptions = {}): TolerantResult<z.output<S>> {
  let value: unknown;
  try {
    // A JSON round trip, not structuredClone: the app's JavaScript runtime is not guaranteed to have it.
    value = JSON.parse(typeof raw === "string" ? raw : JSON.stringify(raw));
  } catch (cause) {
    const message = `invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`;
    return { ok: false, issues: [{ path: "", message }], error: message };
  }
  const first = schema.safeParse(value);
  if (first.success) return { ok: true, message: first.data, repaired: [] };
  const problems = first.error.issues.map((issue) => describeProblem(issue, value));
  try {
    const repaired = repairWire(schema, value, first.error.issues, options);
    if (repaired) return { ok: true, message: repaired.data as z.output<S>, repaired: problems };
  } catch {
    // Reported below as the original failure.
  }
  return { ok: false, ...describeIssues(first.error.issues) };
}
