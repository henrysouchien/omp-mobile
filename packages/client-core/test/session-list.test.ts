import { describe, expect, test } from "bun:test";
import {
  SessionListOrganization as Organization,
  commitSessionList,
  reconcileSessionList,
  type SessionListDescriptor,
  type SessionListSnapshot,
} from "../src";

const first = "2026-10-30T10:00:00.000Z";
const second = "2026-10-30T11:00:00.000Z";
const third = "2026-10-30T12:00:00.000Z";
const scope = { scopeKey: "environment:principal" };
const row = (id: string, extra: Partial<SessionListDescriptor> = {}): SessionListDescriptor => ({
  id,
  title: id,
  projectKey: "/work/product",
  projectLabel: "product",
  activity: "idle",
  openedAt: first,
  ...extra,
});
const ids = (snapshot: SessionListSnapshot) => snapshot.sections.flatMap((section) => section.ids);

// These are generic application jobs, not OMP hosts: core ordering knows no engine or transport.
const jobs: SessionListDescriptor[] = [
  row("idle", { activity: "idle", updatedAt: third }),
  row("offline", { activity: "offline" }),
  row("question", { activity: "needs-input", updatedAt: second }),
  row("working", { activity: "working" }),
  row("unknown", { activity: "unknown" }),
  row("suspended", { activity: "unresponsive", updatedAt: first }),
];

describe("session list commits", () => {
  test("defaults to nonempty Attention, Working and Other sections without inventing a failure lane", () => {
    const snapshot = commitSessionList(jobs, scope);
    expect(snapshot.organization).toBe(Organization.Attention);
    expect(snapshot.sections).toEqual([
      { id: "attention", label: "Needs attention", ids: ["question", "suspended"] },
      { id: "working", label: "Working", ids: ["working"] },
      { id: "other", label: "Other", ids: ["idle", "offline", "unknown"] },
    ]);
    expect(commitSessionList([row("only")], scope).sections.map((section) => section.id)).toEqual(["other"]);
    expect(commitSessionList([], scope).sections).toEqual([]);
  });

  test("Recent mixes genuine updates with opened fallback and uses opened/id deterministic ties", () => {
    const rows = [
      row("late-open", { openedAt: third }),
      row("updated", { updatedAt: third, openedAt: second }),
      row("invalid", { updatedAt: "not-a-time", openedAt: second }),
      row("b", { updatedAt: third }),
      row("a", { updatedAt: third }),
    ];
    const options = { ...scope, organization: Organization.Recent };
    expect(ids(commitSessionList(rows, options))).toEqual(["late-open", "updated", "a", "b", "invalid"]);
    expect(ids(commitSessionList([...rows].reverse(), options))).toEqual(["late-open", "updated", "a", "b", "invalid"]);
  });

  test("timestamps can move backward or into the future without clamping to arrival time", () => {
    const options = { ...scope, organization: Organization.Recent };
    const rows = [row("a", { updatedAt: "2099-01-01T00:00:00Z" }), row("b", { updatedAt: third })];
    expect(ids(commitSessionList(rows, options))).toEqual(["a", "b"]);
    expect(ids(commitSessionList([{ ...rows[0]!, updatedAt: "2000-01-01T00:00:00Z" }, rows[1]!], options)))
      .toEqual(["b", "a"]);
  });

  test("Name uses fixed English numeric-aware case-insensitive comparison, then opened time and exact identity", () => {
    const rows = [
      row("ten", { title: "app10" }),
      row("two-old", { title: "APP2", updatedAt: third }),
      row("a", { title: "app2", openedAt: second }),
      row("A", { title: "App2", openedAt: second }),
      row("one", { title: "app1" }),
    ];
    expect(ids(commitSessionList(rows, { ...scope, organization: Organization.Name })))
      .toEqual(["one", "A", "a", "two-old", "ten"]);
  });

  test("Project preserves exact keys and disambiguates equal basenames, including case-distinct paths", () => {
    const rows = [
      row("b", { projectKey: "/work/B/app", projectLabel: "app" }),
      row("a", { projectKey: "/work/A/app", projectLabel: "app" }),
      row("A", { projectKey: "/work/A/App", projectLabel: "App" }),
      row("a-new", { projectKey: "/work/A/app", projectLabel: "app", updatedAt: second }),
      row("other", { projectKey: "domain:other", projectLabel: "zebra" }),
    ];
    const options = { ...scope, organization: Organization.Project };
    const snapshot = commitSessionList(rows, options);
    expect(snapshot.sections).toEqual([
      { id: "project:/work/A/App", label: "App — /work/A/App", ids: ["A"] },
      { id: "project:/work/A/app", label: "app — /work/A/app", ids: ["a-new", "a"] },
      { id: "project:/work/B/app", label: "app — /work/B/app", ids: ["b"] },
      { id: "project:domain:other", label: "zebra", ids: ["other"] },
    ]);
    expect(commitSessionList([...rows].reverse(), options)).toEqual(snapshot);
  });

  test("commits and reconciles do not mutate frozen inputs or prior sections", () => {
    const rows = Object.freeze(jobs.map((value) => Object.freeze({ ...value })));
    const snapshot = commitSessionList(rows, scope);
    Object.freeze(snapshot.sections);
    for (const section of snapshot.sections) {
      Object.freeze(section.ids);
      Object.freeze(section);
    }
    Object.freeze(snapshot);
    const next = reconcileSessionList(snapshot, [...rows.slice(1), row("new")], scope);
    expect(ids(snapshot)).toEqual(["question", "suspended", "working", "idle", "offline", "unknown"]);
    expect(ids(next)).toEqual(["question", "suspended", "working", "offline", "unknown", "new"]);
    expect(rows[0]!.id).toBe("idle");
  });
});

