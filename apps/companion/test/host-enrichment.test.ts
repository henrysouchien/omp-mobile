import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OmpHostSummary } from "@omp-mobile/contracts";
import { HostRegistry } from "../src/hosts";
import { createLogger } from "../src/log";
import { RecapRepository, type RecapResult } from "../src/recaps";
import { sampleSessionUpdatedAt } from "../src/sessions";
import { FakeExtension } from "./fakes/fake-extension";

let root: string;
let hostsDir: string;
let registry: HostRegistry | undefined;
let reader: RecapRepository | undefined;
let db: Database | undefined;
const fakes: FakeExtension[] = [];
const log = createLogger({ stderr: false });

beforeEach(() => {
  root = mkdtempSync("/tmp/ompm-he-");
  hostsDir = join(root, "hosts");
  mkdirSync(hostsDir);
});
afterEach(() => {
  registry?.stop();
  registry = undefined;
  reader?.close();
  reader = undefined;
  db?.close();
  db = undefined;
  for (const fake of fakes.splice(0)) fake.stop({ cleanup: true });
  rmSync(root, { recursive: true, force: true });
});

function fake(sessionFile: string | null, logicalSessionId = "logical"): FakeExtension {
  const extension = FakeExtension.start({ hostsDir, cwd: root, sessionFile, logicalSessionId });
  fakes.push(extension);
  return extension;
}

async function updateSummary(hosts: HostRegistry, extension: FakeExtension, patch: Partial<OmpHostSummary>): Promise<OmpHostSummary> {
  const ready = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<OmpHostSummary>();
  const handle = hosts.observe(extension.hostGeneration, {
    snapshot: () => ready.resolve(), event() {}, end() {}, host: (summary) => changed.resolve(summary),
  });
  await ready.promise;
  extension.host = { ...extension.host, ...patch };
  extension.beat();
  const summary = await changed.promise;
  handle?.close();
  return summary;
}

