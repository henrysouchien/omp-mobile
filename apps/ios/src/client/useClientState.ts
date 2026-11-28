import { useCallback, useRef, useSyncExternalStore } from "react";

import type { ClientState } from "@omp-mobile/client-core";

import { useClient } from "./ClientProvider";

/**
 * Subscribes to one slice of client-core state. The selector result is compared with `Object.is`, so
 * select stable references (store slices) or primitives; derive objects with `useMemo` in the caller.
 */
export function useClientState<T>(selector: (state: ClientState) => T): T {
  const client = useClient();
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const subscribe = useCallback(
    (onChange: () => void) => client.store.subscribe(() => onChange()),
    [client],
  );
  const getSnapshot = useCallback(() => selectorRef.current(client.store.getState()), [client]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