describe("stable order epochs", () => {
  test("metadata, urgency, timestamps and incoming order do not move existing rows or sections", () => {
    const initial = [row("quiet"), row("busy", { activity: "working" }), row("ask", { activity: "needs-input" })];
    const snapshot = commitSessionList(initial, scope);
    const changed = [
      row("quiet", { activity: "needs-input", title: "A new title", projectKey: "new", updatedAt: third }),
      row("busy", { activity: "idle" }),
      row("ask", { activity: "offline" }),
    ];
    expect(reconcileSessionList(snapshot, changed, scope)).toBe(snapshot);
    const committed = commitSessionList(changed, scope);
    expect(committed.sections.map((section) => [section.id, section.ids]))
      .toEqual([["attention", ["quiet"]], ["other", ["ask", "busy"]]]);
  });

  test("new urgent rows append after the entire list, not the existing attention or project section", () => {
    for (const organization of Object.values(Organization)) {
      const existing = [row("first", { activity: "needs-input" }), row("last")];
      const snapshot = commitSessionList(existing, { ...scope, organization });
      const newRows = [row("new-ask", { activity: "needs-input", updatedAt: third }), row("new-other")];
      const next = reconcileSessionList(snapshot, [newRows[0]!, ...existing, newRows[1]!], scope);
      expect(ids(next)).toEqual([...ids(snapshot), "new-ask", "new-other"]);
      expect(next.sections.at(-1)).toEqual({ id: "added", label: null, ids: ["new-ask", "new-other"] });
      expect(reconcileSessionList(next, [...existing, ...newRows], scope)).toBe(next);
      const later = reconcileSessionList(next, [row("even-newer"), ...existing, ...newRows], scope);
      expect(ids(later)).toEqual([...ids(next), "even-newer"]);
      expect(later.sections.filter((section) => section.id === "added")).toHaveLength(1);
    }
  });

  test("missing rows and empty sections disappear; a replacement identity appends instead of reusing a slot", () => {
    const rows = [row("old-generation", { activity: "needs-input" }), row("survivor")];
    const snapshot = commitSessionList(rows, scope);
    const replacement = row("new-generation", { activity: "needs-input" });
    const next = reconcileSessionList(snapshot, [replacement, rows[1]!], scope);
    expect(next.sections).toEqual([
      { id: "other", label: "Other", ids: ["survivor"] },
      { id: "added", label: null, ids: ["new-generation"] },
    ]);
    expect(reconcileSessionList(next, [], scope).sections).toEqual([]);
  });

  test("an explicit commit classifies appended rows and can change organization", () => {
    const initial = [row("z")];
    const snapshot = commitSessionList(initial, scope);
    const live = [...initial, row("a", { activity: "needs-input" })];
    const next = reconcileSessionList(snapshot, live, scope);
    expect(ids(next)).toEqual(["z", "a"]);
    expect(commitSessionList(live, scope).sections[0]!.id).toBe("attention");
    expect(ids(commitSessionList(live, { ...scope, organization: Organization.Name }))).toEqual(["a", "z"]);
  });

  test("scope reset forgets prior membership and order, keeping only the chosen organization", () => {
    const nextScope = { scopeKey: "new-principal" };
    const arrivals = [
      row("same-id", { activity: "working", projectKey: "z", projectLabel: "Zulu", updatedAt: first }),
      row("new-id", { activity: "needs-input", projectKey: "a", projectLabel: "Alpha", updatedAt: third }),
    ];
    for (const organization of Object.values(Organization)) {
      const snapshot = commitSessionList([row("same-id"), row("retired")], { ...scope, organization });
      const next = reconcileSessionList(snapshot, arrivals, nextScope);
      expect(next).toEqual(commitSessionList(arrivals, { ...nextScope, organization }));
      expect(next.scopeKey).toBe(nextScope.scopeKey);
      expect(next.organization).toBe(organization);
      expect(ids(next)).toEqual(["new-id", "same-id"]);
      expect(reconcileSessionList(next, [...arrivals].reverse(), nextScope)).toBe(next);
    }
  });

  test("empty initial lists commit their first useful load in every organization, then keep a stable epoch", () => {
    const arrivals = [
      row("z", { activity: "idle", projectKey: "z", projectLabel: "Zulu", updatedAt: second }),
      row("a", { activity: "needs-input", projectKey: "a", projectLabel: "Alpha", updatedAt: first }),
      row("m", { activity: "working", projectKey: "z", projectLabel: "Zulu", updatedAt: third }),
    ];
    const expectedSections = {
      [Organization.Attention]: [
        { id: "attention", label: "Needs attention", ids: ["a"] },
        { id: "working", label: "Working", ids: ["m"] },
        { id: "other", label: "Other", ids: ["z"] },
      ],
      [Organization.Recent]: [{ id: "sessions", label: null, ids: ["m", "z", "a"] }],
      [Organization.Name]: [{ id: "sessions", label: null, ids: ["a", "m", "z"] }],
      [Organization.Project]: [
        { id: "project:a", label: "Alpha", ids: ["a"] },
        { id: "project:z", label: "Zulu", ids: ["m", "z"] },
      ],
    };
    const changed = [
      row("m", { title: "Middle", activity: "idle", projectKey: "m", projectLabel: "Middle", updatedAt: first }),
      row("z", { title: "Alpha", activity: "needs-input", projectKey: "a", projectLabel: "Alpha", updatedAt: third }),
      row("a", { title: "Zulu", activity: "idle", projectKey: "z", projectLabel: "Zulu", updatedAt: second }),
    ];
    for (const organization of Object.values(Organization)) {
      const snapshot = commitSessionList([], { ...scope, organization });
      expect(reconcileSessionList(snapshot, [], scope)).toBe(snapshot);
      const next = reconcileSessionList(snapshot, arrivals, scope);
      expect(next.organization).toBe(organization);
      expect(next.sections).toEqual(expectedSections[organization]);
      expect(reconcileSessionList(next, changed, scope)).toBe(next);

      const added = row("new", { activity: "needs-input", updatedAt: third });
      const later = reconcileSessionList(next, [added, ...changed], scope);
      expect(later.sections).toEqual([...next.sections, { id: "added", label: null, ids: ["new"] }]);
      expect(reconcileSessionList(later, [...changed].reverse().concat(added), scope)).toBe(later);
    }
  });

  test("a new scope with no rows awaits its first useful load in every organization", () => {
    const nextScope = { scopeKey: "new-principal" };
    const arrivals = [
      row("z", { activity: "idle", projectKey: "z", projectLabel: "Zulu", updatedAt: first }),
      row("a", { activity: "needs-input", projectKey: "a", projectLabel: "Alpha", updatedAt: third }),
    ];
    for (const organization of Object.values(Organization)) {
      const snapshot = commitSessionList([row("old")], { ...scope, organization });
      const empty = reconcileSessionList(snapshot, [], nextScope);
      expect(empty).toEqual({ ...nextScope, organization, sections: [] });
      expect(reconcileSessionList(empty, [], nextScope)).toBe(empty);

      const next = reconcileSessionList(empty, arrivals, nextScope);
      expect(next).toEqual(commitSessionList(arrivals, { ...nextScope, organization }));
      expect(ids(next)).toEqual(["a", "z"]);
      expect(reconcileSessionList(next, [...arrivals].reverse(), nextScope)).toBe(next);
    }
  });
});
