import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ForwardedRef,
} from "react";
import {
  ActionSheetIOS,
  Alert,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type ScrollViewProps,
} from "react-native";
import * as Haptics from "expo-haptics";
import { useHeaderHeight } from "@react-navigation/elements";
import {
  KeyboardChatScrollView,
  KeyboardController,
  KeyboardStickyView,
  useKeyboardState,
} from "react-native-keyboard-controller";
import Reanimated, {
  ReduceMotion,
  scrollTo,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type AnimatedRef,
  type LayoutAnimationFunction,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  answerablePendingUi,
  companionSupport,
  deriveRecapFooter,
  echoedAfter,
  isProtocolMismatch,
  PROTOCOL_MISMATCH,
  operationSupport,
  resolveSend,
  type ObservationState,
  type PendingSend,
  type SendResolution,
} from "@omp-mobile/client-core";
import type {
  OmpHostSummary,
  OmpPromptMode,
  PendingAnswer,
  PendingUiEntry,
  TranscriptEntry,
} from "@omp-mobile/contracts";
import {
  AppText,
  COMPOSER_LAYOUT_TRANSITION,
  ComposerDock,
  EmptyState,
  derivePendingUserInputMaxHeight,
  ESTIMATED_KEYBOARD_HEIGHT,
  FONT_SCALE_CAPS,
  MentionPopover,
  RecapRow,
  Symbol,
  motion,
  useReducedMotion,
  UserBubble,
  useTheme,
  withSettledTiming,
  type ComposerSelection,
  type MentionPopoverItem,
} from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import {
  agentStatus,
  contextUsageLabel,
  describeOutcome,
  errorMessage,
  hostCommandPrompt,
  hostTitle,
  NO_REPLY_TEXT,
  OFFLINE_NOTICE,
  offlineNotice,
  outcomeNeedsReading,
  mismatchText,
  refusedSendText,
  relativeTime,
  SEND_REPLY_TIMEOUT_MS,
  sessionName,
  spokenTitle,
  subagentRun,
  subagentTranscriptRoot,
  workingVerb,
  type OutcomeAction,
} from "../client/presentation";
import { useClientState } from "../client/useClientState";
import { useArrivalTimes } from "../conversation/arrivalTimes";
import { CommandPalette, matchingCommands } from "../conversation/CommandPalette";
import {
  detectComposerTrigger,
  mentionItem,
  mentionText,
  normalizeMentionQuotes,
  replaceTrigger,
} from "../conversation/composerTrigger";
import { ConnectionBanner, StatusLine } from "../conversation/ConversationStatus";
import { ConversationFeed, ConversationFeedLatest, useConversationFeed } from "../conversation/ConversationFeed";
import { answerableQuestion, PendingUiDock } from "../conversation/PendingUiDock";
import { WorkingPill } from "../conversation/WorkingPill";
import { QueuedSection } from "../conversation/QueuedSection";
import { useAnswerDrafts } from "../conversation/useAnswerDrafts";
import { useFileMentions } from "../conversation/useFileMentions";
import { useDraft } from "../conversation/useDraft";
import { useSessionCommands } from "../conversation/useSessionCommands";
import type { ScreenProps } from "../navigation/types";
import { HeaderIconButton } from "../ui/Buttons";

/**
 * Longest a reopened session hides the view kept from the last visit while connected, waiting for its
 * snapshot (it usually lands within a few frames of the push; showing the kept view first flashed it).
 */
const KEPT_VIEW_HOLD_MS = 500;
/** How often the "not responding (since …)" note re-reads the clock; `relativeTime` counts in minutes past the first. */
const UNRESPONSIVE_TICK_MS = 15_000;
/** The Latest pill floats this far above the composer. */
const LATEST_GAP = 8;
/** Soft edge where the transcript slides under the header. */
const TOP_FADE = 16;
const TOAST_MS = 3000;
/** A refusal, failure or unknown outcome stays long enough to read its (up to two-line) reason. */
const PROBLEM_TOAST_MS = 5000;
/** How long a sent prompt stays as a pending bubble when OMP does not echo it as a user row. */
const OUTGOING_MAX_MS = 15_000;
/** Accessibility text sizes (the AX1 step and up) at which the question card stops reserving an unseen keyboard. */
const LARGE_TEXT_SCALE = 1.5;
const EMPTY_TRANSCRIPT: TranscriptEntry[] = [];
const NO_PENDING_UI: PendingUiEntry[] = [];
const INSET_TIMING = { duration: motion.composerMorph, reduceMotion: ReduceMotion.System } as const;
/** A layout snap: the target at once, held a frame by `withSettledTiming` so it is mounted. */
const SNAP_TIMING = { duration: 0 } as const;

/**
 * client-core ends a subscription (sets `observation.error`) when the host generation is gone
 * (`generation-changed`, or `stale-generation` when resubscribing) or the companion rejects it.
 */
function endedText(error: string): string {
  if (error === "generation-changed" || error === "stale-generation") return "This OMP session has ended";
  if (isProtocolMismatch(error)) return mismatchText(error);
  return `Not observing this session (${error})`;
}

/** Whether a running OMP accepts a prompt now (`auto` steers) and whether it can queue a follow-up. */
function runningDelivery(host: OmpHostSummary | null): { steer: boolean; followUp: boolean } {
  return {
    steer: operationSupport(host, "omp.prompt.steer").support === "supported",
    followUp: operationSupport(host, "omp.prompt.followUp").support === "supported",
  };
}

/**
 * Why Send is disabled, or null when a prompt may be sent now. `offline`: the notice while not connected.
 * `answering`: an answerable OMP question owns the composer's slot.
 */
