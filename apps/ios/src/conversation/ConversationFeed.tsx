import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { FlatList, StyleSheet, View, type LayoutChangeEvent, type ListRenderItemInfo, type ViewToken, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollView, type ScrollViewProps } from "react-native";
import * as Haptics from "expo-haptics";
import Reanimated, { ReduceMotion, useAnimatedRef, useAnimatedStyle, useSharedValue, withSequence, withTiming, type AnimatedRef, type AnimatedStyle, type SharedValue } from "react-native-reanimated";
import { deriveFeed, releasableHeldTurns, settledTurnEnds, type FeedRow } from "@omp-mobile/client-core";
import type { TranscriptEntry } from "@omp-mobile/contracts";
import { motion, useTheme } from "@omp-mobile/native-ui";
import { FeedItem, rowSourceId, type Disclosure } from "./FeedItem";
import { LatestPill } from "./LatestPill";

/** A scroll that settles this close to the end (pt) re-arms following the latest output. */
const AT_END_THRESHOLD = 24;
/** Dragging further than this from the end (pt) stops following and shows the Latest pill. */
const AWAY_THRESHOLD = 96;
/** A drag released without momentum ends its scroll session after this long (T3 `ThreadFeed`). */
const DRAG_SETTLE_MS = 160;
/** Longest the opening position may stay hidden while rows keep measuring. */
const POSITION_MAX_MS = 600;
/** The opening position counts as settled once the list's size has not changed for this long. */
const POSITION_SETTLE_MS = 100;
/** Transcript opacity while it is the last known view rather than live. */
const STALE_OPACITY = 0.75;
const NO_IDS: ReadonlySet<string> = new Set();
/** Open disclosures, per expansion set, for the session they were opened in (row ids repeat across sessions). */
interface Expansion {
  readonly sessionId: string | null;
  readonly ids: Readonly<Record<Disclosure, ReadonlySet<string>>>;
}
const COLLAPSED: Expansion["ids"] = { group: NO_IDS, reasoning: NO_IDS, turn: NO_IDS, local: NO_IDS };
/**
 * A disclosure (tool row, work group, thought, turn fold) settles this long after the list's size last changed:
 * T3's 180ms disclosure plus a frame. Until then the end is not re-pinned, so the tapped row stays put.
 */
const DISCLOSURE_SETTLE_MS = 200;
/** Streaming keeps resizing the list; a disclosure settles at the latest this long after the tap. */
const DISCLOSURE_MAX_MS = 600;

/**
 * Always on, never toggled with `following`: RN iOS records the anchor row before a commit only when the
 * old props have the option, so switching it on mid-drag adjusts against a stale anchor and jumps the list
 * 50–110 pt past the end. While following, `keepAtEnd` still pins the newest row.
 */
const KEEP_READING_POSITION = { minIndexForVisible: 0 } as const;
const REVEAL_TIMING = { duration: 140, reduceMotion: ReduceMotion.System } as const;
const DIM_TIMING = { duration: motion.colorTransition, reduceMotion: ReduceMotion.System } as const;
const INSET_REPIN_MS = motion.composerMorph + 50;

interface FeedOptions {
  readonly transcript: TranscriptEntry[];
  readonly logicalSessionId: string | null;
  readonly running: boolean;
  readonly live: boolean;
  readonly arrivals?: ReadonlyMap<string, number | null>;
  readonly echoId?: string | null;
  readonly onOpenDiff: (turnId: string, path?: string) => void;
  readonly onOpenFile: (path: string, line?: number) => void;
}
const NO_ARRIVALS: ReadonlyMap<string, number | null> = new Map();

