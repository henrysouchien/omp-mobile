import { useCallback, useEffect, useState } from "react";
import type { OmpAgentSnapshot, OmpSubagentTranscriptDescriptor, OmpSubagentTranscriptRoot } from "@omp-mobile/contracts";
import { useClient } from "./ClientProvider";
import { errorMessage, subagentDirectoryRosterKey, subagentTranscriptAccess } from "./presentation";
import { useClientState } from "./useClientState";

/** Metadata only: transcript contents have a separate mount-lifetime observation. */
export function useSubagentDirectory(root: OmpSubagentTranscriptRoot | null, agents: readonly OmpAgentSnapshot[]) {
  const client = useClient();
  const connection = useClientState((state) => state.connection);
  const { supported } = subagentTranscriptAccess(connection);
  const key = JSON.stringify(root);
  const rosterKey = subagentDirectoryRosterKey(agents);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string; transcripts: OmpSubagentTranscriptDescriptor[]; loading: boolean; error: string | null;
  }>({ key, transcripts: [], loading: false, error: null });
  const refresh = useCallback(() => setAttempt((value) => value + 1), []);
  useEffect(() => {
    if (!root || !supported) {
      setState({ key, transcripts: [], loading: false, error: null });
      return;
    }
    let active = true;
    setState((previous) => ({ key, transcripts: previous.key === key ? previous.transcripts : [], loading: true, error: null }));
    void client.subagentTranscripts.list(root).then(
      (response) => { if (active) setState({ key, transcripts: response.transcripts, loading: false, error: null }); },
      (cause: unknown) => { if (active) setState((previous) => ({ ...previous, loading: false, error: errorMessage(cause) })); },
    );
    return () => { active = false; };
  }, [client, key, rosterKey, connection, supported, attempt]);
  return {
    transcripts: supported && state.key === key ? state.transcripts : [],
    loading: supported && root !== null && (state.key !== key || state.loading),
    error: !supported ? null : root === null ? "This session has no saved root file yet." : state.key === key ? state.error : null,
    refresh,
  };
}
