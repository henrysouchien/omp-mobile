import { isRecord } from "./guards";

/**
 * Structural view of the slice of the OMP extension API this bridge uses (oh-my-pi v18.4).
 * Nothing here is imported from OMP: every runtime value comes from the injected `api` / `api.pi`
 * (packages/coding-agent/src/extensibility/extensions/loader.ts:192-198). Fields are optional where
 * the bridge must fail closed if a future OMP drops them.
 */

/**
 * The activation self-check of the main session (index.ts, at every `session_start`): logged as `self-check <json>`
 * and the only input of the `omp.answer-ui` / `omp.command` verdicts ({@link laneSupport}).
 */
export interface SelfCheck {
  ompVersion: string;
  /** Ask-lane surfaces missing on this OMP (ask-tool.ts `probeAskSurfaces`), as the bridge reads them. */
  ask: string[];
  /** Command-lane surfaces missing ({@link probeCommandSurfaces}). */
  command: string[];
  /** The `ask` override was registered by the extension factory. */
  askRegistered: boolean;
  /** The override owns `ask` on this session (`AskOverride.activate`). */
  askOwned: boolean;
}

/** Per interposition lane: `true`, or why the lane is off. */
export interface LaneSupport {
  answer: true | string;
  command: true | string;
}

function missingSurfaces(version: string, missing: readonly string[]): string | undefined {
  return missing.length === 0 ? undefined : `OMP ${version}: ${missing.join(", ")} missing; update the bridge`;
}

/** The lane verdicts a {@link SelfCheck} implies: missing surfaces, then registration and session ownership. */
export function laneSupport(check: SelfCheck): LaneSupport {
  const answer =
    missingSurfaces(check.ompVersion, check.ask) ??
    (!check.askRegistered
      ? "the bridge could not take over OMP's ask tool on this OMP"
      : check.askOwned || "the bridge does not own ask on this session (needs the main agent in a terminal with ask enabled)");
  return { answer, command: missingSurfaces(check.ompVersion, check.command) ?? true };
}

/**
 * Command-lane self-check: the OMP surfaces `omp.command` drives (host.ts `#runCommand`, `#readCommands`,
 * `#readModels`), named as the bridge reads them; empty when all are present. Only presence is observable without
 * running a command: `ctx.compact` must take the argument that carries `{ onComplete, onError }`, whose callbacks
 * only show when OMP compacts (an OMP that never calls them gets `unknown`/`no-receipt`, never a false `admitted`).
 */
export function probeCommandSurfaces(api: OmpExtensionApi, session: OmpAgentSession): string[] {
  const missing = (["getCommands", "setSessionName", "setThinkingLevel", "setServiceTier", "setModel"] as const)
    .filter((name) => typeof api[name] !== "function")
    .map((name) => `api.${name}`);
  let ctx: unknown;
  try {
    ctx = session.extensionRunner?.createCommandContext();
  } catch {
    // Reported below as the missing command context.
  }
  if (!isRecord(ctx)) return [...missing, "session.extensionRunner.createCommandContext"];
  const models = isRecord(ctx.models) ? ctx.models : undefined;
  if (typeof models?.list !== "function") missing.push("ctx.models.list");
  if (typeof models?.resolve !== "function") missing.push("ctx.models.resolve");
  if (typeof ctx.compact !== "function" || ctx.compact.length < 1) missing.push("ctx.compact(options)");
  return missing;
}

export type Unsubscribe = () => void;

/** `AgentMessage` (packages/ai/src/types.ts Message plus CustomAgentMessages); read defensively. */
export interface OmpMessage {
  role: string;
  [key: string]: unknown;
}

/** `Model` (packages/ai/src/types.ts): `api`/`identity` classify its service-tier family. */
export interface OmpModel {
  id: string;
  provider?: string;
  name?: string;
  api?: string;
  identity?: { class?: string };
}

/** `ExtensionModelQuery` (extensions/types.ts:408-426), `ctx.models`. */
export interface OmpModelQuery {
  /** Authenticated models available this session. */
  list(): readonly OmpModel[];
  /** `provider/id`, bare id or role alias → model; undefined when nothing matches. */
  resolve(spec: string): OmpModel | undefined;
}

export interface OmpSessionEvent {
  type: string;
  /** The message of `message_*` events; `notice` carries its text here. */
  message?: OmpMessage | string;
  [key: string]: unknown;
}

