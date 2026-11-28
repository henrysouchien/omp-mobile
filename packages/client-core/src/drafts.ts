import type { RequestResult, TranscriptEntry } from "@omp-mobile/contracts";

/**
 * Composer input safety: what happens to typed text between Send and OMP's answer, and the
 * `drafts.json` format that keeps it across a force-quit. Pure, so the app's draft hook and conversation
 * screen share one tested rule set.
 */

/** A prompt on the wire: its text and the last user row id when it was sent (null: no user row yet). */
export interface PendingSend {
  readonly text: string;
  readonly afterUserId: string | null;
}

/** One session's stored composer state: what is typed, plus a prompt whose outcome is not known yet. */
export interface StoredDraft {
  readonly text: string;
  readonly sending: PendingSend | null;
}

/**
 * What a send's answer means for its text. `delivered`: OMP took it (drop it). `restore`: definitely not
 * sent (put it back). `restore-unconfirmed`: may or may not have reached OMP (put it back, but clear it if
 * OMP echoes it as a user row, so one more tap cannot send it twice).
 */
export type SendResolution = "delivered" | "restore" | "restore-unconfirmed";

/** `error`: the request threw before any answer (treated like a dropped link). */
export function resolveSend(outcome: RequestResult["outcome"] | "error"): SendResolution {
  switch (outcome) {
    case "sent":
    case "accepted":
      return "delivered";
    case "rejected":
      return "restore";
    case "unknown":
    case "error":
      return "restore-unconfirmed";
  }
}

/** The composer text after putting `sent` back in front of whatever was typed since. */
export function restoredText(sent: string, current: string): string {
  const typed = current.trim();
  return typed ? `${sent}\n${typed}` : sent;
}

/**
 * Whether OMP echoed `pending.text` as a user row after the one that was last when it was sent. Positions
 * that no longer contain that row (history rewritten) never count as an echo: the text is kept.
 */
export function echoedAfter(transcript: readonly TranscriptEntry[], pending: PendingSend): boolean {
  let start = 0;
  if (pending.afterUserId !== null) {
    const at = transcript.findIndex((entry) => entry.id === pending.afterUserId);
    if (at < 0) return false;
    start = at + 1;
  }
  for (let i = start; i < transcript.length; i++) {
    const entry = transcript[i]!;
    if (entry.kind === "user" && entry.text.trim() === pending.text) return true;
  }
  return false;
}

/**
 * Composer state on (re)load. A prompt still on the wire when the app died comes back in front of the
 * typed text as an unconfirmed send: the caller watches for its echo exactly as after an `unknown` answer.
 */
export function recoverDraft(stored: StoredDraft | undefined): { text: string; unconfirmed: PendingSend | null } {
  if (!stored) return { text: "", unconfirmed: null };
  if (!stored.sending) return { text: stored.text, unconfirmed: null };
  return { text: restoredText(stored.sending.text, stored.text), unconfirmed: stored.sending };
}

/**
 * `drafts.json`: `{ [draftKey]: text }`, or `{ text, sending: { text, afterUserId } }` while a prompt of
 * that session is on the wire. Unreadable content, malformed and empty entries are dropped.
 */
export function decodeDrafts(raw: string): Map<string, StoredDraft> {
  const map = new Map<string, StoredDraft>();
  if (!raw) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  for (const [key, value] of Object.entries(parsed)) {
    const draft = decodeEntry(value);
    if (draft && (draft.text.length > 0 || draft.sending !== null)) map.set(key, draft);
  }
  return map;
}

function decodeEntry(value: unknown): StoredDraft | null {
  if (typeof value === "string") return { text: value, sending: null };
  if (!value || typeof value !== "object") return null;
  const { text, sending } = value as { text?: unknown; sending?: unknown };
  if (typeof text !== "string") return null;
  if (!sending || typeof sending !== "object") return { text, sending: null };
  const pending = sending as { text?: unknown; afterUserId?: unknown };
  if (typeof pending.text !== "string" || pending.text.length === 0) return { text, sending: null };
  const afterUserId = typeof pending.afterUserId === "string" ? pending.afterUserId : null;
  return { text, sending: { text: pending.text, afterUserId } };
}

