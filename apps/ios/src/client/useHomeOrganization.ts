import { useEffect, useSyncExternalStore } from "react";

import type { SessionListOrganization } from "@omp-mobile/client-core";

import { preferences } from "./preferences";

/** Home waits for hydrated before committing its first visible order. */
export function useHomeOrganization(): {
  organization: SessionListOrganization;
  setOrganization: (organization: SessionListOrganization) => void;
  hydrated: boolean;
} {
  useEffect(() => { void preferences.load(); }, []);
  const current = useSyncExternalStore(preferences.subscribe, preferences.getSnapshot);
  return {
    organization: current.homeOrganization,
    setOrganization: preferences.setHomeOrganization,
    hydrated: current.hydrated,
  };
}
