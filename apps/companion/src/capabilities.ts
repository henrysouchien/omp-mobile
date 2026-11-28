import {
  KnownCapabilityIds,
  type CapabilitiesManifest,
  type CapabilityOperation,
  type OmpHostSummary,
  type Support,
} from "@omp-mobile/contracts";

const OMP_OPERATIONS = [
  KnownCapabilityIds.ompObserveConversation,
  KnownCapabilityIds.ompObserveAgents,
  KnownCapabilityIds.ompPrompt,
  KnownCapabilityIds.ompPromptSteer,
  KnownCapabilityIds.ompPromptFollowUp,
  KnownCapabilityIds.ompAbort,
  KnownCapabilityIds.ompSessionNew,
  KnownCapabilityIds.ompSessionSwitch,
  KnownCapabilityIds.ompAnswerUi,
  KnownCapabilityIds.ompCommand,
];

const TERMINAL_OPERATIONS = [
  KnownCapabilityIds.terminalList,
  KnownCapabilityIds.terminalCreate,
  KnownCapabilityIds.terminalAttach,
  KnownCapabilityIds.terminalInput,
  KnownCapabilityIds.terminalTerminate,
];

/** The host's own support for operation `id`; `unsupported` when its manifest does not list it. */
export function hostSupport(host: OmpHostSummary, id: string): Support {
  return host.capabilities.operations.find((op) => op.id === id)?.support ?? "unsupported";
}

/**
 * What this companion + the selected host can do. OMP operations come from the host's own manifest (unsupported
 * with a reason when no host is live or the extension does not advertise them); terminal operations, `omp.launch`,
 * `files.read`, `files.list` and `usage.read` are backed by the companion itself. Authorization is reported separately as grants.
 */
export function companionCapabilities(host: OmpHostSummary | null): CapabilitiesManifest {
  const hostManifest = host?.capabilities ?? null;
  const hostOps = hostManifest?.operations ?? [];
  const operations: CapabilityOperation[] = OMP_OPERATIONS.map(
    (id) =>
      hostOps.find((op) => op.id === id) ?? {
        id,
        support: "unsupported",
        reason: host ? "not advertised by the OMP extension" : "no live OMP host is registered",
      },
  );
  for (const op of hostOps) {
    const companionOwned = op.id.startsWith("terminal.") || op.id === KnownCapabilityIds.ompLaunch || op.id === KnownCapabilityIds.ompObserveSubagentTranscript || op.id.startsWith("files.") || op.id === KnownCapabilityIds.usageRead;
    if (!operations.some((known) => known.id === op.id) && !companionOwned) operations.push(op);
  }
  for (const id of TERMINAL_OPERATIONS) operations.push({ id, support: "supported" });
  operations.push({ id: KnownCapabilityIds.ompLaunch, support: "supported" });
  operations.push({ id: KnownCapabilityIds.filesRead, support: "supported" });
  operations.push({ id: KnownCapabilityIds.filesList, support: "supported" });
  operations.push({ id: KnownCapabilityIds.usageRead, support: "supported" });
  operations.push({ id: KnownCapabilityIds.ompObserveSubagentTranscript, support: "supported", reason: "Read-only saved child transcripts; updates after persisted messages, not token streaming." });
  return {
    schema: "omp-mobile.capabilities",
    schemaVersion: 1,
    product: "omp",
    hostGeneration: host?.hostGeneration ?? null,
    protocol: hostManifest?.protocol.ompCollab ? { ompCollab: hostManifest.protocol.ompCollab, companion: 1 } : { companion: 1 },
    operations,
    authRequirements: ["paired-device", "terminal-permission"],
    historyScope: hostManifest?.historyScope ?? "none",
    replay: hostManifest?.replay ?? { scope: "none", retention: "none" },
    disconnect: hostManifest?.disconnect ?? "unverified",
    concurrentClients: "unverified",
    interactionRecovery: hostManifest?.interactionRecovery ?? "none",
    submissionGuarantees: "none",
    rendererAvailable: hostManifest?.rendererAvailable ?? false,
  };
}
