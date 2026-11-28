import { useCallback, useEffect, useRef, useState } from "react";
import { File, Paths } from "expo-file-system";

import {
  decodeDrafts,
  encodeDrafts,
  recoverDraft,
  restoredText,
  type ClientState,
  type PendingSend,
  type StoredDraft,
} from "@omp-mobile/client-core";

import { useClient } from "../client/ClientProvider";

const PERSIST_DELAY_MS = 400;

/**
 * Every unsent draft in the app's document directory (format: client-core `encodeDrafts`), including a
 * prompt still on the wire. A draft key is the session's `sessionFile` (stable across OMP restarts that
 * resume the same JSONL), else its `logicalSessionId` (in-memory sessions, or a fresh session before OMP
 * writes its JSONL).
 */
const draftsFile = new File(Paths.document, "drafts.json");

/** The OMP session a draft belongs to; `null` while the host is not known yet. */
export type DraftSession = { sessionFile: string | null; logicalSessionId: string } | null;

/** A prompt that was on the wire when the app last stopped, put back into the composer. */
export type RecoveredSend = { readonly pending: PendingSend; readonly restored: string };

let drafts: Promise<Map<string, StoredDraft>> | null = null;
/** Serializes writes so the latest snapshot always lands last. */
let writes: Promise<void> = Promise.resolve();

function loadDrafts(): Promise<Map<string, StoredDraft>> {
  drafts ??= (draftsFile.exists ? draftsFile.text() : Promise.resolve("")).then(
    decodeDrafts,
    () => new Map<string, StoredDraft>(),
  );
  return drafts;
}

function persist(map: Map<string, StoredDraft>): void {
  const snapshot = encodeDrafts(map);
  writes = writes
    .then(() => {
      if (snapshot === null) {
        if (draftsFile.exists) draftsFile.delete();
        return;
      }
      // Write-then-rename so a crash mid-write never leaves a truncated drafts.json. A fresh temp File per
      // write: moveSync repoints the instance at its destination, so a reused one would write drafts.json
      // itself and then delete it as the "existing" destination.
      const temp = new File(Paths.document, "drafts.json.tmp");
      temp.write(snapshot);
      temp.moveSync(draftsFile, { overwrite: true });
    })
    .catch(() => undefined);
}

/**
 * Rewrites one session's entry. Callbacks run in call order (they chain on the same loaded map), so a
 * flushed keystroke always lands before a send transition issued after it.
 */
function updateDraft(key: string, next: (prev: StoredDraft | undefined) => StoredDraft): void {
  void loadDrafts().then((map) => {
    map.set(key, next(map.get(key)));
    persist(map);
  });
}

/**
 * Drops drafts of sessions no live host has open (neither its `sessionFile` nor its `logicalSessionId`),
 * keeping `keep`. Skipped until the host list has loaded, so a cold start never reads "no hosts" as
 * "all gone".
 */
function prune(map: Map<string, StoredDraft>, hosts: ClientState["hosts"], keep: string): void {
  if (hosts.loadedAt === null) return;
  const live = new Set<string>();
  for (const host of hosts.items) {
    live.add(host.logicalSessionId);
    if (host.sessionFile !== null) live.add(host.sessionFile);
  }
  let changed = false;
  for (const key of map.keys()) {
    if (key !== keep && !live.has(key)) {
      map.delete(key);
      changed = true;
    }
  }
  if (changed) persist(map);
}

/**
 * Composer draft for one OMP session, persisted in `drafts.json` so it survives app relaunch and OMP
 * restarts that resume the same session file. Another session (new/switched) starts from its own draft.
 * While `session` is null the draft is held in memory and saved once the session is known.
 *
 * Send safety: `beginSend` empties the composer but writes the prompt to `drafts.json` at once, so a
 * force-quit before OMP answers never loses it; `settleSend` drops it when delivered or puts it back in
 * front of the composer. A prompt found on the wire at load comes back as `recovered`.
 */
