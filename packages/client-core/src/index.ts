export { createClient, isForegroundAppState } from "./client";
export { companionSupport, operationSupport, type OperationSupport } from "./capabilities";
export { CredentialKeys, normalizeBaseUrl } from "./credentials";
export { resolveReaderLink, type ReaderLinkTarget } from "./reader-links";
export { deriveRecapFooter, type RecapFooterFlags } from "./recap";
export {
  SessionListOrganization,
  commitSessionList,
  reconcileSessionList,
  type SessionListActivity,
  type SessionListCommitOptions,
  type SessionListDescriptor,
  type SessionListSection,
  type SessionListSnapshot,
} from "./session-list";
export { APP_OUTDATED, ClientError, COMPANION_OUTDATED, isProtocolMismatch, outdatedSide, PROTOCOL_MISMATCH } from "./errors";
export {
  presentUsageMeter,
  usageAgeText,
  usageCapacityText,
  type UsageMeterPresentation,
  type UsageMeterTone,
} from "./usage";
export {
  decodeAnswerDrafts,
  decodeDrafts,
  echoedAfter,
  encodeAnswerDrafts,
  encodeDrafts,
  pruneAnswerDrafts,
  recoverDraft,
  resolveSend,
  restoredText,
  withAnswerDraft,
  type AnswerDraft,
  type PendingSend,
  type SendResolution,
  type StoredDraft,
} from "./drafts";
export {
  answerablePendingUi,
  emptyObservation,
  hostTerminalFor,
  reduceEvent,
  reduceEvents,
  reduceSnapshot,
  markStale,
  upsertEntry,
  type EventOutcome,
} from "./observation";
export {
  emptySubagentObservation,
  markSubagentStale,
  reduceSubagentSnapshot,
  reduceSubagentStatus,
  subagentTranscriptKey,
} from "./subagent-observation";
export {
  LIVE_ACTIVITY_ROW_ID,
  agentSpawnSummary,
  commandProgram,
  compactCommand,
  compactionLabel,
  deriveFeed,
  diffLineStats,
  formatDuration,
  releasableHeldTurns,
  settledTurnEnds,
  summarizeWork,
  type AgentSpawnMember,
  type AgentSpawnSummary,
  type AgentTone,
  type ChangedFile,
  type DeriveFeedOptions,
  type EventEntry,
  type FeedRow,
  type FeedRowType,
  type MessageEntry,
  type MessageRow,
  type NoticeEntry,
  type PromptEntry,
  type TaskCall,
  type ThinkingEntry,
  type ToolEntry,
  type WorkIconKind,
  type WorkItem,
  type WorkStatus,
} from "./feed";
export { BackoffMs, backoffDelay } from "./socket";
export { utf8ToBase64 } from "./encoding";
export { VIEW_CACHE_TRANSCRIPT_MAX } from "./view-cache";
export type {
  Client,
  ClientState,
  ClientStore,
  ConnectionState,
  FetchLike,
  FetchResponseLike,
  Grants,
  HostTerminal,
  ObservationState,
  PendingRequest,
  PendingRequestKind,
  PlatformServices,
  SecureStore,
  SubagentObservationState,
  TerminalAttachment,
  TerminalAttachmentState,
  TerminalAttachOptions,
  Timers,
  ViewCacheStorage,
  WebSocketConstructorLike,
  WebSocketLike,
} from "./types";
