import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Linking } from "react-native";

/** `ompmobile://pair?baseUrl=<urlencoded>&code=<code>`, printed by `omp-mobile-companion pair`. */
export type PairLink = { readonly baseUrl: string; readonly code: string };

type PendingPairLink = { readonly id: number; readonly link: PairLink };

type PairLinkContextValue = {
  readonly pending: PendingPairLink | null;
  /** Drops `pending` if it is still the given request (a newer link keeps waiting). */
  readonly consume: (id: number) => void;
};

const PairLinkContext = createContext<PairLinkContextValue | null>(null);

function decodeComponent(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/** Hand-rolled: React Native's URL polyfill does not implement `searchParams`. */
export function parsePairLink(url: string): PairLink | null {
  const match = /^ompmobile:\/\/pair\/?\?([^#]*)/i.exec(url.trim());
  if (!match) return null;
  const params = new Map<string, string>();
  for (const part of match[1]!.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = decodeComponent(part.slice(0, eq));
    const value = decodeComponent(part.slice(eq + 1));
    if (key !== null && value !== null) params.set(key, value);
  }
  const baseUrl = params.get("baseUrl")?.trim();
  const code = params.get("code")?.trim();
  if (!baseUrl || !code || !/^https?:\/\/[^\s/]+/.test(baseUrl)) return null;
  return { baseUrl, code };
}

/** Collects pair links from cold start (`getInitialURL`) and while running (`url` events). */
export function PairLinkProvider({ children }: { readonly children: ReactNode }) {
  const [pending, setPending] = useState<PendingPairLink | null>(null);

  useEffect(() => {
    let active = true;
    let nextId = 1;
    const receive = (url: string | null) => {
      const link = url ? parsePairLink(url) : null;
      if (active && link) setPending({ id: nextId++, link });
    };
    Linking.getInitialURL()
      .then(receive)
      .catch(() => undefined);
    const subscription = Linking.addEventListener("url", ({ url }) => receive(url));
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  const consume = useCallback((id: number) => {
    setPending((current) => (current?.id === id ? null : current));
  }, []);

  const value = useMemo(() => ({ pending, consume }), [pending, consume]);
  return <PairLinkContext.Provider value={value}>{children}</PairLinkContext.Provider>;
}

export function usePairLink(): PairLinkContextValue {
  const value = useContext(PairLinkContext);
  if (!value) throw new Error("usePairLink must be used inside <PairLinkProvider>");
  return value;
}