export function useDraft(session: DraftSession): {
  draft: string;
  setDraft: (text: string) => void;
  clearDraft: () => void;
  beginSend: (pending: PendingSend) => void;
  settleSend: (pending: PendingSend, resolution: "delivered" | "restore") => string | null;
  recovered: RecoveredSend | null;
} {
  const client = useClient();
  const key = session === null ? null : (session.sessionFile ?? session.logicalSessionId);
  const logicalSessionId = session?.logicalSessionId ?? null;
  const [draft, setDraftState] = useState("");
  const [recovered, setRecovered] = useState<RecoveredSend | null>(null);
  const draftRef = useRef("");
  const keyRef = useRef(key);
  keyRef.current = key;
  /** The prompt on the wire and the draft key it was stored under. */
  const sendRef = useRef<{ key: string; pending: PendingSend } | null>(null);
  const pending = useRef<{ key: string; text: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const edited = useRef(false);
  const previous = useRef<{ key: string | null; logicalSessionId: string | null }>({ key: null, logicalSessionId: null });

  const flush = useCallback(() => {
    clearTimeout(timer.current ?? undefined);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    updateDraft(next.key, (prev) => ({ text: next.text, sending: prev?.sending ?? null }));
  }, []);

  const schedule = useCallback(
    (text: string) => {
      const target = keyRef.current;
      if (target === null) return;
      pending.current = { key: target, text };
      clearTimeout(timer.current ?? undefined);
      timer.current = setTimeout(flush, PERSIST_DELAY_MS);
    },
    [flush],
  );

  useEffect(() => {
    const prev = previous.current;
    previous.current = { key, logicalSessionId };
    if (key === null) return;

    // Same session, keep what is on screen: typed before the host was known, or OMP just wrote the
    // JSONL of a fresh session (its key moves from logicalSessionId to sessionFile).
    const unknownBefore = prev.key === null && edited.current;
    const fileAppeared =
      prev.key !== null && prev.key === prev.logicalSessionId && prev.logicalSessionId === logicalSessionId;
    if (unknownBefore || fileAppeared) {
      const text = draftRef.current;
      const stale = fileAppeared ? prev.key : null;
      if (stale !== null && sendRef.current?.key === stale) sendRef.current = { ...sendRef.current, key };
      void loadDrafts().then((map) => {
        const sending = (stale !== null ? map.get(stale)?.sending : map.get(key)?.sending) ?? null;
        if (stale !== null) map.delete(stale);
        map.set(key, { text, sending });
        persist(map);
      });
      return () => flush();
    }

    let active = true;
    edited.current = false;
    draftRef.current = "";
    setDraftState("");
    setRecovered(null);
    void loadDrafts().then((map) => {
      prune(map, client.store.getState().hosts, key);
      // Typing that began before the file answered wins over the stored copy.
      if (!active || edited.current) return;
      const stored = map.get(key);
      const { text, unconfirmed } = recoverDraft(stored);
      if (unconfirmed && sendRef.current?.key !== key) {
        // On the wire when the app last stopped: it is an ordinary draft now, watched for its echo.
        map.set(key, { text, sending: null });
        persist(map);
        setRecovered({ pending: unconfirmed, restored: text });
      }
      if (text) {
        draftRef.current = text;
        setDraftState(text);
      }
    });
    return () => {
      active = false;
      flush();
    };
  }, [key, logicalSessionId, client, flush]);

  const setDraft = useCallback(
    (text: string) => {
      edited.current = true;
      draftRef.current = text;
      setDraftState(text);
      schedule(text);
    },
    [schedule],
  );

  const clearDraft = useCallback(() => {
    edited.current = true;
    draftRef.current = "";
    setDraftState("");
    const target = keyRef.current;
    if (target === null) return;
    pending.current = { key: target, text: "" };
    flush();
  }, [flush]);

  const beginSend = useCallback(
    (sent: PendingSend) => {
      edited.current = true;
      draftRef.current = "";
      setDraftState("");
      const target = keyRef.current;
      pending.current = null;
      clearTimeout(timer.current ?? undefined);
      timer.current = null;
      if (target === null) return;
      sendRef.current = { key: target, pending: sent };
      updateDraft(target, () => ({ text: "", sending: sent }));
    },
    [],
  );

  const settleSend = useCallback(
    (sent: PendingSend, resolution: "delivered" | "restore"): string | null => {
      const inFlight = sendRef.current?.pending === sent ? sendRef.current : null;
      if (inFlight) sendRef.current = null;
      const target = inFlight?.key ?? keyRef.current;
      // Keystrokes typed while it was on the wire land first, so the entry below sees them.
      flush();
      const onScreen = target !== null && target === keyRef.current;
      let restored: string | null = null;
      if (resolution === "restore" && onScreen) {
        restored = restoredText(sent.text, draftRef.current);
        edited.current = true;
        draftRef.current = restored;
        setDraftState(restored);
      }
      if (target === null) return restored;
      updateDraft(target, (prev) => {
        // A newer send of this session owns the entry's `sending` now; leave it.
        const sending = prev?.sending === sent ? null : (prev?.sending ?? null);
        if (resolution === "delivered") return { text: prev?.text ?? "", sending };
        return { text: restored ?? restoredText(sent.text, prev?.text ?? ""), sending };
      });
      return restored;
    },
    [flush],
  );

  return { draft, setDraft, clearDraft, beginSend, settleSend, recovered };
}
