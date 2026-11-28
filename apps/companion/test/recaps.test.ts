import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HostsResponse, ProjectSessionsResponse } from "@omp-mobile/contracts";
import { defaultHistoryDb, RecapRepository } from "../src/recaps";
import { encodeSessionDirName, listSavedSessions } from "../src/sessions";
import { FakeExtension } from "./fakes/fake-extension";
import { authed, pairDevice, startTestCompanion } from "./helpers";

let root: string;
const readers: RecapRepository[] = [];
const writers: Database[] = [];

beforeEach(() => { root = mkdtempSync("/tmp/ompm-recap-"); });
afterEach(() => {
  for (const reader of readers.splice(0)) reader.close();
  for (const writer of writers.splice(0)) writer.close();
  rmSync(root, { recursive: true, force: true });
});

function database(path = join(root, "history.db")): Database {
  const db = new Database(path);
  db.run("CREATE TABLE session_recaps (id INTEGER PRIMARY KEY, session_id TEXT, cwd TEXT, recap TEXT, created_at INTEGER)");
  writers.push(db);
  return db;
}

function repository(path = join(root, "history.db")): RecapRepository {
  const reader = new RecapRepository(path);
  readers.push(reader);
  return reader;
}

function insert(db: Database, id: number | bigint, session = "logical", cwd = root, text = "Original\nrecap", createdAt: number | string = 100): void {
  db.run("INSERT INTO session_recaps VALUES (?, ?, ?, ?, ?)", [id, session, cwd, text, createdAt]);
}

