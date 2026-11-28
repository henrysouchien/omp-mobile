import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { ClientError } from "@omp-mobile/client-core";
import type { SavedSessionSummary } from "@omp-mobile/contracts";
import { AppText, SessionRow, StatusPill, useTheme } from "@omp-mobile/native-ui";

import { useClient } from "../client/ClientProvider";
import { errorMessage, savedSessionMeta, savedSessionTitle, sessionRecapText } from "../client/presentation";

/**
 * Why the list is unavailable, in words the user can act on: the companion only lists folders configured as
 * projects (`forbidden`), anything else is a load failure with its reason.
 */
function savedSessionsError(cause: unknown, cwd: string): string {
  if (cause instanceof ClientError && cause.code === "forbidden") {
    return `Saved sessions are listed only for project folders. On your Mac, run: omp-mobile-companion projects add ${cwd}`;
  }
  return `Couldn't load saved sessions. ${errorMessage(cause)}`;
}

export type SavedSessionsState = {
  readonly sessions: readonly SavedSessionSummary[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly reload: () => void;
};

/** Saved OMP sessions of one project folder (newest first, as the companion sorts them). */
export function useSavedSessions(cwd: string | null): SavedSessionsState {
  const client = useClient();
  const [sessions, setSessions] = useState<readonly SavedSessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!cwd) {
      setSessions([]);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    client.listSavedSessions(cwd).then(
      (list) => {
        if (!active) return;
        setSessions(list);
        setLoading(false);
      },
      (cause: unknown) => {
        if (!active) return;
        setSessions([]);
        setError(savedSessionsError(cause, cwd));
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [client, cwd, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { sessions, loading, error, reload };
}

/**
 * Saved session rows. A `live` session already runs in an OMP host (including the one being viewed), so
 * its row is disabled: opening it twice would fork the JSONL.
 */
export function SavedSessionRows({
  state,
  onPick,
  emptyText,
}: {
  readonly state: SavedSessionsState;
  readonly onPick: (session: SavedSessionSummary) => void;
  readonly emptyText: string;
}) {
  const theme = useTheme();
  const now = Date.now();
  const note = { paddingHorizontal: theme.space[5], paddingVertical: theme.space[2] };

  if (state.loading && state.sessions.length === 0) {
    return (
      <View style={[styles.loading, { padding: theme.space[5] }]}>
        <ActivityIndicator color={theme.colors.iconMuted} />
      </View>
    );
  }
  if (state.error) {
    return (
      <AppText variant="footnote" tone="secondary" style={note} selectable>
        {state.error}
      </AppText>
    );
  }
  if (state.sessions.length === 0) {
    return (
      <AppText variant="footnote" tone="muted" style={note}>
        {emptyText}
      </AppText>
    );
  }
  return (
    <View>
      {state.sessions.map((session, index) => {
        const title = savedSessionTitle(session);
        const meta = savedSessionMeta(session, now);
        const summary = sessionRecapText(session.latestRecap);
        return (
          <SessionRow
            key={session.sessionFile}
            title={title}
            summary={summary}
            meta={meta}
            divider={index < state.sessions.length - 1}
            trailing={session.live ? <StatusPill label="Live" tone="success" size="compact" /> : null}
            onPress={session.live ? undefined : () => onPick(session)}
            style={session.live ? styles.disabled : undefined}
            accessibilityLabel={`${title}${summary ? `, Last recap: ${summary}` : ""}, ${meta}${session.live ? ", already open in OMP" : ""}`}
          />
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  loading: { alignItems: "center" },
  disabled: { opacity: 0.5 },
});