describe("registry-owned summary enrichment", () => {
  test("samples once per distinct file per scan, shares summaries everywhere, and does no sampling while serializing/subscribing", async () => {
    const file = join(root, "session.jsonl");
    writeFileSync(file, "");
    const firstTime = new Date("2026-10-01T12:00:00.000Z");
    utimesSync(file, firstTime, firstTime);
    const alias = join(root, "alias.jsonl");
    symlinkSync(file, alias);
    const first = fake(file);
    fake(alias);
    let samples = 0;
    let lookups = 0;
    registry = new HostRegistry(hostsDir, log, {
      sampleSessionUpdatedAt: (path) => { samples++; return sampleSessionUpdatedAt(path); },
      recaps: { latest: () => { lookups++; return null; } },
    });
    await registry.scan();
    expect(samples).toBe(1);
    expect(lookups).toBe(1);
    const summary = registry.get(first.hostGeneration)!;
    expect(summary.sessionUpdatedAt).toBe(firstTime.toISOString());
    expect(summary.latestRecap).toBeNull();
    expect(registry.list().find((host) => host.hostGeneration === first.hostGeneration)).toEqual(summary);
    const snapshot = Promise.withResolvers<OmpHostSummary>();
    const updates: OmpHostSummary[] = [];
    let events = 0;
    const observer = registry.observe(first.hostGeneration, {
      snapshot: (_snapshot, _seq, host) => snapshot.resolve(host),
      host: (host) => updates.push(host), event: () => { events++; }, end() {},
    });
    expect(await snapshot.promise).toEqual(summary);
    registry.list();
    registry.get(first.hostGeneration);
    expect(samples).toBe(1);
    expect(lookups).toBe(1);
    await registry.scan();
    expect(samples).toBe(2);
    expect(updates).toHaveLength(0);
    const secondTime = new Date("2026-10-02T12:00:00.000Z");
    writeFileSync(file, "\n");
    utimesSync(file, secondTime, secondTime);
    await registry.scan();
    expect(updates.at(-1)?.sessionUpdatedAt).toBe(secondTime.toISOString());
    expect(events).toBe(0);
    unlinkSync(file);
    await registry.scan();
    expect(registry.get(first.hostGeneration)).not.toHaveProperty("sessionUpdatedAt");
    expect(updates.at(-1)).not.toHaveProperty("sessionUpdatedAt");
    observer?.close();
  });

  test("recap refresh publishes changes/deletions/unavailability without bridge changes or transcript events", async () => {
    const extension = fake(null);
    const path = join(root, "history.db");
    db = new Database(path);
    db.run("CREATE TABLE session_recaps (id INTEGER PRIMARY KEY, session_id TEXT, cwd TEXT, recap TEXT, created_at INTEGER)");
    reader = new RecapRepository(path);
    registry = new HostRegistry(hostsDir, log, { recaps: reader });
    await registry.scan();
    const snapshots: OmpHostSummary[] = [];
    const updates: OmpHostSummary[] = [];
    let events = 0;
    const observer = registry.observe(extension.hostGeneration, {
      snapshot: (_snapshot, _seq, host) => snapshots.push(host), host: (host) => updates.push(host),
      event: () => { events++; }, end() {},
    });
    await Promise.resolve();
    expect(snapshots[0]?.latestRecap).toBeNull();
    const before = await registry.snapshot(extension.hostGeneration);
    db.run("INSERT INTO session_recaps VALUES (1, 'logical', ?, 'First', 100)", [root]);
    await registry.scan();
    expect(updates.at(-1)?.latestRecap?.text).toBe("First");
    expect(extension.host).not.toHaveProperty("latestRecap");
    await updateSummary(registry, extension, { sessionName: "Renamed" });
    expect(registry.get(extension.hostGeneration)?.latestRecap?.text).toBe("First");
    db.run("UPDATE session_recaps SET recap = 'Same ID, different content'");
    await registry.scan();
    expect(updates.at(-1)?.latestRecap?.text).toBe("Same ID, different content");
    db.run("DELETE FROM session_recaps");
    await registry.scan();
    expect(updates.at(-1)?.latestRecap).toBeNull();
    db.run("DROP TABLE session_recaps");
    await registry.scan();
    expect(updates.at(-1)).not.toHaveProperty("latestRecap");
    expect(registry.get(extension.hostGeneration)).not.toHaveProperty("latestRecap");
    expect(events).toBe(0);
    expect((await registry.snapshot(extension.hostGeneration))?.seq).toBe(before?.seq);
    observer?.close();
  });

  test("logical session/file/cwd switches clear old facts immediately and the next scan populates only current identity", async () => {
    const file = join(root, "old.jsonl");
    writeFileSync(file, "");
    const extension = fake(file);
    let recap: RecapResult = { id: "1", text: "Old session", createdAt: "2026-10-01T12:00:00.000Z" };
    registry = new HostRegistry(hostsDir, log, { recaps: { latest: () => recap } });
    await registry.scan();
    expect(registry.get(extension.hostGeneration)?.latestRecap?.text).toBe("Old session");
    const switched = await updateSummary(registry, extension, { logicalSessionId: "new", sessionFile: null });
    expect(switched).not.toHaveProperty("latestRecap");
    expect(switched).not.toHaveProperty("sessionUpdatedAt");
    recap = null;
    await registry.scan();
    expect(registry.get(extension.hostGeneration)?.latestRecap).toBeNull();
    expect(registry.get(extension.hostGeneration)).not.toHaveProperty("sessionUpdatedAt");
    const newFile = await updateSummary(registry, extension, { sessionFile: file });
    expect(newFile).not.toHaveProperty("latestRecap");
    expect(newFile).not.toHaveProperty("sessionUpdatedAt");
    await registry.scan();
    expect(registry.get(extension.hostGeneration)?.sessionUpdatedAt).toBeDefined();
    const moved = await updateSummary(registry, extension, { cwd: join(root, "different") });
    expect(moved).not.toHaveProperty("latestRecap");
    expect(moved).not.toHaveProperty("sessionUpdatedAt");
  });
});
