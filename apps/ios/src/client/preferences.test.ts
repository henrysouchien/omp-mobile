import { describe, expect, test } from "bun:test";

import { SessionListOrganization } from "@omp-mobile/client-core";

import { createPreferencesStore } from "./preferences";

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function fixture(json: string | null = null, legacy: string | null = null) {
  let file = json;
  const saved: string[] = [];
  let legacyDeletes = 0;
  const store = createPreferencesStore({
    load: async () => file,
    save: async (value) => { saved.push(value); file = value; },
    loadLegacyWordWrap: async () => legacy,
    deleteLegacyWordWrap: async () => { legacyDeletes += 1; },
  });
  return { store, saved, get file() { return file; }, get legacyDeletes() { return legacyDeletes; } };
}

describe("shared device preferences", () => {
  test("hydrates both preferences once before reporting readiness", async () => {
    const value = fixture(JSON.stringify({ readerWordWrap: true, homeOrganization: "project" }));
    expect(value.store.getSnapshot().hydrated).toBe(false);
    expect(value.store.load()).toBe(value.store.load());
    await value.store.load();
    expect(value.store.getSnapshot()).toEqual({
      readerWordWrap: true, homeOrganization: SessionListOrganization.Project, hydrated: true,
    });
    expect(value.saved).toHaveLength(0);
  });

  test("concurrent reader and Home changes persist together", async () => {
    const value = fixture(JSON.stringify({ readerWordWrap: false, homeOrganization: "attention" }));
    await value.store.load();
    value.store.toggleReaderWordWrap();
    value.store.setHomeOrganization(SessionListOrganization.Name);
    value.store.toggleReaderWordWrap();
    value.store.setHomeOrganization(SessionListOrganization.Recent);
    await value.store.flush();
    expect(JSON.parse(value.file!)).toEqual({ readerWordWrap: false, homeOrganization: "recent" });
    expect(value.saved.every((json) => {
      const record = JSON.parse(json);
      return typeof record.readerWordWrap === "boolean" && typeof record.homeOrganization === "string";
    })).toBe(true);
  });

  test("early reader toggle wins without overwriting stored Home organization", async () => {
    const read = deferred<string | null>();
    const saved: string[] = [];
    const store = createPreferencesStore({
      load: () => read.promise,
      save: async (json) => { saved.push(json); },
      loadLegacyWordWrap: async () => null,
      deleteLegacyWordWrap: async () => undefined,
    });
    const loading = store.load();
    store.setReaderWordWrap(true);
    expect(store.getSnapshot().hydrated).toBe(false);
    expect(saved).toHaveLength(0);
    read.resolve(JSON.stringify({ readerWordWrap: false, homeOrganization: "project" }));
    await loading;
    await store.flush();
    expect(store.getSnapshot()).toEqual({
      readerWordWrap: true, homeOrganization: SessionListOrganization.Project, hydrated: true,
    });
    expect(JSON.parse(saved.at(-1)!)).toEqual({ readerWordWrap: true, homeOrganization: "project" });
  });

  test("early organization change preserves reader choice loaded later", async () => {
    const read = deferred<string | null>();
    const saved: string[] = [];
    const store = createPreferencesStore({
      load: () => read.promise,
      save: async (json) => { saved.push(json); },
      loadLegacyWordWrap: async () => null,
      deleteLegacyWordWrap: async () => undefined,
    });
    store.setHomeOrganization(SessionListOrganization.Name);
    read.resolve(JSON.stringify({ readerWordWrap: true, homeOrganization: "recent" }));
    await store.flush();
    expect(JSON.parse(saved.at(-1)!)).toEqual({ readerWordWrap: true, homeOrganization: "name" });
  });

  test("validates each stored key independently and recovers corrupt files", async () => {
    for (const json of [null, "{broken", "[]", "null", JSON.stringify({ readerWordWrap: "true", homeOrganization: "unknown" })]) {
      const value = fixture(json);
      await value.store.load();
      expect(value.store.getSnapshot()).toEqual({
        readerWordWrap: false, homeOrganization: SessionListOrganization.Attention, hydrated: true,
      });
    }
    const value = fixture(JSON.stringify({ readerWordWrap: true, homeOrganization: "unknown" }));
    await value.store.load();
    expect(value.store.getSnapshot().readerWordWrap).toBe(true);
    expect(value.store.getSnapshot().homeOrganization).toBe(SessionListOrganization.Attention);
  });

  test("legacy Word Wrap migrates to the shared file and deletes key only after save", async () => {
    const value = fixture(JSON.stringify({ homeOrganization: "name" }), "1");
    await value.store.flush();
    expect(JSON.parse(value.file!)).toEqual({ readerWordWrap: true, homeOrganization: "name" });
    expect(value.legacyDeletes).toBe(1);
    const existing = fixture(JSON.stringify({ readerWordWrap: false, homeOrganization: "project" }), "1");
    await existing.store.flush();
    expect(existing.store.getSnapshot().readerWordWrap).toBe(false);
    expect(existing.saved).toHaveLength(0);
  });

  test("a toggle during legacy lookup wins and migration keeps the Home preference", async () => {
    const legacy = deferred<string | null>();
    const saved: string[] = [];
    const store = createPreferencesStore({
      load: async () => JSON.stringify({ homeOrganization: "project" }),
      save: async (json) => { saved.push(json); },
      loadLegacyWordWrap: () => legacy.promise,
      deleteLegacyWordWrap: async () => undefined,
    });
    const loading = store.load();
    store.setReaderWordWrap(false);
    legacy.resolve("1");
    await loading;
    await store.flush();
    expect(JSON.parse(saved.at(-1)!)).toEqual({ readerWordWrap: false, homeOrganization: "project" });
  });

  test("serialized writes cannot finish in reverse order", async () => {
    const first = deferred<void>();
    const started = deferred<void>();
    let active = 0;
    let maxActive = 0;
    const saved: string[] = [];
    const store = createPreferencesStore({
      load: async () => null,
      save: async (json) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (saved.length === 0) {
          saved.push(json);
          started.resolve();
          await first.promise;
        } else saved.push(json);
        active -= 1;
      },
      loadLegacyWordWrap: async () => null,
      deleteLegacyWordWrap: async () => undefined,
    });
    await store.load();
    store.setReaderWordWrap(true);
    await started.promise;
    store.setHomeOrganization(SessionListOrganization.Project);
    expect(saved).toHaveLength(1);
    first.resolve();
    await store.flush();
    expect(maxActive).toBe(1);
    expect(JSON.parse(saved.at(-1)!)).toEqual({ readerWordWrap: true, homeOrganization: "project" });
  });

  test("a failed write does not strand later updates or discard migration", async () => {
    let attempts = 0;
    let deleted = false;
    let saved: string | null = null;
    const store = createPreferencesStore({
      load: async () => null,
      save: async (json) => {
        attempts += 1;
        if (attempts === 1) throw new Error("disk unavailable");
        saved = json;
      },
      loadLegacyWordWrap: async () => "1",
      deleteLegacyWordWrap: async () => { deleted = true; },
    });
    await store.flush();
    expect(deleted).toBe(false);
    store.setHomeOrganization(SessionListOrganization.Recent);
    await store.flush();
    expect(deleted).toBe(true);
    expect(JSON.parse(saved!)).toEqual({ readerWordWrap: true, homeOrganization: "recent" });
  });

  test("subscriptions see coherent snapshots and unsubscribe", async () => {
    const value = fixture();
    let notifications = 0;
    const unsubscribe = value.store.subscribe(() => { notifications += 1; });
    await value.store.load();
    expect(notifications).toBe(1);
    const snapshot = value.store.getSnapshot();
    expect(value.store.getSnapshot()).toBe(snapshot);
    unsubscribe();
    value.store.setHomeOrganization(SessionListOrganization.Name);
    await value.store.flush();
    expect(notifications).toBe(1);
  });
});
