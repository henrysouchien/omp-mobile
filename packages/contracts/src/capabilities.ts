import { z } from "zod";
import { HostGeneration, IpcProtocolVersion, ManifestSchemaVersion, ProductId, rejectDuplicateKeys } from "./identity";

/** unsupported ≠ unverified: an unverified capability is disabled with a reason, not claimed. */
export const Support = z.enum(["supported", "unsupported", "unverified"]);
export type Support = z.infer<typeof Support>;

/** Namespaced capability id: `<product-or-feature>.<segment>[.<segment>…]`; later segments may be camelCase (`omp.prompt.followUp`). */
export const CapabilityId = z.string().regex(/^[a-z][a-z0-9-]*(\.[a-zA-Z0-9-]+)+$/, "capability id must be namespaced");
export type CapabilityId = z.infer<typeof CapabilityId>;

/**
 * Well-known operation ids. Host-side (published by the extension in `OmpHostSummary.capabilities`):
 * - `omp.prompt`: `omp.prompt` with `mode: auto` (idle → plain prompt, running → steer).
 * - `omp.prompt.steer` / `omp.prompt.followUp`: explicit `mode: steer` / `mode: followUp`.
 * - `omp.abort`: stop the current run.
 * - `omp.session.new` / `omp.session.switch`: start a fresh session / resume a saved session file in the host.
 * - `omp.answer-ui`: answer a pending `ask` (select questions, incl. free text, or cancel) with `omp.answer`. Tool
 *   approvals and other prompts stay terminal-only.
 * - `omp.command`: typed session commands via `omp.command` (rename, thinking, serviceTier, compact, model).
 * Companion-side (published in the companion's manifest, `hostGeneration: null` when no host):
 * - `omp.launch`: `POST /v1/hosts/launch` can start OMP in a companion-owned tmux session.
 * - `files.read`: `GET /v1/files` returns a workspace file's text (paired device only; no extra grant).
 * - `files.list`: `GET /v1/files/list` fuzzy-lists a workspace root's files and directories (paired device only).
 * - `usage.read`: `GET /v1/usage` reads global configured-profile provider capacity (paired device only).
 * - `omp.observe.subagent-transcript`: read-only child journals, updated after persisted messages (not token streaming).
 */
export const KnownCapabilityIds = {
  ompObserveConversation: "omp.observe.conversation",
  ompObserveAgents: "omp.observe.agents",
  ompObserveSubagentTranscript: "omp.observe.subagent-transcript",
  ompPrompt: "omp.prompt",
  ompPromptSteer: "omp.prompt.steer",
  ompPromptFollowUp: "omp.prompt.followUp",
  ompAbort: "omp.abort",
  ompSessionNew: "omp.session.new",
  ompSessionSwitch: "omp.session.switch",
  ompAnswerUi: "omp.answer-ui",
  ompCommand: "omp.command",
  ompLaunch: "omp.launch",
  terminalList: "terminal.list",
  terminalCreate: "terminal.create",
  terminalAttach: "terminal.attach",
  terminalInput: "terminal.input",
  terminalTerminate: "terminal.terminate",
  filesRead: "files.read",
  filesList: "files.list",
  usageRead: "usage.read",
} as const satisfies Record<string, CapabilityId>;

export const OMP_SUBAGENT_TRANSCRIPT_CAPABILITY = KnownCapabilityIds.ompObserveSubagentTranscript;

export const CapabilityOperation = z.strictObject({
  id: CapabilityId,
  support: Support,
  reason: z.string().min(1).optional(),
});
export type CapabilityOperation = z.infer<typeof CapabilityOperation>;

/**
 * What this host/companion pair can actually do. Backend support, user authorization (grants) and
 * renderer availability stay separate fields; none of them implies the others.
 */
export const CapabilitiesManifest = z
  .strictObject({
    schema: z.literal("omp-mobile.capabilities"),
    schemaVersion: z.literal(ManifestSchemaVersion),
    product: ProductId,
    /** null when no live host is registered. */
    hostGeneration: HostGeneration.nullable(),
    protocol: z.strictObject({
      ompCollab: z.literal(3).optional(),
      companion: z.literal(IpcProtocolVersion),
    }),
    operations: z.array(CapabilityOperation),
    authRequirements: z.array(z.enum(["paired-device", "terminal-permission"])),
    historyScope: z.enum(["live-host-session", "none", "unverified"]),
    replay: z.strictObject({
      scope: z.enum(["join-snapshot", "none", "unverified"]),
      retention: z.enum(["in-memory-host", "none", "unverified"]),
    }),
    disconnect: z.enum(["host-continues", "unverified"]),
    concurrentClients: z.enum(["unverified"]),
    interactionRecovery: z.enum(["unverified", "none"]),
    /** Neither exactly-once delivery nor durable submission is guaranteed. */
    submissionGuarantees: z.enum(["none"]),
    rendererAvailable: z.boolean(),
  })
  .superRefine((manifest, ctx) => {
    rejectDuplicateKeys(manifest.operations, (op) => op.id, ctx, ["operations"], "capability id");
  });
export type CapabilitiesManifest = z.infer<typeof CapabilitiesManifest>;
