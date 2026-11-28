import { subagentTranscriptKey, type ClientState } from "@omp-mobile/client-core";
import type { OmpSubagentTranscriptTarget } from "@omp-mobile/contracts";
import type { RootStackParamList } from "./types";

/** A child subject never falls back to the main transcript, even before its first snapshot. */
export function conversationSubject(
  state: Pick<ClientState, "observations" | "subagentObservations">,
  hostGeneration: string,
  target?: OmpSubagentTranscriptTarget,
) {
  return target ? state.subagentObservations[subagentTranscriptKey(target)]?.snapshot : state.observations[hostGeneration];
}

export function subagentFileParams(target: OmpSubagentTranscriptTarget, sessionFile: string | null, path: string, line?: number): RootStackParamList["File"] {
  return { root: target.root.cwd, session: sessionFile ?? undefined, path, line };
}

export function subagentDiffParams(hostGeneration: string, target: OmpSubagentTranscriptTarget, turnId: string, path?: string): RootStackParamList["Diff"] {
  return { hostGeneration, target, turnId, path };
}