/** Subject-neutral transcript state. Dock and keyboard policy remain with the composing screen. */
export function useConversationFeed({ transcript, logicalSessionId, running, live, arrivals = NO_ARRIVALS, echoId = null, onOpenDiff: openDiff, onOpenFile: openFile }: FeedOptions) {
  const hasRows = transcript.length > 0;
  const listRef = useRef<FlatList<FeedRow>>(null);
  const followingRef = useRef(true);
  const [following, setFollowingState] = useState(true);
  const setFollowing = useCallback((next: boolean) => {
    if (followingRef.current === next) return;
    followingRef.current = next;
    setFollowingState(next);
  }, []);
  const userScrollRef = useRef(false);
  const dragSettleTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(dragSettleTimer.current), []);

  // FlatList.scrollToEnd estimates the end from average row heights and ignores the bottom inset (composer +
  // keyboard), which left reopened threads short of the newest row. The native command uses the measured
  // content size plus the inset.
  const scrollToEnd = useCallback((animated: boolean) => {
    (listRef.current?.getNativeScrollRef() as ScrollView | null | undefined)?.scrollToEnd({ animated });
  }, []);

  // Opening position: the list stays invisible while it is pinned to the end, and is shown once its size
  // holds for POSITION_SETTLE_MS (the rows near the end are rendered and measured; FlatList renders them in
  // batches 50 ms apart, so two frames were not enough on a first open), so it never paints mid-scroll.
  // Re-armed whenever rows appear in an empty list (first snapshot, new or switched session).
  const [positioned, setPositioned] = useState(false);
  const positionedRef = useRef(false);
  const revealTimer = useRef<number | undefined>(undefined);
  const revealOpacity = useSharedValue(1);
  const reveal = useCallback(() => {
    clearTimeout(revealTimer.current);
    if (positionedRef.current) return;
    positionedRef.current = true;
    revealOpacity.value = withSequence(withTiming(0, { duration: 0 }), withTiming(1, REVEAL_TIMING));
    setPositioned(true);
  }, [revealOpacity]);
  const hidden = hasRows && !positioned;
  useEffect(() => {
    if (hasRows) return;
    positionedRef.current = false;
    setPositioned(false);
    setFollowing(true);
  }, [hasRows, setFollowing]);
  useEffect(() => {
    if (!hidden) return;
    const timer = setTimeout(reveal, POSITION_MAX_MS);
    return () => clearTimeout(timer);
  }, [hidden, reveal]);
  useEffect(() => () => clearTimeout(revealTimer.current), []);

  // Disclosure (T3 `suspendEndScrollMaintenanceForDisclosure`): while a tapped row opens or closes, the end is
  // not re-pinned, so the row stays under the finger (maintainVisibleContentPosition holds the rows above it).
  // Once the size settles, following resumes only if the list still ends in view; otherwise the reader is
  // left on the opened detail and the Latest pill shows.
  const scrollMetrics = useRef({ offset: 0, viewport: 0, content: 0, inset: 0 });
  // UI-thread end pin while the dock's inset eases: every frame, in the mapper that moves the inset, the
  // offset is set to `max(0, content + inset − viewport)` and KeyboardChatScrollView's own follow is frozen. That
  // follow shifts the offset by each frame's delta from its last reported offset: it fell 44 pt behind a re-expanding
  // question card (the re-pin then scrolled the rest in a second motion ≈170 ms later), and a short transcript
  // was pushed below its top when the dock shrank. Only while following with the keyboard down (its lift is not in
  // the inset); released once the change has settled (`scheduleRepin`) or when the reader drags.
  const scrollRef = useAnimatedRef<Reanimated.ScrollView>();
  const pinning = useSharedValue(false);
  const pinningRef = useRef(false);
  /** `content − viewport` when the pin started (kept current if the content resizes meanwhile). */
  const pinBase = useSharedValue(0);
  const releasePin = useCallback(() => {
    if (!pinningRef.current) return;
    pinningRef.current = false;
    pinning.value = false;
  }, [pinning]);
  const disclosureRef = useRef<{ startedAt: number } | null>(null);
  const disclosureTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(disclosureTimer.current), []);
  const settleDisclosure = useCallback(() => {
    const disclosure = disclosureRef.current;
    if (!disclosure) return;
    clearTimeout(disclosureTimer.current);
    const wait = Math.min(DISCLOSURE_SETTLE_MS, Math.max(0, disclosure.startedAt + DISCLOSURE_MAX_MS - Date.now()));
    disclosureTimer.current = setTimeout(() => {
      disclosureRef.current = null;
      if (userScrollRef.current) return;
      const { offset, viewport, content, inset } = scrollMetrics.current;
      const distance = content + inset - (offset + viewport);
      // Mirrors the drag rule: a detail that opened less than AWAY_THRESHOLD past the end scrolls its tail in and
      // keeps following, instead of raising the Latest pill over its last lines.
      if (distance > AT_END_THRESHOLD && distance <= AWAY_THRESHOLD && followingRef.current) scrollToEnd(true);
      else setFollowing(distance <= AT_END_THRESHOLD);
    }, wait);
  }, [setFollowing, scrollToEnd]);

  /** Content or viewport changed: stay on the newest row while following (and not mid-drag or mid-disclosure). */
  const keepAtEnd = useCallback(() => {
    if (disclosureRef.current) {
      settleDisclosure();
      return;
    }
    if (!followingRef.current || userScrollRef.current) return;
    scrollToEnd(false);
    if (positionedRef.current) return;
    clearTimeout(revealTimer.current);
    revealTimer.current = setTimeout(reveal, POSITION_SETTLE_MS);
  }, [scrollToEnd, reveal, settleDisclosure]);
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      scrollMetrics.current.content = height;
      if (pinningRef.current) pinBase.value = height - scrollMetrics.current.viewport;
      keepAtEnd();
    },
    [keepAtEnd, pinBase],
  );
  const onListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      scrollMetrics.current.viewport = event.nativeEvent.layout.height;
      keepAtEnd();
    },
    [keepAtEnd],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement, contentSize, contentInset } = event.nativeEvent;
      scrollMetrics.current = {
        offset: contentOffset.y,
        viewport: layoutMeasurement.height,
        content: contentSize.height,
        inset: contentInset.bottom,
      };
      const distance = distanceFromEnd(event.nativeEvent);
      if (userScrollRef.current) {
        if (distance > AWAY_THRESHOLD) setFollowing(false);
      } else if (distance <= AT_END_THRESHOLD && !disclosureRef.current) {
        setFollowing(true);
      }
    },
    [setFollowing],
  );
  const finishUserScroll = useCallback(
    (distance: number) => {
      clearTimeout(dragSettleTimer.current);
      userScrollRef.current = false;
      setFollowing(distance <= AWAY_THRESHOLD);
    },
    [setFollowing],
  );
  const onScrollBeginDrag = useCallback(() => {
    clearTimeout(dragSettleTimer.current);
    userScrollRef.current = true;
    releasePin();
  }, [releasePin]);
  // Release velocity is not a reliable momentum signal; give momentum a moment to announce itself.
  const onScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const distance = distanceFromEnd(event.nativeEvent);
      clearTimeout(dragSettleTimer.current);
      dragSettleTimer.current = setTimeout(() => finishUserScroll(distance), DRAG_SETTLE_MS);
    },
    [finishUserScroll],
  );
  const onMomentumScrollBegin = useCallback(() => clearTimeout(dragSettleTimer.current), []);
  const onMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (userScrollRef.current) finishUserScroll(distanceFromEnd(event.nativeEvent));
    },
    [finishUserScroll],
  );
  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    scrollToEnd(true);
  }, [setFollowing, scrollToEnd]);

  // Once an eased inset (dock or note) has settled, the end is re-pinned while the list follows it, unless the reader
  // is dragging or a disclosure is settling. A no-op when the list already sits at the end (as the UI-thread pin leaves
  // it). Changes landing together share one re-pin, animated if any of them asked for it.
  const repinTimer = useRef<number | undefined>(undefined);
  const repinAnimated = useRef(false);
  useEffect(() => () => clearTimeout(repinTimer.current), []);
  const scheduleRepin = useCallback(
    (animated: boolean) => {
      clearTimeout(repinTimer.current);
      if (animated) repinAnimated.current = true;
      repinTimer.current = setTimeout(() => {
        const smooth = repinAnimated.current;
        repinAnimated.current = false;
        releasePin();
        if (followingRef.current && !userScrollRef.current && !disclosureRef.current) scrollToEnd(smooth);
      }, INSET_REPIN_MS);
    },
    [scrollToEnd, releasePin],
  );
  // Stale transcript: dimmed (and labeled by the banner) until it is live again.
  const dimOpacity = useSharedValue(1);
  useEffect(() => {
    dimOpacity.value = withTiming(live || !hasRows ? 1 : STALE_OPACITY, DIM_TIMING);
  }, [dimOpacity, live, hasRows]);
  const listStyle = useAnimatedStyle(() => ({ opacity: revealOpacity.value * dimOpacity.value }));

  // Expansion lives here, keyed by row/group id, never on the rows, so list recycling cannot lose it (T3 feed).
  // Row ids are transcript positions (`m<index>`) that every session reuses, so the sets belong to the session they
  // were opened in: a new or switched-to session starts collapsed instead of opening its rows at the same index.
  const [expansion, setExpansion] = useState<Expansion>(() => ({ sessionId: logicalSessionId, ids: COLLAPSED }));
  const {
    group: expandedGroupIds,
    reasoning: expandedReasoningIds,
    turn: expandedTurnIds,
    local: expandedLocalIds,
  } = expansion.sessionId === logicalSessionId ? expansion.ids : COLLAPSED;
  const folded = useMemo(
    () => deriveFeed(transcript, { expandedGroupIds, expandedReasoningIds, expandedTurnIds, running }),
    [transcript, expandedGroupIds, expandedReasoningIds, expandedTurnIds, running],
  );
  // A turn that settles while the reader watches keeps its work in place; its fold applies once that work is
  // out of view, so folding never pulls rows out from under the reader (T3 folds only settled turns for the same
  // reason). Folds present while the list is still being positioned (opening, reconnecting) apply at once. Turn ids
  // repeat across sessions like row ids, so the released set is the current session's.
  const foldReadyRef = useRef({ sessionId: logicalSessionId, turnIds: new Set<string>() });
  const [foldReleases, setFoldReleases] = useState(0);
  const heldTurnIds = useMemo(() => {
    if (foldReadyRef.current.sessionId !== logicalSessionId) {
      foldReadyRef.current = { sessionId: logicalSessionId, turnIds: new Set() };
    }
    const ready = foldReadyRef.current.turnIds;
    const held = new Set<string>();
    for (const row of folded) {
      if (row.type !== "turn-fold" || ready.has(row.turnId)) continue;
      if (positioned) held.add(row.turnId);
      else ready.add(row.turnId);
    }
    return held.size > 0 ? held : NO_IDS;
    // `foldReleases` re-derives after a release grows the ready set (a ref).
  }, [folded, positioned, foldReleases, logicalSessionId]);
  const rows = useMemo(
    () =>
      heldTurnIds.size === 0
        ? folded
        : deriveFeed(transcript, { expandedGroupIds, expandedReasoningIds, expandedTurnIds, running, heldTurnIds }),
    [folded, heldTurnIds, transcript, expandedGroupIds, expandedReasoningIds, expandedTurnIds, running],
  );
  const foldStateRef = useRef({ folded, rows, heldTurnIds });
  foldStateRef.current = { folded, rows, heldTurnIds };
  const viewableIdsRef = useRef<ReadonlySet<string>>(NO_IDS);
  /**
   * Releases held folds whose hidden rows are off screen, where closing moves nothing in view: below the
   * reader, or while the list sits pinned at its end (`keepAtEnd` re-pins the newest rows after the collapse). Above
   * a reader who scrolled away the hold stays, and the turn reads as it was watched until they return to the end.
   */
  const releaseHeldFolds = useCallback(() => {
    const state = foldStateRef.current;
    if (state.heldTurnIds.size === 0) return;
    const { offset, viewport, content, inset } = scrollMetrics.current;
    const pinnedToEnd =
      followingRef.current &&
      !userScrollRef.current &&
      !disclosureRef.current &&
      content + inset - (offset + viewport) <= AT_END_THRESHOLD;
    const released = releasableHeldTurns(
      state.rows,
      new Set(state.folded.map((row) => row.id)),
      state.heldTurnIds,
      viewableIdsRef.current,
      pinnedToEnd,
    );
    if (released.length === 0) return;
    for (const turnId of released) foldReadyRef.current.turnIds.add(turnId);
    setFoldReleases((count) => count + 1);
  }, []);
  // Viewability runs after layout and scroll.
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: readonly ViewToken<FeedRow>[] }) => {
    viewableIdsRef.current = new Set(viewableItems.map((token) => token.key));
    releaseHeldFolds();
  }).current;
  // Back at the end: holds kept while the reader was away can close now.
  useEffect(() => {
    if (following) releaseHeldFolds();
  }, [following, releaseHeldFolds]);
  const toggle = useCallback(
    (kind: Disclosure, key: string) => {
      // T3 fires a selection tick on every disclosure (thread-work-log.tsx:782, 951, 1038, 1178).
      void Haptics.selectionAsync();
      disclosureRef.current = { startedAt: Date.now() };
      settleDisclosure();
      if (kind === "turn") foldReadyRef.current.turnIds.add(key);
      setExpansion((state) => {
        const ids = state.sessionId === logicalSessionId ? state.ids : COLLAPSED;
        const next = new Set(ids[kind]);
        if (!next.delete(key)) next.add(key);
        return { sessionId: logicalSessionId, ids: { ...ids, [kind]: next } };
      });
    },
    [settleDisclosure, logicalSessionId],
  );
  // Time + copy go under user bubbles and at the end of each settled turn (the turn's last assistant message).
  const turnEnds = useMemo(() => settledTurnEnds(rows, running), [rows, running]);
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<FeedRow>) => {
      const sourceId = rowSourceId(item);
      const turnEnd = turnEnds.get(item.id) ?? null;
      return (
        <FeedItem
          row={item}
          arrivedAt={sourceId === null ? null : (arrivals.get(sourceId) ?? null)}
          turnEnd={turnEnd}
          turnEndArrivedAt={turnEnd === null ? null : (arrivals.get(turnEnd.entry.id) ?? null)}
          live={live}
          replacesPending={sourceId !== null && sourceId === echoId}
          localExpanded={expandedLocalIds.has(item.id)}
          onToggle={toggle}
          onOpenDiff={openDiff}
          onOpenFile={openFile}
          disclosing={disclosureRef.current !== null}
        />
      );
    },
    [arrivals, turnEnds, live, echoId, expandedLocalIds, toggle, openDiff, openFile],
  );
  return { listRef, followingRef, following, hidden, positioned, scrollMetrics, userScrollRef, disclosureRef,
    scrollRef, pinning, pinningRef, pinBase, scheduleRepin, listStyle, rows, renderItem,
    onScroll, onScrollBeginDrag, onScrollEndDrag, onMomentumScrollBegin, onMomentumScrollEnd,
    onContentSizeChange, onListLayout, onViewableItemsChanged, jumpToLatest, hasRows, setFollowing, scrollToEnd };
}
export interface ConversationFeedState {
  readonly listRef: RefObject<FlatList<FeedRow> | null>;
  readonly followingRef: RefObject<boolean>;
  readonly following: boolean;
  readonly hidden: boolean;
  readonly positioned: boolean;
  readonly hasRows: boolean;
  readonly scrollMetrics: RefObject<{ offset: number; viewport: number; content: number; inset: number }>;
  readonly userScrollRef: RefObject<boolean>;
  readonly disclosureRef: RefObject<{ startedAt: number } | null>;
  readonly scrollRef: AnimatedRef<Reanimated.ScrollView>;
  readonly pinning: SharedValue<boolean>;
  readonly pinningRef: RefObject<boolean>;
  readonly pinBase: SharedValue<number>;
  readonly scheduleRepin: (animated: boolean) => void;
  readonly listStyle: AnimatedStyle<{ opacity: number }>;
  readonly rows: FeedRow[];
  readonly renderItem: (item: ListRenderItemInfo<FeedRow>) => ReactElement;
  readonly onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onScrollBeginDrag: () => void;
  readonly onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onMomentumScrollBegin: () => void;
  readonly onMomentumScrollEnd: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onContentSizeChange: (width: number, height: number) => void;
  readonly onListLayout: (event: LayoutChangeEvent) => void;
  readonly onViewableItemsChanged: (info: { viewableItems: readonly ViewToken<FeedRow>[] }) => void;
  readonly jumpToLatest: () => void;
  readonly setFollowing: (following: boolean) => void;
  readonly scrollToEnd: (animated: boolean) => void;
}

