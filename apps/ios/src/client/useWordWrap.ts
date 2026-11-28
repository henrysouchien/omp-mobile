import { useEffect, useSyncExternalStore } from "react";

import { preferences } from "./preferences";

/** Reader Word Wrap shares the device preference owner with Home organization. */
export function useWordWrap(): { wrap: boolean; toggleWrap: () => void } {
  useEffect(() => { void preferences.load(); }, []);
  const current = useSyncExternalStore(preferences.subscribe, preferences.getSnapshot);
  return { wrap: current.readerWordWrap, toggleWrap: preferences.toggleReaderWordWrap };
}