export interface OmpSessionManager {
  getSessionId(): string;
  getCwd(): string;
  getSessionName?(): string | undefined;
}

/** `PromptOptions.streamingBehavior` (agent-session-types.ts:360): how a prompt queues while a run streams. */
export type OmpStreamingBehavior = "steer" | "followUp";

/** The receipt callbacks of `CompactOptions` (extensions/types.ts:360-392); OMP calls one when the pass ends. */
export interface OmpCompactOptions {
  onComplete?(result: unknown): void;
  onError?(error: Error): void;
}

/** `ExtensionCommandContext` (extensions/types.ts:574-601); cancelled by hooks or a cwd change. */
export interface OmpCommandContext {
  newSession(): Promise<{ cancelled: boolean }>;
  switchSession(sessionPath: string): Promise<{ cancelled: boolean }>;
  /**
   * Interactive mode resolves even when the compaction failed or was cancelled (types.ts:600, command-controller.ts
   * executeCompaction); an options object carries no instructions.
   */
  compact?(instructionsOrOptions?: string | OmpCompactOptions): Promise<void>;
  models?: OmpModelQuery;
}

/** `ExtensionRunner` (extensions/runner.ts:1379): a fresh command context per call. */
export interface OmpExtensionRunner {
  createCommandContext(): OmpCommandContext;
}

/** `AgentSession` (packages/coding-agent/src/session/agent-session.ts). */
export interface OmpAgentSession {
  readonly sessionManager: OmpSessionManager;
  readonly messages: readonly OmpMessage[];
  readonly state?: { streamMessage?: OmpMessage | null };
  readonly isStreaming: boolean;
  /** True from a run's start to its close, including while it is paused on background work. */
  readonly isRunActive?: boolean;
  readonly isDisposed?: boolean;
  readonly sessionName?: string;
  readonly model?: OmpModel;
  /** JSONL backing the current logical session; undefined for `--no-session`. */
  readonly sessionFile?: string;
  readonly isSessionTransitioning?: boolean;
  readonly extensionRunner?: OmpExtensionRunner;
  /** In-memory agent controls; do not use AgentSession's persisted settings setters. */
  readonly agent?: {
    setFollowUpMode?(mode: "all" | "one-at-a-time"): void;
    getFollowUpMode?(): "all" | "one-at-a-time";
    peekSteeringQueue?(): readonly OmpMessage[];
    peekFollowUpQueue?(): readonly OmpMessage[];
    replaceQueue?(kind: "steering" | "followUp", messages: OmpMessage[]): void;
  };
  subscribe(listener: (event: OmpSessionEvent) => void): Unsubscribe;
  /**
   * `running` when a run opens and `idle` when it closes: by ending, or by `/clear` or `/new` abandoning it, which
   * send no `agent_end`. One run stays open across pauses, retries and continuations.
   */
  subscribeRunState?(listener: (state: "running" | "idle") => void): Unsubscribe;
  /** Resolves `true` once forwarded to the agent (run finished, or queued while streaming), `false` if handled locally. */
  prompt(text: string, options?: { streamingBehavior?: OmpStreamingBehavior; expandPromptTemplates?: boolean }): Promise<boolean>;
  abort(): Promise<void>;
  /** User-visible queue chips (agent-session.ts:8354): live + pending steers, then follow-ups. */
  getQueuedMessages?(): { steering: readonly string[]; followUp: readonly string[] };
  /** Resolves once every active session/transcript transition (new/switch/branch, incl. rollback) settled. */
  waitForSessionTransition?(): Promise<void>;
  /** Effective thinking level (the resolved one while `auto` is on); `inherit`/undefined when not set. */
  readonly thinkingLevel?: string;
  /** The selector the user configured: `auto` when auto mode is active (agent-session.ts:5737). */
  configuredThinkingLevel?(): string | undefined;
  /** Provider-context usage (session-stats.ts:320); `percent` can exceed 100 on overflow. */
  getContextUsage?(): OmpContextUsage | undefined;
  /** `/session` statistics (agent-session-types.ts:472): only the fields read here. */
  getSessionStats?(): { cost?: number };
  /** Efforts the active model supports (agent-session.ts:9429); `off` is always accepted besides these. */
  getAvailableThinkingLevels?(): readonly string[];
  /** File-based slash commands, expanded by `prompt` (agent-session.ts:6549, 6877). */
  readonly slashCommands?: readonly { name: string; description?: string }[];
  /** MCP prompt commands (agent-session.ts:6560): the `prompt`-source commands that come from MCP. */
  readonly mcpPromptCommands?: readonly { command: { name: string } }[];
}

