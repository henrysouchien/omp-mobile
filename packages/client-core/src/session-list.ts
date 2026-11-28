/** Product-neutral organization choices. Attention is the default for a new list scope. */
export enum SessionListOrganization {
  Attention = "attention",
  Recent = "recent",
  Name = "name",
  Project = "project",
}

export type SessionListActivity = "needs-input" | "unresponsive" | "working" | "idle" | "offline" | "unknown";

export interface SessionListDescriptor {
  readonly id: string;
  readonly title: string;
  /** Exact identity supplied by the caller; never case-folded or normalized. */
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly activity: SessionListActivity;
  /** Genuine activity time when available; otherwise ordering falls back to openedAt. */
  readonly updatedAt?: string;
  readonly openedAt: string;
}

export interface SessionListSection {
  readonly id: string;
  readonly label: string | null;
  readonly ids: readonly string[];
}

export interface SessionListSnapshot {
  readonly scopeKey: string;
  readonly organization: SessionListOrganization;
  readonly sections: readonly SessionListSection[];
}

export interface SessionListCommitOptions {
  readonly scopeKey: string;
  readonly organization?: SessionListOrganization;
}

const names = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const identityOrder = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const nameOrder = (a: string, b: string): number => names.compare(a, b) || identityOrder(a, b);

interface KeyedSession {
  row: SessionListDescriptor;
  recent: number;
  opened: number;
}

function timestamp(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function recentOrder(a: KeyedSession, b: KeyedSession): number {
  return b.recent - a.recent || b.opened - a.opened || identityOrder(a.row.id, b.row.id);
}

function attentionSection(activity: SessionListActivity): string {
  if (activity === "needs-input" || activity === "unresponsive") return "attention";
  return activity === "working" ? "working" : "other";
}

/** Explicitly starts a new order epoch. No caller-owned descriptors or arrays are mutated. */
export function commitSessionList(
  descriptors: readonly SessionListDescriptor[],
  { scopeKey, organization = SessionListOrganization.Attention }: SessionListCommitOptions,
): SessionListSnapshot {
  // Extract time keys once, rather than parsing dates inside a sort comparator.
  const rows: KeyedSession[] = descriptors.map((row) => {
    const opened = timestamp(row.openedAt) ?? -Infinity;
    return { row, opened, recent: timestamp(row.updatedAt) ?? opened };
  });
  const sections: SessionListSection[] = [];
  if (organization === SessionListOrganization.Attention) {
    const labels = { attention: "Needs attention", working: "Working", other: "Other" };
    const groups = new Map<string, KeyedSession[]>();
    for (const row of rows) {
      const key = attentionSection(row.row.activity);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    for (const id of ["attention", "working", "other"] as const) {
      const group = groups.get(id);
      if (group) sections.push({ id, label: labels[id], ids: group.sort(recentOrder).map(({ row }) => row.id) });
    }
  } else if (organization === SessionListOrganization.Project) {
    const groups = new Map<string, { label: string; rows: KeyedSession[] }>();
    for (const row of rows) {
      const group = groups.get(row.row.projectKey);
      if (group) {
        group.rows.push(row);
        // Labels normally agree within a key; keep inconsistent inputs deterministic too.
        if (nameOrder(row.row.projectLabel, group.label) < 0) group.label = row.row.projectLabel;
      } else groups.set(row.row.projectKey, { label: row.row.projectLabel, rows: [row] });
    }
    const labelCounts = new Map<string, number>();
    for (const { label } of groups.values()) {
      const key = label.toLocaleLowerCase("en");
      labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
    }
    const ordered = [...groups].sort(([aKey, a], [bKey, b]) => names.compare(a.label, b.label) || identityOrder(aKey, bKey));
    for (const [key, group] of ordered) {
      const label = (labelCounts.get(group.label.toLocaleLowerCase("en")) ?? 0) > 1
        ? `${group.label} — ${key}` : group.label;
      sections.push({ id: `project:${key}`, label, ids: group.rows.sort(recentOrder).map(({ row }) => row.id) });
    }
  } else if (rows.length > 0) {
    rows.sort(organization === SessionListOrganization.Name
      ? (a, b) => names.compare(a.row.title, b.row.title) || b.opened - a.opened || identityOrder(a.row.id, b.row.id)
      : recentOrder);
    sections.push({ id: "sessions", label: null, ids: rows.map(({ row }) => row.id) });
  }
  return { scopeKey, organization, sections };
}

/**
 * Reconciles live availability without reordering surviving rows or changing their sections.
 * An empty snapshot awaits its first nonempty load, which commits the chosen organization.
 * Later new identities append after the entire committed list, in incoming order. Only an
 * explicit commit classifies them. Missing rows disappear immediately; there are no unavailable slots.
 * A scope change drops the previous environment's structure and starts a fresh order epoch.
 * Unchanged structure returns the original snapshot, including on metadata-only updates.
 */
export function reconcileSessionList(
  snapshot: SessionListSnapshot,
  descriptors: readonly SessionListDescriptor[],
  { scopeKey }: Pick<SessionListCommitOptions, "scopeKey">,
): SessionListSnapshot {
  if (snapshot.scopeKey !== scopeKey || (snapshot.sections.length === 0 && descriptors.length > 0)) {
    return commitSessionList(descriptors, { scopeKey, organization: snapshot.organization });
  }
  const current = new Set(descriptors.map(({ id }) => id));
  const retained = new Set<string>();
  let changed = false;
  const sections: SessionListSection[] = [];
  for (const section of snapshot.sections) {
    const ids = section.ids.filter((id) => {
      if (!current.has(id)) return false;
      retained.add(id);
      return true;
    });
    if (ids.length !== section.ids.length) changed = true;
    if (ids.length > 0) sections.push(ids.length === section.ids.length ? section : { ...section, ids });
  }
  const added: string[] = [];
  for (const { id } of descriptors) {
    if (retained.has(id)) continue;
    retained.add(id);
    added.push(id);
  }
  if (added.length > 0) {
    changed = true;
    const last = sections[sections.length - 1];
    if (last?.id === "added") sections[sections.length - 1] = { ...last, ids: [...last.ids, ...added] };
    else sections.push({ id: "added", label: null, ids: added });
  }
  return changed ? { ...snapshot, sections } : snapshot;
}