describe("read-only recap repository", () => {
  test("default path is independent of sessions configuration and supports trusted injection", () => {
    expect(defaultHistoryDb({}, root)).toBe(join(root, ".omp", "agent", "history.db"));
    expect(defaultHistoryDb({ OMP_MOBILE_HISTORY_DB: "/custom/history.db" }, root)).toBe("/custom/history.db");
  });

  test("selects by logical ID, timestamp descending, then numeric row ID descending, preserving text and wide IDs", () => {
    const db = database();
    insert(db, 1, "other", root, "Not this session", 999);
    insert(db, 2, "logical", root, "Older", 99);
    insert(db, 9, "logical", root, "Same second, smaller ID");
    insert(db, 10);
    const reader = repository();
    const before = readFileSync(join(root, "history.db"));
    expect(reader.latest("logical", root)).toEqual({ id: "10", text: "Original\nrecap", createdAt: "1970-01-01T00:01:40.000Z" });
    expect(reader.latest("missing", root)).toBeNull();
    expect(readFileSync(join(root, "history.db"))).toEqual(before);
    insert(db, 9007199254740993n, "logical", root, "Wide ID", 101);
    expect(reader.latest("logical", root)?.id).toBe("9007199254740993");
  });

  test("missing DB/table and corrupt DB are unavailable without creating or migrating anything, and recover later", () => {
    const path = join(root, "history.db");
    const reader = repository();
    expect(reader.latest("logical", root)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
    const empty = new Database(path);
    expect(reader.latest("logical", root)).toBeUndefined();
    expect(empty.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    empty.close();
    rmSync(path);
    writeFileSync(path, "not sqlite");
    expect(reader.latest("logical", root)).toBeUndefined();
    rmSync(path);
    const db = database();
    insert(db, 1);
    expect(reader.latest("logical", root)?.id).toBe("1");
  });

  test("canonical cwd must match; the newest invalid row never falls back to older text", () => {
    const db = database();
    const alias = join(root, "alias");
    symlinkSync(root, alias);
    insert(db, 1, "logical", alias);
    const reader = repository();
    expect(reader.latest("logical", root)?.id).toBe("1");
    insert(db, 2, "logical", "/foreign", "Secret", 101);
    expect(reader.latest("logical", root)).toBeUndefined();
    db.run("DELETE FROM session_recaps WHERE id = 2");
    insert(db, 2, "logical", root, " \n\t", 101);
    expect(reader.latest("logical", root)).toBeUndefined();
    db.run("UPDATE session_recaps SET recap = 'Good', created_at = 'invalid' WHERE id = 2");
    expect(reader.latest("logical", root)).toBeUndefined();
  });

  test("refresh sees new/deleted rows and reopens after inode replacement even with reused IDs", () => {
    const path = join(root, "history.db");
    const db = database();
    insert(db, 1);
    const reader = repository();
    expect(reader.latest("logical", root)?.text).toBe("Original\nrecap");
    db.run("DELETE FROM session_recaps");
    expect(reader.latest("logical", root)).toBeNull();
    insert(db, 1);
    const replacement = join(root, "replacement.db");
    const next = database(replacement);
    insert(next, 1, "logical", root, "Replacement");
    renameSync(replacement, path);
    expect(reader.latest("logical", root)?.text).toBe("Replacement");
    reader.close();
    expect(reader.latest("logical", root)?.text).toBe("Replacement");
  });
  test("a locked database is unavailable and retried after the writer releases it", () => {
    const db = database();
    insert(db, 1);
    const reader = repository();
    db.run("BEGIN EXCLUSIVE");
    try {
      expect(reader.latest("logical", root)).toBeUndefined();
    } finally {
      db.run("ROLLBACK");
    }
    expect(reader.latest("logical", root)?.id).toBe("1");
  });
});

describe("authorized saved-session enrichment", () => {
  test("joins parsed header IDs only, keeps ordering/live flags, omits unavailable and distinguishes no row", () => {
    const sessionsDir = join(root, "sessions");
    const bucket = join(sessionsDir, encodeSessionDirName(root));
    mkdirSync(bucket, { recursive: true });
    const file = join(bucket, "filename-not-the-id.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "header-id", cwd: root })}\n`);
    writeFileSync(join(bucket, "foreign.jsonl"), `${JSON.stringify({ type: "session", id: "foreign", cwd: "/foreign" })}\n`);
    const db = database();
    insert(db, 1, "header-id");
    const reader = repository();
    const opts = { sessionsDir, cwd: root, liveSessionFiles: new Set([file]), recaps: reader };
    const sessions = listSavedSessions(opts);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ id: "header-id", sessionFile: file, live: true, latestRecap: { id: "1" } });
    db.run("DELETE FROM session_recaps");
    expect(listSavedSessions(opts)[0]?.latestRecap).toBeNull();
    expect(listSavedSessions({ ...opts, recaps: { latest: () => undefined } })[0]).not.toHaveProperty("latestRecap");
  });

  test("HTTP host and authorized saved lists use the same injected repository; unconfigured projects stay forbidden", async () => {
    const sessionsDir = join(root, "sessions");
    const bucket = join(sessionsDir, encodeSessionDirName(root));
    mkdirSync(bucket, { recursive: true });
    const file = join(bucket, "session.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "logical", cwd: root })}\n`);
    const db = database();
    insert(db, 1);
    const service = await startTestCompanion({
      historyDb: join(root, "history.db"),
      config: { projects: [{ name: "Fixture", cwd: root }], sessionsDir },
    });
    const extension = FakeExtension.start({ hostsDir: service.companion.paths.hostsDir, cwd: root, logicalSessionId: "logical", sessionFile: file });
    try {
      const pairing = await pairDevice(service.companion);
      const hostResponse = await fetch(`${service.companion.url}/v1/hosts`, authed(pairing.token));
      expect(hostResponse.status).toBe(200);
      const hosts = HostsResponse.parse(await hostResponse.json()).hosts;
      expect(hosts[0]?.latestRecap).toMatchObject({ id: "1", text: "Original\nrecap" });
      expect(hosts[0]?.sessionUpdatedAt).toBeDefined();
      const savedResponse = await fetch(`${service.companion.url}/v1/projects/sessions?cwd=${encodeURIComponent(root)}`, authed(pairing.token));
      expect(savedResponse.status).toBe(200);
      const sessions = ProjectSessionsResponse.parse(await savedResponse.json()).sessions;
      expect(sessions[0]?.latestRecap).toEqual(hosts[0]?.latestRecap);
      expect(sessions[0]?.live).toBe(true);
      const forbidden = await fetch(`${service.companion.url}/v1/projects/sessions?cwd=/unconfigured`, authed(pairing.token));
      expect(forbidden.status).toBe(403);
    } finally {
      extension.stop({ cleanup: true });
      await service.close();
    }
  });
});
