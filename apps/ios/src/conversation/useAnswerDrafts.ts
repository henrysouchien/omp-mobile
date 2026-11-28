import { useCallback, useEffect, useState } from "react";
import { File, Paths } from "expo-file-system";

import {
  decodeAnswerDrafts,
  encodeAnswerDrafts,
  pruneAnswerDrafts,
  withAnswerDraft,
  type AnswerDraft,
} from "@omp-mobile/client-core";

import { useClient } from "../client/ClientProvider";

const PERSIST_DELAY_MS = 400;
const NO_DRAFTS: ReadonlyMap<string, AnswerDraft> = new Map();

/**
 * "Other" text typed into OMP's pending questions, keyed by interaction id (format: client-core
 * `encodeAnswerDrafts`). A separate file from `drafts.json` so the composer's send-safety writes and these
 * never share a write path.
 */
const answerDraftsFile = new File(Paths.document, "answer-drafts.json");

/** The loaded map, once read; every change replaces it (client-core helpers return new maps). */
let memory: Map<string, AnswerDraft> | null = null;
let loading: Promise<Map<string, AnswerDraft>> | null = null;
/** Serializes writes so the latest snapshot always lands last. */
let writes: Promise<void> = Promise.resolve();
let persistTimer: number | undefined;

function loadAnswerDrafts(): Promise<Map<string, AnswerDraft>> {
  loading ??= (answerDraftsFile.exists ? answerDraftsFile.text() : Promise.resolve(""))
    .then(decodeAnswerDrafts, () => new Map<string, AnswerDraft>())
    .then((map) => (memory ??= map));
  return loading;
}

function writeNow(): void {
  clearTimeout(persistTimer);
  persistTimer = undefined;
  if (memory === null) return;
  const snapshot = encodeAnswerDrafts(memory);
  writes = writes
    .then(() => {
      if (snapshot === null) {
        if (answerDraftsFile.exists) answerDraftsFile.delete();
        return;
      }
      // Same write-then-rename as drafts.json, with a fresh temp File per write.
      const temp = new File(Paths.document, "answer-drafts.json.tmp");
      temp.write(snapshot);
      temp.moveSync(answerDraftsFile, { overwrite: true });
    })
    .catch(() => undefined);
}

function schedulePersist(): void {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(writeNow, PERSIST_DELAY_MS);
}

/**
 * Applies `next` to the loaded map (synchronously once loaded, so a controlled text field never lags a
 * keystroke) and persists a change: keystrokes after a short pause, removals at once.
 */
function update(
  next: (map: Map<string, AnswerDraft>) => Map<string, AnswerDraft>,
  publish: (map: ReadonlyMap<string, AnswerDraft>) => void,
  when: "debounced" | "now",
): void {
  const apply = (map: Map<string, AnswerDraft>) => {
    const changed = next(map);
    if (changed === map) return;
    memory = changed;
    publish(changed);
    if (when === "now") writeNow();
    else schedulePersist();
  };
  if (memory !== null) apply(memory);
  else void loadAnswerDrafts().then(() => apply(memory!));
}

/**
 * Per-interaction "Other" text for one OMP session's pending questions, persisted in
 * `<document dir>/answer-drafts.json` so a relaunch or a dropped link never loses what was typed (a
 * disconnect neither answers nor dismisses). `liveInteractionIds` is the current pending-ui id list from a
 * live (non-stale) observation, else null: only a live list drops drafts whose question has left OMP.
 */
export function useAnswerDrafts(
  logicalSessionId: string | null,
  liveInteractionIds: readonly string[] | null,
): {
  answerDrafts: ReadonlyMap<string, AnswerDraft>;
  setCustomInput: (interactionId: string, questionId: string, text: string) => void;
} {
  const client = useClient();
  const [answerDrafts, setAnswerDrafts] = useState<ReadonlyMap<string, AnswerDraft>>(() => memory ?? NO_DRAFTS);

  useEffect(() => {
    let active = true;
    void loadAnswerDrafts().then(() => {
      if (!active) return;
      setAnswerDrafts(memory!);
      // Sessions no listed host has open anymore take their drafts with them (skipped until the list loaded).
      const hosts = client.store.getState().hosts;
      if (hosts.loadedAt === null) return;
      const live = new Set(hosts.items.map((host) => host.logicalSessionId));
      update(
        (map) => {
          const kept = new Map([...map].filter(([, draft]) => live.has(draft.logicalSessionId)));
          return kept.size === map.size ? map : kept;
        },
        setAnswerDrafts,
        "now",
      );
    });
    return () => {
      active = false;
      if (persistTimer !== undefined) writeNow();
    };
  }, [client]);

  const liveKey = liveInteractionIds === null ? null : liveInteractionIds.join("\n");
  useEffect(() => {
    if (logicalSessionId === null || liveKey === null) return;
    const ids = liveKey === "" ? [] : liveKey.split("\n");
    update((map) => pruneAnswerDrafts(map, logicalSessionId, ids), setAnswerDrafts, "now");
  }, [logicalSessionId, liveKey]);

  const setCustomInput = useCallback(
    (interactionId: string, questionId: string, text: string) => {
      if (logicalSessionId === null) return;
      update(
        (map) => withAnswerDraft(map, interactionId, logicalSessionId, questionId, text),
        setAnswerDrafts,
        "debounced",
      );
    },
    [logicalSessionId],
  );

  return { answerDrafts, setCustomInput };
}