function sendBlocker(
  offline: string | null,
  observation: ObservationState | undefined,
  host: OmpHostSummary | null,
  answering: boolean,
): string | null {
  if (offline !== null) return offline;
  if (observation?.error) return endedText(observation.error);
  if (!observation || !host) return "Loading the conversation…";
  if (observation.stale) return "Waiting for a fresh snapshot";
  const prompt = operationSupport(host, "omp.prompt");
  if (prompt.support !== "supported") {
    return `Sending from the phone isn't available${prompt.reason ? `: ${prompt.reason}` : " on this OMP host"}`;
  }
  // OMP is blocked in its dialog until the prompt is answered, so nothing else is sent meanwhile.
  if (observation.pendingUi.length > 0) {
    return answering ? "Answer OMP's question above" : "OMP is waiting for input in the terminal";
  }
  if (observation.runState === "running" && !runningDelivery(host).steer) {
    return "OMP is working — send when it is idle";
  }
  if (observation.runState === "unknown") return "OMP's run state is unknown";
  return null;
}

export function ConversationScreen({ navigation, route }: ScreenProps<"Conversation">) {
  const { hostGeneration } = route.params;
  const theme = useTheme();
  const { colors, space } = theme;
  const reducedMotion = useReducedMotion();
  const client = useClient();
  const insets = useSafeAreaInsets();

  const observation = useClientState((s) => s.observations[hostGeneration]);
  const listedHost = useClientState((s) => s.hosts.items.find((h) => h.hostGeneration === hostGeneration) ?? null);
  const connection = useClientState((s) => s.connection);
  const host = observation?.host ?? listedHost;
  const connected = connection.kind === "connected";
  // The kept view is stale until the snapshot replaces it. While connected it is held back (nothing drawn)
  // for up to KEPT_VIEW_HOLD_MS, so the push opens on the live transcript; offline or slow, it shows, labeled.
  const [keptHold, setKeptHold] = useState(
    () => connected && observation?.stale === true && observation.transcript.length > 0,
  );
  const holdingKept = keptHold && connected && observation?.stale === true;
  useEffect(() => {
    if (!keptHold) return;
    if (!holdingKept) {
      setKeptHold(false);
      return;
    }
    const timer = setTimeout(() => setKeptHold(false), KEPT_VIEW_HOLD_MS);
    return () => clearTimeout(timer);
  }, [keptHold, holdingKept]);

  const { width: windowWidth, height: windowHeight, fontScale } = useWindowDimensions();
  const logicalSessionId = observation?.logicalSessionId ?? host?.logicalSessionId ?? null;
  const { draft, setDraft, clearDraft, beginSend, settleSend, recovered } = useDraft(
    logicalSessionId === null
      ? null
      : { logicalSessionId, sessionFile: host?.logicalSessionId === logicalSessionId ? host.sessionFile : null },
  );
  const [toast, setToast] = useState<string | null>(null);
  const [inFlight, setInFlight] = useState(false);
  /**
   * The prompt just sent, shown as a dimmed bubble from the tap until OMP echoes it as a new user row
   * (the last user row's id changes) or the send fails. The composer clears on tap; drafts.json keeps the
   * prompt until the answer, and the text comes back on failure.
   */
  const [outgoing, setOutgoing] = useState<PendingSend | null>(null);
  /**
   * A prompt whose outcome was unknown (the link dropped between tap and answer, or the app stopped while
   * it was on the wire) and whose text went back into the composer. OMP may still have received it: if a
   * user row with the same text shows up after the last one at send time, the restored draft is cleared
   * (only if untouched since) so one more tap cannot send it twice.
   */
  const unconfirmed = useRef<{ pending: PendingSend; restored: string } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const toastTimer = useRef<number | undefined>(undefined);

  // Observe for the screen's whole life, not per focus: pushing Agents (or any screen) on top must not
  // drop the observation, or the transcript blanks and re-snapshots when the reader comes back.
  useEffect(() => client.observe(hostGeneration), [client, hostGeneration]);
  const arrivals = useArrivalTimes(client, hostGeneration);

  /** `problem`: a refusal, failure or unknown outcome, held longer so its reason can be read. */
  const showToast = useCallback((text: string, problem = false) => {
    clearTimeout(toastTimer.current);
    setToast(text);
    toastTimer.current = setTimeout(() => setToast(null), problem ? PROBLEM_TOAST_MS : TOAST_MS);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // Header: OMP's live session name (renames arrive on `omp.host`), else the last prompt, else the folder. The
  // subtitle is OMP's status line: model · thinking · context · agents · git branch; tapping opens the agent roster.
  const title = host ? hostTitle(host, observation) : (observation?.title ?? "Conversation");
  const agents = observation?.agents ?? [];
  const runningAgents = agents.filter((agent) => agentStatus(agent) === "running").length;
  // A lone agent's run state already shows as Stop/Steer; the running count matters with subagents.
  const agentText =
    agents.length === 0
      ? "Agents"
      : agents.length === 1
        ? "1 agent"
        : `${agents.length} agents${runningAgents > 0 ? ` · ${runningAgents} running` : ""}`;
  const subtitle = [
    host?.model,
    host?.thinkingLevel,
    host?.context ? contextUsageLabel(host.context) : undefined,
    agentText,
    host?.git ? `${host.git.branch}${host.git.dirty ? "*" : ""}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  // Leaves room for the back button and the menu button on both sides of the centered title.
  const titleMaxWidth = Math.max(160, windowWidth - 2 * 80);

  const transcript = (!holdingKept && observation?.transcript) || EMPTY_TRANSCRIPT;
  const hasRows = transcript.length > 0;
  // Every pending OMP prompt; none answerable while the view is stale (a kept view never answers). An ended host
  // waits for nothing: its last prompts are not shown as pending, so no card offers answers or the terminal.
  const pendingUi =
    !holdingKept && observation && !observation.error ? answerablePendingUi(observation) : NO_PENDING_UI;
  const queued = (!holdingKept && observation?.queued) || [];
  const lastUserId = useMemo(() => transcript.findLast((entry) => entry.kind === "user")?.id ?? null, [transcript]);
  // Derived in render so the echoed row replaces the pending bubble in the same commit. Once OMP lists the prompt
  // under Queued (a steer held until the current tool ends), that row is the one place it shows.
  const pendingSend =
    outgoing !== null && outgoing.afterUserId === lastUserId && !queued.some((prompt) => prompt.text.trim() === outgoing.text.trim())
      ? outgoing
      : null;
  // The user row that took the pending bubble's place mounts without the fresh-row fade.
  const echoId = outgoing !== null && outgoing.afterUserId !== lastUserId ? lastUserId : null;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  // A prompt that was on the wire when the app last stopped is watched like one whose answer was unknown.
  useEffect(() => {
    if (recovered) unconfirmed.current = recovered;
  }, [recovered]);
  useEffect(() => {
    const watched = unconfirmed.current;
    if (!watched || !echoedAfter(transcript, watched.pending)) return;
    unconfirmed.current = null;
    // Only an untouched restored draft is cleared; anything the user edited since stays theirs.
    if (draftRef.current !== watched.restored) return;
    clearDraft();
    showToast("Delivered after all — OMP received it");
  }, [transcript, recovered, clearDraft, showToast]);
  useEffect(() => {
    if (!outgoing) return;
    // OMP never echoed it (e.g. the prompt was steered into a running turn): stop showing it as pending.
    const timer = setTimeout(() => setOutgoing(null), OUTGOING_MAX_MS);
    return () => clearTimeout(timer);
  }, [outgoing]);
  const ended = observation?.error ? endedText(observation.error) : null;
  // An ended host runs nothing: no Stop, Steer or working timer for its last known run.
  const running = observation?.runState === "running" && ended === null;
  // Live = what is shown is OMP's current state; otherwise it is the last known view and is labeled so.
  const live = connected && observation !== undefined && !observation.stale && !ended;
  const recap = live
    ? deriveRecapFooter(observation, { pendingSend: pendingSend !== null || inFlight, queuedWork: queued.length > 0 })
    : null;
  // OMP keeps its working loader up while a background subagent runs after the main agent settled; the pill
  // then names the subagents and times them. Stop, Steer and the turn's settling stay with the main agent's run.
  const subagents = live && host ? subagentRun(host, observation) : undefined;
  const working = running || subagents !== undefined;
  // Earliest start the subagents' elapsed times imply: progress frames arrive late by varying amounts, and the
  // pill's clock must not step back. Forgotten once no subagent runs.
  const subagentStart = useRef<number | null>(null);
  const subagentElapsed = subagents?.elapsedMs;
  if (subagents === undefined) subagentStart.current = null;
  else if (subagentElapsed !== undefined) {
    const start = Date.now() - subagentElapsed;
    if (subagentStart.current === null || start < subagentStart.current) subagentStart.current = start;
  }
  const subagentSince = subagentStart.current;
  // The companion marks a running OMP that stopped beating. Its run may still resume, so Stop stays offered;
  // the note replaces the client-side working timer, which would keep counting a run that is not moving.
  const unresponsiveSince = live ? host?.unresponsiveSince : undefined;
  const [unresponsiveClock, setUnresponsiveClock] = useState(() => Date.now());
  useEffect(() => {
    if (unresponsiveSince === undefined) return;
    setUnresponsiveClock(Date.now());
    const timer = setInterval(() => setUnresponsiveClock(Date.now()), UNRESPONSIVE_TICK_MS);
    return () => clearInterval(timer);
  }, [unresponsiveSince]);
  const unresponsiveText =
    unresponsiveSince === undefined
      ? null
      : `OMP is not responding (since ${relativeTime(unresponsiveSince, unresponsiveClock)})`;
  // An answerable ask (the host takes answers from the phone, the view is live) owns the composer's slot.
  const answerSupport = operationSupport(host, "omp.answer-ui");
  const question = answerSupport.support === "supported" ? answerableQuestion(pendingUi, live) : null;
  // Only a live list of pending prompts retires answer drafts; a dropped link keeps what was typed.
  const liveInteractionIds = useMemo(() => (live ? pendingUi.map((entry) => entry.id) : null), [live, pendingUi]);
  const { answerDrafts, setCustomInput } = useAnswerDrafts(logicalSessionId, liveInteractionIds);
  /** The prompt whose answer is on the wire, or accepted and not yet dropped by OMP's `pending-ui`. */
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  useEffect(() => {
    if (live && submittingId !== null && !pendingUi.some((entry) => entry.id === submittingId)) setSubmittingId(null);
  }, [live, submittingId, pendingUi]);

  // Scroll model (T3 `ThreadFeed` live-follow latch): follow the end until the reader drags away. Only a
  // user scroll session (drag through momentum) can stop following; content growth, the composer, and the
  // keyboard never do. While not following, the list keeps the reader's rows in place.
  const headerHeight = useHeaderHeight();

  const openDiff = useCallback(
    (turnId: string, path?: string) => navigation.navigate("Diff", { hostGeneration, turnId, path }),
    [navigation, hostGeneration],
  );
  const hostCwd = host?.cwd ?? null;
  const sessionFile = host?.sessionFile ?? undefined;
  const openFile = useCallback(
    (path: string, line?: number) => {
      void Haptics.selectionAsync();
      navigation.navigate("File", { root: hostCwd, path, line, session: sessionFile });
    },
    [navigation, hostCwd, sessionFile],
  );
  const feed = useConversationFeed({
    transcript, logicalSessionId, running, live, arrivals, echoId,
    onOpenDiff: openDiff, onOpenFile: openFile,
  });
  const {
    following, hidden, followingRef, userScrollRef, disclosureRef, scrollMetrics,
    scrollRef, pinning, pinningRef, pinBase, scheduleRepin,
    setFollowing, scrollToEnd,
  } = feed;
  // The composer floats over the list; its height (plus the keyboard, handled by KeyboardChatScrollView) is
  // the list's bottom inset. It eases with the composer's 220ms morph, and while the list follows the end the
  // UI-thread pin moves the transcript with it in the same frames. A growing dock still re-pins once the inset
  // settles, a no-op after a pin.
  const composerInset = useSharedValue(0);
  const dockHeightRef = useRef(0);
  /** The dock's last measured height, for the composer slot's layout transition (read on the UI thread). */
  const dockHeight = useSharedValue(0);
  const onDockLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      const previous = dockHeightRef.current;
      dockHeightRef.current = height;
      dockHeight.value = height;
      if (composerInset.value === 0) {
        composerInset.value = height;
        return;
      }
      const grew = previous > 0 && height > previous;
      const { content, viewport } = scrollMetrics.current;
      const pin =
        height !== previous &&
        followingRef.current &&
        !userScrollRef.current &&
        !disclosureRef.current &&
        content > 0 &&
        viewport > 0 &&
        !KeyboardController.isVisible();
      if (pin) {
        pinBase.value = content - viewport;
        pinning.value = true;
        pinningRef.current = true;
      }
      composerInset.value = withTiming(height, INSET_TIMING);
      if (pin || grew) scheduleRepin(grew);
    },
    [composerInset, dockHeight, pinBase, pinning, scheduleRepin],
  );
  // The status note floats above the dock (T3's floating working control) and never changes the dock's measured
  // height: inside the dock, a note going away jumped the transcript 23 pt. Its height is its own term of the
  // inset, eased on the UI thread, and the end is re-pinned once it settles.
  const noteCoverage = useSharedValue(0);
  const noteHeightRef = useRef(0);
  const onNoteLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (height === noteHeightRef.current) return;
      noteHeightRef.current = height;
      noteCoverage.value = withTiming(height, INSET_TIMING);
      scheduleRepin(false);
    },
    [noteCoverage, scheduleRepin],
  );
  const listInset = useSharedValue(0);
  useAnimatedReaction(
    () => composerInset.value + noteCoverage.value,
    (value) => {
      listInset.value = value;
      // Same mapper pass as the inset, so the offset lands in the frame the inset does (the FlatList allows the
      // overflow; the command would otherwise clamp it to the previous frame's inset).
      if (pinning.value) scrollTo(scrollRef, 0, Math.max(0, pinBase.value + value), false);
    },
  );
  // The Working/Latest pills keep their gap above the note as it comes and goes.
  const pillsStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -noteCoverage.value }] }));
  // With the keyboard up the dock (and the list's lift) drops by `keyboardOffset` into the padding it keeps for the
  // home indicator: the composer by the whole inset (it rides `space[2]` above the keys), the question card only by its
  // `space[3]`, so the card keeps the inset as air above the keyboard like T3's (≈34 pt).
  const keyboardOffset = question !== null ? space[3] : insets.bottom;
  const renderScrollComponent = useCallback(
    (props: ScrollViewProps) => (
      <ChatScrollView
        {...props}
        scrollRef={scrollRef}
        keyboardLiftBehavior="whenAtEnd"
        offset={keyboardOffset}
        extraContentPadding={listInset}
        freeze={pinning}
        applyWorkaroundForContentInsetHitTestBug
      />
    ),
    [keyboardOffset, listInset, pinning, scrollRef],
  );
  const composerSlotLayout = useMemo(() => composerSlotTransition(dockHeight), [dockHeight]);

  // When the current run started, as this screen saw it (the Working pill's fallback clock).
  const [runSeenAt, setRunSeenAt] = useState<number | null>(null);
  useEffect(() => setRunSeenAt(working ? Date.now() : null), [working]);
  // A light tap when the run the reader is watching finishes.
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running && live) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    wasRunning.current = running;
  }, [running, live]);

  /** The tmux session OMP runs in, matched by tmux session id; otherwise explain and offer the list. */
  const openTerminal = useCallback(async () => {
    await client.refreshTerminals().catch(() => undefined);
    const target = client.hostTerminalFor(hostGeneration);
    const terminal = target
      ? client.store.getState().terminals.items.find((t) => t.terminalId === target.terminalId)
      : undefined;
    if (target) {
      navigation.navigate("Terminal", { terminalId: target.terminalId, name: terminal?.name ?? target.terminalId });
      return;
    }
    Alert.alert(
      "Terminal not found",
      host?.tmux
        ? "OMP's tmux session is not on the tmux server the companion lists (it lists your default server)."
        : "This OMP is not running inside tmux, so there is no terminal to open.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Show terminals", onPress: () => navigation.popTo("Home") },
      ],
    );
  }, [client, host, hostGeneration, navigation]);

  const notice = offlineNotice(connection);
  const blocker = sendBlocker(connected ? null : notice, observation, host, question !== null);
  const delivery = runningDelivery(host);
  const canAbort = connected && host !== null && operationSupport(host, "omp.abort").support !== "unsupported";

  const send = useCallback(
    async (mode: OmpPromptMode) => {
      // OMP expands only ASCII `@"…"`; the keyboard's smart quotes inside a mention become `"` (prose keeps them).
      const text = normalizeMentionQuotes(draft.trim());
      if (!text) return;
      // A tap on Send is never silent: a refusal says why.
      if (blocker || inFlight || !logicalSessionId) {
        showToast(refusedSendText(blocker, inFlight), true);
        return;
      }
      // From here inFlight is released however the send ends: an answer, a throw (while preparing the send too),
      // or no answer within SEND_REPLY_TIMEOUT_MS. A stuck inFlight would refuse every later Send.
      setInFlight(true);
      let noReplyTimer: number | undefined;
      try {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        // Sending re-arms following, so the prompt's bubble lands in view when OMP echoes it.
        setFollowing(true);
        scrollToEnd(true);
        const sent: PendingSend = { text, afterUserId: lastUserId };
        // OMP echoes no user row for a listed extension/custom command, so its bubble settles on the receipt.
        const command = mode === "followUp" ? null : hostCommandPrompt(text, host?.commands ?? []);
        // The composer empties now; drafts.json keeps the prompt until OMP answers.
        beginSend(sent);
        // A follow-up is listed under "Queued" by OMP, not as a new user row.
        if (mode !== "followUp") setOutgoing(sent);
        const settle = (resolution: SendResolution) => {
          if (resolution === "delivered") {
            settleSend(sent, "delivered");
            if (command !== null) setOutgoing((current) => (current === sent ? null : current));
            return;
          }
          setOutgoing(null);
          // The echo can beat the answer (reconnect snapshot first): then it was delivered; nothing to restore.
          if (resolution === "restore-unconfirmed" && echoedAfter(transcriptRef.current, sent)) {
            settleSend(sent, "delivered");
            showToast("Delivered after all — OMP received it");
            return;
          }
          const restored = settleSend(sent, "restore");
          unconfirmed.current =
            resolution === "restore-unconfirmed" && restored !== null ? { pending: sent, restored } : null;
        };
        const noReply = new Promise<null>((resolve) => {
          noReplyTimer = setTimeout(() => resolve(null), SEND_REPLY_TIMEOUT_MS);
        });
        try {
          const result = await Promise.race([client.omp.prompt(hostGeneration, logicalSessionId, text, mode), noReply]);
          if (result === null) {
            // It may still land: the text comes back, and is cleared again if OMP echoes it.
            showToast(NO_REPLY_TEXT, true);
            settle("restore-unconfirmed");
            return;
          }
          const action: OutcomeAction =
            mode === "followUp" ? "followUp" : command !== null ? "command" : running ? "steer" : "prompt";
          showToast(describeOutcome(action, result), outcomeNeedsReading(result));
          settle(resolveSend(result.outcome));
        } catch (cause) {
          showToast(`Not sent: ${errorMessage(cause)}`, true);
          settle(resolveSend("error"));
        }
      } catch (cause) {
        // Preparing or settling the send threw: the tap still says so.
        showToast(`Send failed: ${errorMessage(cause)}`, true);
      } finally {
        clearTimeout(noReplyTimer);
        setInFlight(false);
      }
    },
    [
      draft,
      logicalSessionId,
      blocker,
      inFlight,
      setFollowing,
      scrollToEnd,
      running,
      host,
      client,
      hostGeneration,
      showToast,
      beginSend,
      settleSend,
      lastUserId,
    ],
  );

  /** While OMP runs: steer now (the TUI's Enter) or hold the prompt until the turn ends (Ctrl+Enter). */
  const openSendOptions = useCallback(() => {
    void Haptics.selectionAsync();
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: "OMP is working",
        options: ["Steer now", "Queue as follow-up", "Cancel"],
        cancelButtonIndex: 2,
        userInterfaceStyle: theme.scheme,
      },
      (index) => {
        if (index === 0) void send("auto");
        else if (index === 1) void send("followUp");
      },
    );
  }, [send, theme.scheme]);

  const stop = useCallback(async () => {
    try {
      const result = await client.omp.abort(hostGeneration);
      showToast(describeOutcome("abort", result), outcomeNeedsReading(result));
    } catch (cause) {
      showToast(`Stop not sent: ${errorMessage(cause)}`, true);
    }
  }, [client, hostGeneration, showToast]);

  /**
   * Answers (or cancels) one pending OMP prompt. The card shows "Sending…" until the outcome; after `accepted` it
   * stays so until OMP's `pending-ui` drops the prompt, which is the only thing that removes it (never optimistic).
   */
  const answer = useCallback(
    async (entry: PendingUiEntry, pending: PendingAnswer, action: Extract<OutcomeAction, "answer" | "answer-cancel">) => {
      if (logicalSessionId === null) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      setSubmittingId(entry.id);
      let settled = false;
      try {
        const result = await client.omp.answer(hostGeneration, entry.id, pending, logicalSessionId);
        showToast(describeOutcome(action, result), outcomeNeedsReading(result));
        settled = result.outcome === "accepted";
      } catch (cause) {
        showToast(`Answer not sent: ${errorMessage(cause)}`, true);
      } finally {
        if (!settled) setSubmittingId((current) => (current === entry.id ? null : current));
      }
    },
    [client, hostGeneration, logicalSessionId, showToast],
  );
  const cancelQuestion = useCallback(
    (entry: PendingUiEntry) => {
      Alert.alert(
        "Cancel OMP's question?",
        "OMP stops the current turn, as Esc does in its dialog in the terminal.",
        [
          { text: "Keep answering", style: "cancel" },
          {
            text: "Cancel question",
            style: "destructive",
            onPress: () => void answer(entry, { kind: "cancel" }, "answer-cancel"),
          },
        ],
      );
    },
    [answer],
  );

  const openModelPicker = useCallback(
    () => navigation.navigate("ModelPicker", { hostGeneration }),
    [navigation, hostGeneration],
  );
  const commands = useSessionCommands({
    host,
    hostGeneration,
    logicalSessionId,
    currentName: sessionName(host, observation),
    scheme: theme.scheme,
    showToast,
    openModelPicker,
  });

  const newSession = useCallback(() => {
    const support = operationSupport(host, "omp.session.new");
    if (support.support !== "supported") {
      Alert.alert("New session unavailable", support.reason ?? "This OMP host cannot start a new session.");
      return;
    }
    Alert.alert(
      "Start a new session?",
      "OMP on the Mac leaves this conversation (it stays saved and can be switched back to) and starts an empty one.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "New session",
          onPress: () => {
            client.omp.newSession(hostGeneration).then(
              (result) => showToast(describeOutcome("session-new", result), outcomeNeedsReading(result)),
              (cause: unknown) => showToast(`New session not started: ${errorMessage(cause)}`, true),
            );
          },
        },
      ],
    );
  }, [client, host, hostGeneration, showToast]);

  const switchSession = useCallback(() => {
    const support = operationSupport(host, "omp.session.switch");
    if (!host || support.support !== "supported") {
      Alert.alert("Switching unavailable", support.reason ?? "This OMP host cannot switch sessions.");
      return;
    }
    if (running) {
      Alert.alert("OMP is working", "Stop the current run or wait until OMP is idle, then switch.");
      return;
    }
    navigation.navigate("SwitchSession", { hostGeneration, cwd: host.cwd });
  }, [host, hostGeneration, navigation, running]);

  const openMenu = useCallback(() => {
    const actions: readonly { label: string; run: () => void }[] = [
      { label: "New session", run: newSession },
      { label: "Switch session…", run: switchSession },
      { label: "Rename session…", run: commands.rename },
      { label: "Thinking level…", run: commands.thinking },
      { label: "Model…", run: commands.model },
      { label: "Compact context", run: commands.compact },
      { label: "Open terminal", run: () => void openTerminal() },
    ];
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: [...actions.map((action) => action.label), "Cancel"],
        cancelButtonIndex: actions.length,
        userInterfaceStyle: theme.scheme,
      },
      (index) => actions[index]?.run(),
    );
  }, [newSession, switchSession, commands, openTerminal, theme.scheme]);

  const openAgents = useCallback(() => navigation.navigate("Agents", {
    hostGeneration, root: subagentTranscriptRoot(host, logicalSessionId),
  }), [navigation, hostGeneration, host, logicalSessionId]);
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <Pressable
          accessible
          accessibilityRole="button"
          accessibilityLabel={`${spokenTitle(title)}${subtitle ? `, ${subtitle}` : ""}`}
          accessibilityHint="Shows the agents in this session"
          onPress={openAgents}
          style={({ pressed }) => [
            styles.headerTitle,
            { maxWidth: titleMaxWidth, opacity: pressed ? theme.motion.pressedOpacity : 1 },
          ]}
        >
          {/* Two lines must fit the 44pt navigation bar at every text size. */}
          <AppText
            variant="headline"
            weight="bold"
            numberOfLines={1}
            ellipsizeMode="tail"
            maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}
            style={styles.tight}
          >
            {title}
          </AppText>
          {/* The chevron marks the subtitle as the way into the agent roster. */}
          <View style={[styles.subtitleRow, { gap: space[1] }]}>
            <AppText
              variant="caption"
              tone="muted"
              numberOfLines={1}
              ellipsizeMode="tail"
              maxFontSizeMultiplier={FONT_SCALE_CAPS.navTitleTwoLine}
              style={styles.shrink}
            >
              {subtitle}
            </AppText>
            <Symbol name="chevron.right" size={9} weight="semibold" tintColor={colors.iconMuted} />
          </View>
        </Pressable>
      ),
      headerRight: () => (
        <HeaderIconButton
          symbol="ellipsis.circle"
          accessibilityLabel="Session actions"
          onPress={openMenu}
          disabled={!connected || host === null}
        />
      ),
    });
  }, [
    navigation,
    title,
    subtitle,
    openAgents,
    titleMaxWidth,
    theme.motion.pressedOpacity,
    space,
    colors.iconMuted,
    openMenu,
    connected,
    host,
  ]);

  // `incomplete` with nothing shown: a new or switched session whose snapshot is on its way.
  const loading =
    !ended &&
    (!observation ||
      observation.completeness === "unknown" ||
      (observation.completeness === "incomplete" && transcript.length === 0));
  // One notice for "not live": offline, reconnecting, catching up, or ended with the last view kept.
  // "Last known" only makes sense once something was loaded; before that the empty state explains.
  const bannerText = ended
    ? hasRows
      ? `${ended} — showing the last known conversation`
      : null
    : !connected
      ? hasRows
        ? `${notice}. Showing the last known conversation.`
        : notice
      : loading || holdingKept
        ? null
        : observation?.stale
          ? "Catching up — this view may be behind OMP"
          : null;
  const canRetry = connection.kind === "disconnected" || connection.kind === "reconnecting";
  /** Restart the socket now instead of waiting out the reconnect backoff (as Home's pull to refresh does). */
  const retryConnection = useCallback(() => {
    client.disconnect();
    client.connect().catch(() => undefined);
  }, [client]);
  // The banner or the empty state already says why Send is blocked; the line only adds what they don't. A question
  // that owns the composer's slot is its own instruction.
  const statusText =
    toast ??
    unresponsiveText ??
    (holdingKept || bannerText !== null || question !== null || (!hasRows && (loading || ended !== null))
      ? null
      : blocker);
  // Offline is said once, in the banner; the composer keeps its normal prompt with Send disabled.
  const placeholder = running && delivery.steer
      ? "Steer OMP"
      : "Message OMP";
  // The composer's cursor as the input last reported it; before any report (a restored draft), the draft's end.
  const [selection, setSelection] = useState<ComposerSelection | null>(null);
  // Where a pick puts the cursor. It is handed to the input for one commit only: a selection prop left in place
  // would pull the cursor back on every later tap.
  const [placedSelection, setPlacedSelection] = useState<ComposerSelection | undefined>(undefined);
  useEffect(() => setSelection(null), [logicalSessionId]);
  useEffect(() => {
    if (placedSelection === undefined) return;
    const frame = requestAnimationFrame(() => setPlacedSelection(undefined));
    return () => cancelAnimationFrame(frame);
  }, [placedSelection]);
  const trigger = useMemo(
    () => detectComposerTrigger(draft, selection ?? { start: draft.length, end: draft.length }),
    [draft, selection],
  );
  // A `/name` opening the draft lists OMP's own commands (extensions, custom, MCP, files); sending goes through
  // omp.prompt.
  const hostCommands = host?.commands;
  const paletteCommands = useMemo(
    () => (trigger?.kind === "command" ? matchingCommands(hostCommands ?? [], trigger.query) : []),
    [hostCommands, trigger],
  );
  // An `@` mention at the cursor lists files and folders in the session's folder; OMP reads `@path` on send. A
  // companion without `files.list` is never asked and no list shows.
  const filesListed = companionSupport(connection, "files.list").support === "supported";
  const mentionEntries = useFileMentions(
    client,
    hostCwd,
    trigger?.kind === "path" ? trigger.query : null,
    filesListed,
  );
  const mentionItems = useMemo(() => mentionEntries.map(mentionItem), [mentionEntries]);
  const placeAtTrigger = useCallback(
    (text: string, trailingSpace: boolean) => {
      if (trigger === null) return;
      const next = replaceTrigger(draft, trigger, text, trailingSpace);
      const cursor = { start: next.cursor, end: next.cursor };
      setDraft(next.value);
      setSelection(cursor);
      setPlacedSelection(cursor);
    },
    [draft, trigger, setDraft],
  );
  const pickCommand = useCallback((name: string) => placeAtTrigger(`/${name}`, true), [placeAtTrigger]);
  const pickMention = useCallback(
    (_item: MentionPopoverItem, index: number) => {
      const entry = mentionEntries[index];
      if (entry === undefined) return;
      // The same selection tick as a file chip.
      void Haptics.selectionAsync();
      // A folder stays open for typing on into it (no trailing space, OMP's TUI); a file ends the mention.
      placeAtTrigger(mentionText(entry.path, entry.kind), entry.kind === "file");
    },
    [mentionEntries, placeAtTrigger],
  );
  // T3 keeps room for the keyboard the card's "Other" field raises, so the card never jumps when it opens. At
  // accessibility text sizes that reserve left about one option in view: there the card reserves only a
  // keyboard that is up (the composer is hidden while the card owns its slot, so that is the card's field).
  const shownKeyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  const questionMaxHeight = derivePendingUserInputMaxHeight({
    windowHeight,
    keyboardHeight: fontScale >= LARGE_TEXT_SCALE ? shownKeyboardHeight : ESTIMATED_KEYBOARD_HEIGHT,
    navigationHeaderHeight: headerHeight,
    composerOverlapHeight: insets.bottom + space[3],
  });
  // T3's "Working for …" control. Timed from OMP's turn start when the bridge reports it, else from the prompt
  // (or background-job notice) that started the run, on OMP's clock; else from when this screen saw the run begin.
  const activityStartedAt = host?.activity?.startedAt;
  const workingSince = useMemo(() => {
    if (!working || !live) return null;
    if (!running) return subagentSince ?? runSeenAt;
    const turnStart = activityStartedAt === undefined ? Number.NaN : Date.parse(activityStartedAt);
    if (Number.isFinite(turnStart)) return Math.min(turnStart, Date.now());
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
      const entry = transcript[index]!;
      const startsRun =
        entry.kind === "user" ||
        (entry.kind === "skillPrompt" && entry.attribution === "user") ||
        (entry.kind === "custom" && entry.customType === "async-result");
      if (!startsRun) continue;
      const at = entry.timestamp === undefined ? Number.NaN : Date.parse(entry.timestamp);
      return Number.isFinite(at) ? Math.min(at, Date.now()) : runSeenAt;
    }
    return runSeenAt;
  }, [working, running, live, transcript, runSeenAt, activityStartedAt, subagentSince]);
  // T3 hides the floating status while a request is pending (ThreadDetailScreen.tsx:387-389): the card is the status.
  // A host that is not responding shows that note instead of a timer.
  const pillSince = pendingUi.length === 0 && unresponsiveSince === undefined ? workingSince : null;
  const verb = pillSince === null ? undefined : running ? workingVerb(host, transcript) : subagents?.label;
  const emptyTitle =
    ended ?? (loading ? (connected ? "Loading conversation" : "Conversation not loaded") : "No messages yet");
  const emptyDetail = ended
    ? observation?.error && isProtocolMismatch(observation.error)
      ? `Couldn't read ${observation.error.slice(PROTOCOL_MISMATCH.length + 2)}`
      : "Open a live OMP session from the home screen."
    : loading
      ? connected
        ? "Fetching the current session from OMP on your Mac."
        : notice === OFFLINE_NOTICE
          ? "It loads when the companion on your Mac is reachable again."
          : "It loads once the companion and this app speak the same version."
      : "Messages from this OMP session appear here as they happen.";
  // Header edge (T3 scroll-edge treatment): header color down to the bar's bottom, then fading out.
  const topFadeHeight = headerHeight + TOP_FADE;
  const topFade = `linear-gradient(to bottom, ${colors.header} 0%, ${colors.header} ${
    (headerHeight / topFadeHeight) * 100
  }%, ${colors.canvas}00 100%)`;

  return (
    <View style={[styles.flex, { backgroundColor: colors.canvas }]}>
      <ConversationFeed
        feed={feed}
        headerHeight={headerHeight}
        renderScrollComponent={renderScrollComponent}
        fillEmpty={!pendingSend && queued.length === 0}
        empty={holdingKept || pendingSend || queued.length > 0 ? null : (
          <View style={[styles.flex, styles.center]}>
            <EmptyState title={emptyTitle} detail={emptyDetail} />
          </View>
        )}
        footer={<>
          {recap !== null ? <RecapRow text={recap} /> : null}
          {pendingSend ? (
            <UserBubble text={pendingSend.text} meta="Sending…" style={[styles.outgoing, { marginBottom: space[5] }]} />
          ) : null}
          <QueuedSection queued={queued} />
        </>}
      />

      <View
        pointerEvents="none"
        style={[styles.topFade, { height: topFadeHeight, experimental_backgroundImage: topFade }]}
      />

      {/* Composer, notices and the Latest pill ride the keyboard frame-by-frame (T3 ThreadDetailScreen). */}
      <KeyboardStickyView
        pointerEvents="box-none"
        offset={{ closed: 0, opened: keyboardOffset }}
        style={styles.dockLayer}
      >
        {(!following && hasRows && !hidden) || pillSince !== null ? (
          <Reanimated.View
            pointerEvents="box-none"
            style={[styles.pills, { marginBottom: LATEST_GAP, gap: space[2] }, pillsStyle]}
          >
            {pillSince !== null ? <WorkingPill startedAt={pillSince} verb={verb} /> : null}
            <ConversationFeedLatest feed={feed} />
          </Reanimated.View>
        ) : null}
        <Reanimated.View layout={reducedMotion ? undefined : COMPOSER_LAYOUT_TRANSITION} onLayout={onDockLayout}>
          {/* Rides the dock's top edge without being part of its height. */}
          <View pointerEvents="none" style={styles.noteLayer} onLayout={onNoteLayout}>
            {statusText ? <StatusLine key={statusText} text={statusText} /> : null}
          </View>
          {bannerText ? (
            <ConnectionBanner text={bannerText} onRetry={!connected && canRetry ? retryConnection : undefined} />
          ) : null}
          {/* Above the composer, so a question card leaving fades out over it rather than under it. */}
          <View style={styles.pendingLayer}>
            <PendingUiDock
              entries={pendingUi}
              question={question}
              answerSupport={answerSupport}
              answerDrafts={answerDrafts}
              onChangeCustomInput={setCustomInput}
              submittingId={submittingId}
              onSubmit={(entry, answers) => void answer(entry, { kind: "select", answers }, "answer")}
              onCancel={cancelQuestion}
              onOpenTerminal={() => void openTerminal()}
              onStop={running && canAbort ? () => void stop() : undefined}
              maxHeight={questionMaxHeight}
              bottomInset={question !== null ? insets.bottom : 0}
            />
          </View>
          <Reanimated.View collapsable={false} layout={reducedMotion ? undefined : composerSlotLayout}>
            {question === null ? (
              <>
                <CommandPalette commands={paletteCommands} onPick={pickCommand} />
                <MentionPopover
                  header="Files"
                  accessibilityLabel="Matching files"
                  items={mentionItems}
                  onPick={pickMention}
                />
              </>
            ) : null}
            {/* An answerable question takes the composer's slot; the composer stays mounted so its draft survives. */}
            <View style={question !== null ? styles.none : undefined}>
              <ComposerDock
                value={draft}
                onChangeText={setDraft}
                selection={placedSelection}
                onSelectionChange={setSelection}
                onSend={() => void send("auto")}
                onStop={() => void stop()}
                placeholder={placeholder}
                running={running && canAbort}
                sendLabel={running && delivery.steer ? "Steer" : undefined}
                onLongPressSend={running && delivery.followUp ? openSendOptions : undefined}
                onPressSendOptions={running && delivery.followUp ? openSendOptions : undefined}
                sendOptionsLabel="Steer or queue as follow-up"
                sendDisabled={blocker !== null || inFlight}
                onPressSendDisabled={() => showToast(refusedSendText(blocker, inFlight), true)}
                bottomInset={insets.bottom}
              />
            </View>
          </Reanimated.View>
        </Reanimated.View>
      </KeyboardStickyView>
    </View>
  );
}


