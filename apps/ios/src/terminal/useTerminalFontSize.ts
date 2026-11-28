import { useCallback, useEffect, useState } from "react";

import { secureStore } from "../client/secureStore";

const KEY = "terminal.fontSize";
export const TERMINAL_FONT_DEFAULT = 13;
export const TERMINAL_FONT_MIN = 9;
export const TERMINAL_FONT_MAX = 20;

function clamp(size: number): number {
  return Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, Math.round(size)));
}

/** Terminal font size in points, persisted in the keychain; `null` until the stored value is read. */
export function useTerminalFontSize(): { fontSize: number | null; setFontSize: (size: number) => void } {
  const [fontSize, setState] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    secureStore.get(KEY).then(
      (stored) => {
        const parsed = stored === null ? NaN : Number(stored);
        if (active) setState((current) => current ?? (Number.isFinite(parsed) ? clamp(parsed) : TERMINAL_FONT_DEFAULT));
      },
      () => {
        if (active) setState((current) => current ?? TERMINAL_FONT_DEFAULT);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const setFontSize = useCallback((size: number) => {
    const next = clamp(size);
    setState(next);
    secureStore.set(KEY, String(next)).catch(() => undefined);
  }, []);

  return { fontSize, setFontSize };
}
