import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { AppState } from "react-native";

import { createClient, isForegroundAppState, type Client } from "@omp-mobile/client-core";

import { secureStore } from "./secureStore";
import { viewCache } from "./viewCache";

const ClientContext = createContext<Client | null>(null);

/** Starts a connection when credentials exist; failures stay visible through `connection` state. */
function connectIfPaired(client: Client): void {
  const { connection } = client.store.getState();
  if (connection.kind === "disconnected") {
    client.connect().catch(() => undefined);
  }
}

/** Owns the one client-core instance for this app process. */
export function ClientProvider({ children }: { readonly children: ReactNode }) {
  const [client] = useState(() =>
    createClient({
      fetch: globalThis.fetch.bind(globalThis),
      WebSocket: globalThis.WebSocket,
      secureStore,
      now: () => Date.now(),
      viewCache,
    }),
  );

  useEffect(() => {
    let active = true;
    void client.ready.then(() => {
      if (active) connectIfPaired(client);
    });
    client.setForeground(isForegroundAppState(AppState.currentState));
    const subscription = AppState.addEventListener("change", (next) => {
      // Only `background` is away: `inactive` keeps deltas live. The core owns recovery:
      // returning from suspension replaces an unverified socket; pending retries run now, with a
      // 5 s foreground cap (30 s in the background). No screen owns another connection.
      client.setForeground(isForegroundAppState(next));
      if (next === "active") connectIfPaired(client);
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [client]);

  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>;
}

export function useClient(): Client {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient must be used inside <ClientProvider>");
  return client;
}
