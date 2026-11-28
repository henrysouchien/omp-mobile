import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { FlatList } from "react-native";

/** Attempts before giving up on an index the list cannot measure. */
const MAX_ATTEMPTS = 6;
const RETRY_MS = 60;

export interface ScrollTarget {
  readonly index: number;
  /** 0 puts the item at the top, 0.5 in the middle. */
  readonly viewPosition: number;
}

export type ScrollToIndexFailure = { readonly index: number; readonly averageItemLength: number };

/**
 * Scroll recovery for a variable-height `FlatList` (no `getItemLayout`). `scrollTo(target)` asks the list for an
 * index; one past the rendered window fails, and the returned `onScrollToIndexFailed` jumps to the estimated
 * offset so cells there render, then retries. With `initial`, scrolls there once after the first render.
 */
export function useScrollToIndex<T>(
  listRef: RefObject<FlatList<T> | null>,
  initial?: ScrollTarget,
): {
  readonly scrollTo: (target: ScrollTarget, animated: boolean) => void;
  readonly onScrollToIndexFailed: (info: ScrollToIndexFailure) => void;
} {
  const pending = useRef<ScrollTarget | null>(null);
  const attempts = useRef(0);

  const scrollTo = useCallback(
    (target: ScrollTarget, animated: boolean) => {
      pending.current = target;
      attempts.current = 0;
      listRef.current?.scrollToIndex({ ...target, animated });
    },
    [listRef],
  );

  const onScrollToIndexFailed = useCallback(
    (info: ScrollToIndexFailure) => {
      const wanted = pending.current;
      if (!wanted || wanted.index !== info.index || attempts.current >= MAX_ATTEMPTS) return;
      attempts.current += 1;
      listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
      setTimeout(() => {
        if (pending.current === wanted) listRef.current?.scrollToIndex({ ...wanted, animated: false });
      }, RETRY_MS);
    },
    [listRef],
  );

  const initialIndex = initial?.index;
  const initialPosition = initial?.viewPosition ?? 0;
  useEffect(() => {
    if (initialIndex === undefined || initialIndex <= 0) return;
    const timer = setTimeout(() => scrollTo({ index: initialIndex, viewPosition: initialPosition }, false), 0);
    return () => {
      clearTimeout(timer);
      pending.current = null;
    };
  }, [initialIndex, initialPosition, scrollTo]);

  return { scrollTo, onScrollToIndexFailed };
}
