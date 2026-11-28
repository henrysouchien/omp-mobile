import { SessionListOrganization } from "@omp-mobile/client-core";

export interface PreferencesSnapshot {
  readonly readerWordWrap: boolean;
  readonly homeOrganization: SessionListOrganization;
  readonly hydrated: boolean;
}

interface PreferencesStorage {
  load(): Promise<string | null>;
  /** Replaces the file atomically; this store serializes every call. */
  save(json: string): Promise<void>;
  loadLegacyWordWrap(): Promise<string | null>;
  deleteLegacyWordWrap(): Promise<void>;
}

function isOrganization(value: unknown): value is SessionListOrganization {
  return value === SessionListOrganization.Attention || value === SessionListOrganization.Recent ||
    value === SessionListOrganization.Name || value === SessionListOrganization.Project;
}

/** One device-scoped owner: independent touched flags protect choices made during hydration. */
export function createPreferencesStore(storage: PreferencesStorage) {
  let snapshot: PreferencesSnapshot = {
    readerWordWrap: false,
    homeOrganization: SessionListOrganization.Attention,
    hydrated: false,
  };
  const listeners = new Set<() => void>();
  let readerTouched = false;
  let organizationTouched = false;
  let loading: Promise<void> | null = null;
  let writes: Promise<void> = Promise.resolve();
  let migrateLegacy = false;

  function update(next: PreferencesSnapshot): void {
    if (next.readerWordWrap === snapshot.readerWordWrap && next.homeOrganization === snapshot.homeOrganization &&
      next.hydrated === snapshot.hydrated) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function persist(): void {
    writes = writes.then(async () => {
      await load();
      // Read the whole current snapshot only after hydration, never a partial early-toggle value.
      await storage.save(JSON.stringify({
        readerWordWrap: snapshot.readerWordWrap,
        homeOrganization: snapshot.homeOrganization,
      }));
      if (migrateLegacy) {
        await storage.deleteLegacyWordWrap();
        migrateLegacy = false;
      }
    }).catch(() => undefined);
  }

  function load(): Promise<void> {
    loading ??= (async () => {
      let stored: Record<string, unknown> = {};
      try {
        const json = await storage.load();
        const parsed: unknown = json === null ? null : JSON.parse(json);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          stored = parsed as Record<string, unknown>;
        }
      } catch {
        // Missing/unreadable/corrupt preferences retain defaults and may still migrate the old key.
      }
      let readerWordWrap = typeof stored.readerWordWrap === "boolean" ? stored.readerWordWrap : undefined;
      if (readerWordWrap === undefined) {
        try {
          const legacy = await storage.loadLegacyWordWrap();
          if (legacy === "0" || legacy === "1") {
            readerWordWrap = legacy === "1";
            migrateLegacy = true;
          }
        } catch {
          // Keychain access failure must not prevent Home from becoming ready.
        }
      }
      update({
        readerWordWrap: readerTouched ? snapshot.readerWordWrap : (readerWordWrap ?? false),
        homeOrganization: organizationTouched ? snapshot.homeOrganization :
          (isOrganization(stored.homeOrganization) ? stored.homeOrganization : SessionListOrganization.Attention),
        hydrated: true,
      });
      if (migrateLegacy) persist();
    })();
    return loading;
  }

  function setReaderWordWrap(value: boolean): void {
    readerTouched = true;
    update({ ...snapshot, readerWordWrap: value });
    persist();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load,
    setReaderWordWrap,
    toggleReaderWordWrap: () => setReaderWordWrap(!snapshot.readerWordWrap),
    setHomeOrganization(value: SessionListOrganization): void {
      organizationTouched = true;
      update({ ...snapshot, homeOrganization: value });
      persist();
    },
    /** Waits for hydration and all currently queued persistence work. */
    async flush(): Promise<void> {
      await load();
      await writes;
    },
  };
}

const LEGACY_KEYCHAIN_KEY = "reader.wordWrap";

/** The only preferences.json writer. Native-only modules are unavailable in pure Bun store tests,
 * so platform adapters load them on use rather than making the testable store depend on Expo's runtime. */
export const preferences = createPreferencesStore({
  async load() {
    const { File, Paths } = await import("expo-file-system");
    const file = new File(Paths.document, "preferences.json");
    return file.exists ? await file.text() : null;
  },
  async save(json) {
    const { File, Paths } = await import("expo-file-system");
    const file = new File(Paths.document, "preferences.json");
    // moveSync repoints a File instance: every queued write requires a fresh temp File.
    const temp = new File(Paths.document, "preferences.json.tmp");
    temp.write(json);
    temp.moveSync(file, { overwrite: true });
  },
  async loadLegacyWordWrap() {
    const { secureStore } = await import("./secureStore");
    return secureStore.get(LEGACY_KEYCHAIN_KEY);
  },
  async deleteLegacyWordWrap() {
    const { secureStore } = await import("./secureStore");
    await secureStore.delete(LEGACY_KEYCHAIN_KEY);
  },
});

export const loadHomePreferences = preferences.load;