type ChatScrollViewProps = ComponentPropsWithoutRef<typeof KeyboardChatScrollView> & {
  /** Also receives the scroll view, for UI-thread `scrollTo` (FlatList replaces the rendered element's `ref`). */
  readonly scrollRef: AnimatedRef<Reanimated.ScrollView>;
};

/** KeyboardChatScrollView that hands its scroll view to FlatList and to an animated ref. */
const ChatScrollView = forwardRef(function ChatScrollView(
  { scrollRef, ...props }: ChatScrollViewProps,
  ref: ForwardedRef<Reanimated.ScrollView>,
) {
  const setRef = useCallback(
    (node: Reanimated.ScrollView | null) => {
      scrollRef(node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [scrollRef, ref],
  );
  return <KeyboardChatScrollView {...props} ref={setRef} />;
});

/**
 * The composer's slot when the question card gives way to it. The slot comes out of height 0 (the composer
 * was `display: none` under the card) while the dock glides its top edge down from the card's top with
 * COMPOSER_LAYOUT_TRANSITION, which drew the composer at the card's top edge mid-screen and slid it ≈170 pt down.
 * Started that far down inside the dock and eased back on the dock's clock (both are layout animations of one
 * mount), the slot holds the composer still at the bottom while the card fades out over it: the mirror of the card's
 * entry, where the composer goes at once and the card rises. Any other change of the slot snaps; the composer's own
 * morph animates inside it.
 *
 * A snap is still a layout animation, and Reanimated 4.5 never mounts one that settles before the flush (see
 * `withSettledTiming`): plain target values left the slot at its previous frame. A draft that wraps turns the
 * composer into the card right after the screen mounts (a reopened session restores its draft), so the slot kept the
 * capsule's 97 pt while the card drew 189 pt; hit-testing clips to the slot's frame, so Send and the bottom of the
 * card took no touches (they fell through to the transcript) until an unrelated commit laid the slot out again.
 * The snap holds its target for one frame, which is mounted.
 */
function composerSlotTransition(dockHeight: SharedValue<number>): LayoutAnimationFunction {
  return (values) => {
    "worklet";
    const target = {
      originX: values.targetOriginX,
      originY: values.targetOriginY,
      width: values.targetWidth,
      height: values.targetHeight,
    };
    // The slot is the dock's last child, so its bottom is the dock's new height; `dockHeight` is still the old one.
    const travel = dockHeight.value - (values.targetOriginY + values.targetHeight);
    if (values.currentHeight > 0 || dockHeight.value === 0 || travel === 0) {
      return {
        initialValues: target,
        animations: {
          originX: withSettledTiming(values.targetOriginX, SNAP_TIMING),
          originY: withSettledTiming(values.targetOriginY, SNAP_TIMING),
          width: withSettledTiming(values.targetWidth, SNAP_TIMING),
          height: withSettledTiming(values.targetHeight, SNAP_TIMING),
        },
      };
    }
    return {
      initialValues: { ...target, originY: values.targetOriginY + travel },
      animations: { ...target, originY: withSettledTiming(values.targetOriginY, INSET_TIMING) },
    };
  };
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { justifyContent: "center" },
  none: { display: "none" },
  headerTitle: { alignItems: "center" },
  tight: { letterSpacing: -0.4 },
  subtitleRow: { flexDirection: "row", alignItems: "center" },
  shrink: { flexShrink: 1 },
  topFade: { position: "absolute", top: 0, left: 0, right: 0 },
  dockLayer: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, justifyContent: "flex-end" },
  outgoing: { opacity: 0.6 },
  pills: { flexDirection: "row", justifyContent: "center", alignItems: "center" },
  noteLayer: { position: "absolute", left: 0, right: 0, bottom: "100%" },
  pendingLayer: { zIndex: 1 },
});