/** `ContextUsage` (wire/src/index.ts:211): nulls where OMP cannot tell. */
export interface OmpContextUsage {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
}

export type OmpAgentKind = "main" | "sub" | "advisor";
export type OmpAgentStatus = "running" | "idle" | "parked" | "aborted";

/** `AgentRef` (packages/coding-agent/src/registry/agent-registry.ts). */
export interface OmpAgentRef {
  id: string;
  displayName?: string;
  kind: OmpAgentKind | string;
  parentId?: string;
  status: OmpAgentStatus | string;
  session: OmpAgentSession | null;
  /** Short description of what the agent is doing, set by whoever spawned it (the agent hub's fallback task line). */
  activity?: string;
  /** Persisted identity/telemetry (`AgentHistorySummary`): only the fields read here. */
  history?: { agent?: string; resolvedModel?: string };
}

export interface OmpAgentRegistry {
  get(id: string): OmpAgentRef | undefined;
  list(): OmpAgentRef[];
  onChange(listener: (event: { type: string; ref: OmpAgentRef }) => void): Unsubscribe;
}

/** `ExtensionContext` (types.ts:436-520): only the fields read here. */
export interface OmpExtensionContext {
  hasUI: boolean;
  cwd?: string;
  sessionManager: unknown;
  agent: { kind: string; id: string; name?: string };
  ui?: {
    setStatus?(key: string, text: string | undefined): void;
  };
}

export interface OmpPiNamespace {
  AgentRegistry?: { global?(): OmpAgentRegistry };
  VERSION?: string;
  logger?: { warn?(message: string, meta?: unknown): void; error?(message: string, meta?: unknown): void };
}

export interface ToolApprovalRequestedEvent {
  type: "tool_approval_requested";
  sessionId?: string;
  toolCallId: string;
  toolName: string;
  reason?: string;
  approvalMode?: string;
}

export interface ToolApprovalResolvedEvent {
  type: "tool_approval_resolved";
  toolCallId: string;
  approved?: boolean;
}

/** OMP passes `(event, ctx)` and awaits the returned promise; handlers narrow `event` themselves. */
export type OmpHandler = (event: unknown, ctx: OmpExtensionContext) => unknown;

/** `EventBus` (utils/event-bus.ts): the session's shared bus, also carrying `task:subagent:*` frames. */
export interface OmpEventBus {
  on(channel: string, handler: (data: unknown) => void): Unsubscribe;
}

/** `SlashCommandInfo` (extensibility/slash-commands.ts:15): `source` is `extension` | `prompt` | `skill`. */
export interface OmpSlashCommandInfo {
  name: string;
  description?: string;
  source: string;
}

/** `ServiceTierFamily` (packages/ai/src/types.ts:145). */
export type OmpServiceTierFamily = "openai" | "anthropic" | "google";

/**
 * `ExtensionAPI` (types.ts:1277+). The session-scoped methods throw until OMP's runtime is initialized
 * (loader.ts:129-171), so callers guard them.
 */
export interface OmpExtensionApi {
  pi: OmpPiNamespace;
  on(event: string, handler: OmpHandler): void;
  events?: OmpEventBus;
  /** The `ask` override's definition is owned by ask-tool.ts. */
  registerTool?(tool: unknown): void;
  /** Non-builtin slash commands: extension, prompt (custom + MCP) and skill commands (get-commands-handler.ts:31). */
  getCommands?(): readonly OmpSlashCommandInfo[];
  setSessionName?(name: string): Promise<void>;
  /** OMP clamps the level to the model (model-controls.ts:508). */
  setThinkingLevel?(level: string): void;
  /** Throws `TypeError` for a tier the family does not accept (loader.ts:347-351). */
  setServiceTier?(family: OmpServiceTierFamily, tier: string | undefined): void;
  /** Resolves `false` when no API key is available for the model (types.ts:1536). */
  setModel?(model: OmpModel): Promise<boolean>;
}
