import { useEffect, useState } from "react";

import type { Client } from "@omp-mobile/client-core";
import { FILE_LIST_QUERY_MAX, type FileListEntry } from "@omp-mobile/contracts";

/** T3 mobile's path search debounce (`useComposerPathSearch`, 200 ms). */
const DEBOUNCE_MS = 200;

const NONE: readonly FileListEntry[] = [];

/**
 * Workspace files and folders matching an `@` mention being typed: `client.files.list(root, query)` 200 ms after the
 * query settles. A bare `@` (empty query), a query past the route's limit, no workspace folder, or a companion without
 * `files.list` asks nothing and lists nothing. While the mention is still being typed the last hits stay up until the
 * next answer replaces them, so the list does not blink per keystroke; a failed lookup lists nothing (the popover just
 * does not show). Hits are screen-local and never cached here: the companion caches its walk.
 */
export function useFileMentions(
  client: Client,
  root: string | null,
  query: string | null,
  enabled: boolean,
): readonly FileListEntry[] {
  const [hits, setHits] = useState<{ readonly root: string; readonly entries: readonly FileListEntry[] } | null>(null);
  const trimmed = query?.trim() ?? "";
  const active = enabled && root !== null && trimmed !== "" && trimmed.length <= FILE_LIST_QUERY_MAX;

  useEffect(() => {
    if (!active || root === null) {
      setHits(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      client.files.list(root, trimmed).then(
        (response) => {
          if (!cancelled) setHits({ root, entries: response.entries });
        },
        () => {
          if (!cancelled) setHits(null);
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, root, trimmed, active]);

  return active && hits !== null && hits.root === root ? hits.entries : NONE;
}