export function ConversationFeed({ feed, headerHeight, renderScrollComponent, header, footer, empty, fillEmpty = true }: {
  readonly feed: ConversationFeedState;
  readonly headerHeight: number;
  readonly renderScrollComponent?: (props: ScrollViewProps) => ReactElement<ScrollViewProps>;
  readonly header?: ReactElement;
  readonly footer?: ReactElement;
  readonly empty?: ReactNode;
  readonly fillEmpty?: boolean;
}) {
  const { space } = useTheme();
  return <View style={[styles.flex, feed.hidden ? styles.hidden : null]}>
    <Reanimated.View style={[styles.flex, feed.listStyle]}>
      <FlatList ref={feed.listRef} style={styles.flex} data={feed.rows} keyExtractor={(row) => row.id}
        renderItem={feed.renderItem} renderScrollComponent={renderScrollComponent}
        maintainVisibleContentPosition={KEEP_READING_POSITION} contentInsetAdjustmentBehavior="never"
        scrollIndicatorInsets={{ top: headerHeight }} keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled"
        scrollsToTop={false} contentContainerStyle={[{ paddingHorizontal: space[5], paddingTop: headerHeight + space[4], paddingBottom: space[4] }, !feed.hasRows && fillEmpty ? styles.grow : null]}
        onScroll={feed.onScroll} scrollEventThrottle={16} onScrollBeginDrag={feed.onScrollBeginDrag}
        onScrollEndDrag={feed.onScrollEndDrag} onMomentumScrollBegin={feed.onMomentumScrollBegin}
        onMomentumScrollEnd={feed.onMomentumScrollEnd} onContentSizeChange={feed.onContentSizeChange}
        onLayout={feed.onListLayout} scrollToOverflowEnabled onViewableItemsChanged={feed.onViewableItemsChanged}
        ListHeaderComponent={header} ListEmptyComponent={<>{empty}</>} ListFooterComponent={footer} />
    </Reanimated.View>
  </View>;
}

export function ConversationFeedLatest({ feed }: { readonly feed: ConversationFeedState }) {
  return !feed.following && feed.hasRows && !feed.hidden ? <LatestPill onPress={feed.jumpToLatest} /> : null;
}
/** Points between the viewport's bottom and the end of the content, counting the bottom inset. */
function distanceFromEnd({ contentOffset, contentSize, layoutMeasurement, contentInset }: NativeScrollEvent): number {
  return contentSize.height + contentInset.bottom - (contentOffset.y + layoutMeasurement.height);
}
const styles = StyleSheet.create({ flex: { flex: 1 }, grow: { flexGrow: 1 }, hidden: { opacity: 0 } });
