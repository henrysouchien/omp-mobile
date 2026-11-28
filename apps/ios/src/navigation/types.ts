import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import type { OmpSubagentTranscriptRoot, OmpSubagentTranscriptTarget } from "@omp-mobile/contracts";

export type RootStackParamList = {
  Pairing: undefined;
  Home: undefined;
  Settings: undefined;
  Usage: undefined;
  Conversation: { hostGeneration: string };
  /** Files changed in one turn (the feed's `changed-files` row for `turnId`), opened at `path`. */
  Diff: { hostGeneration: string; turnId: string; path?: string; target?: OmpSubagentTranscriptTarget };
  /**
   * One file on the Mac, read through the companion's `files.read`. `root` (the host's cwd at tap time, not its
   * generation, so the reader outlives the host) resolves a relative `path`; `~/…` and absolute paths stand alone.
   * Null only without a host summary (the reader then says the folder is unknown). `session` is the OMP session
   * file that `local://…` paths resolve against. `fallbackPath` is retried when `path` is not found: a bare relative
   * path inside a document tries the document's folder first, then `root`.
   */
  File: { root: string | null; path: string; line?: number; session?: string; fallbackPath?: string };
  Agents: { hostGeneration: string; root: OmpSubagentTranscriptRoot | null; agentPath?: string[] };
  SubagentConversation: { hostGeneration: string; target: OmpSubagentTranscriptTarget; label: string };
  Launch: undefined;
  SwitchSession: { hostGeneration: string; cwd: string };
  /** OMP's `/model` for one live host: its models (fetched when the sheet opens), searchable and grouped by provider. */
  ModelPicker: { hostGeneration: string };
  Terminal: { terminalId: string; name: string };
};

export type ScreenProps<Name extends keyof RootStackParamList> = NativeStackScreenProps<RootStackParamList, Name>;