/** Serialized `drafts.json`, or null when nothing is stored (the file should be removed). */
export function encodeDrafts(map: ReadonlyMap<string, StoredDraft>): string | null {
  const out: Record<string, string | StoredDraft> = {};
  let any = false;
  for (const [key, draft] of map) {
    if (draft.text.length === 0 && draft.sending === null) continue;
    out[key] = draft.sending === null ? draft.text : { text: draft.text, sending: draft.sending };
    any = true;
  }
  return any ? JSON.stringify(out) : null;
}

/**
 * Typed "Other" answers to one pending interaction (a `pendingUi` entry, keyed by its id), kept across a
 * disconnect or force-quit until OMP resolves it (T3 keeps drafts per request id). `logicalSessionId` scopes
 * pruning: only that session's `pendingUi` can say the interaction is gone.
 */
export interface AnswerDraft {
  readonly logicalSessionId: string;
  /** questionId → custom text; never empty strings. */
  readonly customInputs: Readonly<Record<string, string>>;
}

/** The drafts with `questionId`'s text set; empty text removes it, and an interaction left empty is dropped. */
export function withAnswerDraft(
  map: ReadonlyMap<string, AnswerDraft>,
  interactionId: string,
  logicalSessionId: string,
  questionId: string,
  text: string,
): Map<string, AnswerDraft> {
  const next = new Map(map);
  const { [questionId]: _previous, ...others } = map.get(interactionId)?.customInputs ?? {};
  const customInputs = text.length > 0 ? { ...others, [questionId]: text } : others;
  if (Object.keys(customInputs).length === 0) next.delete(interactionId);
  else next.set(interactionId, { logicalSessionId, customInputs });
  return next;
}

/**
 * Drops the drafts of `logicalSessionId` whose interaction is no longer pending. Pass only a fresh (non-stale)
 * view's ids: a disconnect must not discard typed answers. Returns `map` itself when nothing was dropped.
 */
export function pruneAnswerDrafts(
  map: Map<string, AnswerDraft>,
  logicalSessionId: string,
  liveInteractionIds: Iterable<string>,
): Map<string, AnswerDraft> {
  const live = new Set(liveInteractionIds);
  let next: Map<string, AnswerDraft> | null = null;
  for (const [id, draft] of map) {
    if (draft.logicalSessionId !== logicalSessionId || live.has(id)) continue;
    next ??= new Map(map);
    next.delete(id);
  }
  return next ?? map;
}

/** `answer-drafts.json`: `{ [interactionId]: { logicalSessionId, customInputs } }`; malformed parts are dropped. */
export function decodeAnswerDrafts(raw: string): Map<string, AnswerDraft> {
  const map = new Map<string, AnswerDraft>();
  if (!raw) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return map;
  for (const [id, value] of Object.entries(parsed)) {
    if (!value || typeof value !== "object") continue;
    const { logicalSessionId, customInputs } = value as { logicalSessionId?: unknown; customInputs?: unknown };
    if (typeof logicalSessionId !== "string" || !logicalSessionId) continue;
    if (!customInputs || typeof customInputs !== "object" || Array.isArray(customInputs)) continue;
    const texts: Record<string, string> = {};
    for (const [questionId, text] of Object.entries(customInputs)) {
      if (typeof text === "string" && text.length > 0) texts[questionId] = text;
    }
    if (Object.keys(texts).length > 0) map.set(id, { logicalSessionId, customInputs: texts });
  }
  return map;
}

/** Serialized `answer-drafts.json`, or null when nothing is stored (the file should be removed). */
export function encodeAnswerDrafts(map: ReadonlyMap<string, AnswerDraft>): string | null {
  const out: Record<string, AnswerDraft> = {};
  let any = false;
  for (const [id, draft] of map) {
    if (Object.keys(draft.customInputs).length === 0) continue;
    out[id] = { logicalSessionId: draft.logicalSessionId, customInputs: draft.customInputs };
    any = true;
  }
  return any ? JSON.stringify(out) : null;
}
