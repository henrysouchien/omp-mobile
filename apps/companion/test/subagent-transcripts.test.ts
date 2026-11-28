import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { appendFileSync, fstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CompanionRoutes, OmpSubagentTranscriptListResponse, parseWith,
  type IpcRawSnapshotOk, type OmpAgentSnapshot, type OmpHostSummary, type OmpSubagentTranscriptRoot,
  type OmpSubagentTranscriptSnapshot, type OmpSubagentTranscriptStatus,
} from "@omp-mobile/contracts";
import { canonicalPath } from "../src/config";
import { readWorkspaceFile } from "../src/files";
import { sessionChildIds } from "../src/hosts";
import { ARCHIVE_FILE_MAX_BYTES } from "../src/projection/archive";
import { HostProjector } from "../src/projection/host-projector";
import { encodeSessionDirName } from "../src/sessions";
import { isTaskTranscriptStem, SubagentTranscripts, type SubagentTranscriptHandle, type SubagentTranscriptSink } from "../src/subagent-transcripts";
import { SecureDirectory, SecureFile } from "../src/secure-files";
import { authed, pairDevice, scope, startTestCompanion, WsClient, type TestCompanion } from "./helpers";

let dir: string;
let cwd: string;
let sessionsDir: string;
let root: OmpSubagentTranscriptRoot;
let service: SubagentTranscripts;
let live: OmpHostSummary[];
let agents: OmpAgentSnapshot[];
let server: TestCompanion | undefined;
const sockets: WsClient[] = [];

function journal(id: string, parentSession?: string, text = "saved child"): string {
  return [
    { type: "session", version: 3, id, cwd, ...(parentSession ? { parentSession } : {}) },
    { type: "message", id: "u", parentId: null, message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n";
}
function writeChild(path: string[], text = "saved child"): string {
  const parent = path.length === 1 ? root.rootSessionFile : join(root.rootSessionFile.slice(0, -6), ...path.slice(0, -2), `${path.at(-2)}.jsonl`);
  const file = join(root.rootSessionFile.slice(0, -6), ...path.slice(0, -1), `${path.at(-1)}.jsonl`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, journal(`session:${path.join("/")}`, parent, text));
  return file;
}
function capture() {
  const snapshots: Omit<OmpSubagentTranscriptSnapshot, "observationId">[] = [];
  const statuses: Omit<OmpSubagentTranscriptStatus, "observationId">[] = [];
  const sink: SubagentTranscriptSink = { snapshot: (snapshot) => { snapshots.push(snapshot); }, status: (status) => { statuses.push(status); } };
  return { snapshots, statuses, sink };
}
async function hasLocalSession(file: string): Promise<boolean> {
  const lease = await service.localSession(file);
  if (!lease) return false;
  await lease.close();
  return true;
}
function registerLive(): void {
  live = [{ hostGeneration: "host", cwd, sessionFile: root.rootSessionFile, logicalSessionId: root.rootLogicalSessionId } as OmpHostSummary];
  agents = [
    { ns: "omp.agent", agentId: "main", parentAgentId: null, logicalSessionId: root.rootLogicalSessionId, role: "root", kind: "main", runState: "idle" },
    { ns: "omp.agent", agentId: "worker", parentAgentId: "main", logicalSessionId: "session:worker", role: "child", kind: "sub", runState: "running" },
  ];
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync("/tmp/ompm-subagents-"));
  cwd = join(dir, "work");
  mkdirSync(cwd);
  sessionsDir = join(dir, "sessions");
  const bucket = join(sessionsDir, encodeSessionDirName(cwd));
  mkdirSync(bucket, { recursive: true });
  root = { cwd, rootSessionFile: join(bucket, "root.jsonl"), rootLogicalSessionId: "root-session" };
  writeFileSync(root.rootSessionFile, journal(root.rootLogicalSessionId));
  live = [];
  agents = [];
  service = new SubagentTranscripts({ sessionsDir: () => sessionsDir, roots: () => [cwd], hosts: () => live, agents: () => agents, pollMs: 60_000 });
});
afterEach(async () => {
  service.dispose();
  for (const socket of sockets.splice(0)) socket.close();
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

test("recursive directory keeps full dotted stems, excludes sidecars/advisors and reports metadata only", async () => {
  writeChild(["design-2"]);
  writeChild(["design-2", "design-2.OurRoster"]);
  const artifacts = root.rootSessionFile.slice(0, -6);
  for (const name of ["__advisor.jsonl", "worker.bak.jsonl", "worker.md", "result.json", "worker.jsonl.bak", "tool.log"]) writeFileSync(join(artifacts, name), "not a child");
  const body = await service.list(root);
  expect(parseWith(OmpSubagentTranscriptListResponse, body).ok).toBe(true);
  expect(body.transcripts.map((row) => row.target.agentPath)).toEqual([["design-2"], ["design-2", "design-2.OurRoster"]]);
  expect(body.transcripts[1]).toMatchObject({ agentId: "design-2.OurRoster", parentAgentId: "design-2", logicalSessionId: "session:design-2/design-2.OurRoster", availability: "ready" });
  expect(JSON.stringify(body)).not.toContain("saved child");
});

test("directory preserves the frozen requested tuple while alias observations share a canonical owner", async () => {
  writeChild(["worker"]);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias);
  const requested = {
    cwd: join(alias, "work"),
    rootSessionFile: join(alias, "sessions", encodeSessionDirName(cwd), "root.jsonl"),
    rootLogicalSessionId: root.rootLogicalSessionId,
  };
  const listing = await service.list(requested);
  expect(listing.root).toEqual(requested);
  expect(listing.transcripts[0]!.target.root).toEqual(requested);
  const canonical = await service.observe({ root, agentPath: ["worker"] }, capture().sink);
  const aliased = await service.observe(listing.transcripts[0]!.target, capture().sink);
  expect(aliased.generation).toBe(canonical.generation);
  canonical.close(); aliased.close();
});

test("resolver rejects traversal, reserved artifacts, stale roots, child parent mismatch and unknown roots", async () => {
  writeChild(["worker"]);
  for (const stem of ["", ".", "..", "../worker", "bad/name", "bad\\name", "nul\0name", "__advisor", "worker.bak"]) {
    expect(isTaskTranscriptStem(stem)).toBe(false);
    await expect(service.observe({ root, agentPath: [stem] }, capture().sink)).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(service.list({ ...root, rootLogicalSessionId: "another-session" })).rejects.toMatchObject({ code: "stale-root" });
  await expect(service.list({ ...root, cwd: dir })).rejects.toMatchObject({ code: "forbidden" });
  const child = writeChild(["worker"]);
  writeFileSync(child, journal("child", join(dir, "unrelated.jsonl")));
  await expect(service.observe({ root, agentPath: ["worker"] }, capture().sink)).rejects.toMatchObject({ code: "forbidden" });
  await expect(service.observe({ root, agentPath: ["absent"] }, capture().sink)).rejects.toMatchObject({ code: "not-found" });
});

test("trusted live custom roots report claimed UUID mismatch as stale-root, including after disconnect", async () => {
  root = { ...root, rootSessionFile: join(dir, "custom-live.jsonl") };
  writeFileSync(root.rootSessionFile, journal(root.rootLogicalSessionId));
  registerLive();
  const mismatch = { ...root, rootLogicalSessionId: "wrong-root-uuid" };
  await expect(service.list(mismatch)).rejects.toMatchObject({ code: "stale-root" });
  await service.list(root);
  live = [];
  await expect(service.list(mismatch)).rejects.toMatchObject({ code: "stale-root" });
});

test("resolver refuses symlink files/directories and nonregular files before reading", async () => {
  const child = writeChild(["worker"]);
  const outside = join(dir, "outside.jsonl");
  writeFileSync(outside, journal("outside"));
  unlinkSync(child);
  symlinkSync(outside, child);
  await expect(service.observe({ root, agentPath: ["worker"] }, capture().sink)).rejects.toMatchObject({ code: "forbidden" });
  unlinkSync(child);
  mkdirSync(child);
  await expect(service.observe({ root, agentPath: ["worker"] }, capture().sink)).rejects.toMatchObject({ code: "forbidden" });
  rmSync(child, { recursive: true });
  expect(Bun.spawnSync(["mkfifo", child]).exitCode).toBe(0);
  await expect(service.observe({ root, agentPath: ["worker"] }, capture().sink)).rejects.toMatchObject({ code: "forbidden" });
  unlinkSync(child);
  writeChild(["worker"]);
  symlinkSync(dir, join(root.rootSessionFile.slice(0, -6), "worker"));
  await expect(service.observe({ root, agentPath: ["worker", "nested"] }, capture().sink)).rejects.toMatchObject({ code: "forbidden" });
});

test("one shared follower coalesces reads, appends stable positions and outlives one released ref", async () => {
  const child = writeChild(["worker"]);
  const first = capture();
  const second = capture();
  const [one, two] = await Promise.all([
    service.observe({ root, agentPath: ["worker"] }, first.sink),
    service.observe({ root, agentPath: ["worker"] }, second.sink),
  ]);
  expect(one.generation).toBe(two.generation);
  one.start(); two.start();
  await Promise.all([service.refresh(), service.refresh(), service.refresh()]);
  expect(first.snapshots).toHaveLength(1);
  expect(second.snapshots).toHaveLength(1);
  await service.refresh();
  expect(first.snapshots).toHaveLength(1);
  const firstId = first.snapshots[0]!.transcript[0]!.id;
  one.close();
  appendFileSync(child, JSON.stringify({ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "finished response" }] } }) + "\n");
  await service.refresh();
  expect(first.snapshots).toHaveLength(1);
  expect(second.snapshots.at(-1)!.transcript.map((entry) => entry.id)).toEqual([firstId, "m1"]);
  two.close();
  const fresh = await service.observe({ root, agentPath: ["worker"] }, capture().sink);
  expect(fresh.generation).not.toBe(one.generation);
  fresh.close();
});

test("pending sources appear without a bridge call and captured custom roots survive host/session removal", async () => {
  root = { ...root, rootSessionFile: join(dir, "custom.jsonl") };
  writeFileSync(root.rootSessionFile, journal(root.rootLogicalSessionId));
  registerLive();
  agents.push({ ns: "omp.agent", agentId: "worker.Nested", parentAgentId: "worker", logicalSessionId: "nested-session", role: "child", kind: "sub", runState: "running" });
  const pending = await service.list(root);
  expect(pending.transcripts.map((row) => [row.target.agentPath, row.availability, row.logicalSessionId])).toEqual([
    [["worker"], "pending", null], [["worker", "worker.Nested"], "pending", null],
  ]);
  const captured = capture();
  const handle = await service.observe({ root, agentPath: ["worker"] }, captured.sink);
  handle.start();
  await service.refresh();
  expect(captured.snapshots.at(-1)).toMatchObject({ availability: "pending", logicalSessionId: null, runState: "running" });
  writeChild(["worker"]);
  await service.refresh();
  expect(captured.snapshots.at(-1)).toMatchObject({ availability: "ready", logicalSessionId: "session:worker", runState: "running" });
  live = [];
  await service.refresh();
  expect(captured.snapshots.at(-1)).toMatchObject({ availability: "ready", runState: "unknown" });
  handle.close();
});

test("atomic, same-size and growing-prefix rewrites replace branch truth; torn final UTF-8 waits", async () => {
  const child = writeChild(["worker"], "AAAA");
  const captured = capture();
  const handle = await service.observe({ root, agentPath: ["worker"] }, captured.sink);
  handle.start(); await service.refresh();
  const previous = statSync(child);
  writeFileSync(child, journal("session:worker", root.rootSessionFile, "BBBB"));
  utimesSync(child, previous.atime, previous.mtime);
  await service.refresh();
  expect(captured.snapshots.at(-1)!.transcript[0]).toMatchObject({ text: "BBBB" });
  const replacement = `${child}.replace`;
  writeFileSync(replacement, journal("session:worker", root.rootSessionFile, "CCCC"));
  renameSync(replacement, child);
  await service.refresh();
  expect(captured.snapshots.at(-1)!.transcript[0]).toMatchObject({ text: "CCCC" });
  writeFileSync(child, journal("session:worker", root.rootSessionFile, "DDDD") + JSON.stringify({ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "hello 🌍" }] } }));
  const tail = Buffer.from("\n");
  await service.refresh();
  expect(captured.snapshots.at(-1)!.transcript).toHaveLength(1);
  expect(captured.snapshots.at(-1)!.transcript[0]).toMatchObject({ text: "DDDD" });
  appendFileSync(child, tail);
  await service.refresh();
  expect(captured.snapshots.at(-1)!.transcript.at(-1)).toMatchObject({ markdown: "hello 🌍" });
  expect(captured.statuses).toEqual([]);
  handle.close();
});

test("errors preserve the last view, recover by replacement, and oversized files are never empty success", async () => {
  const child = writeChild(["worker"]);
  const captured = capture();
  const handle = await service.observe({ root, agentPath: ["worker"] }, captured.sink);
  handle.start(); await service.refresh();
  const original = captured.snapshots.at(-1)!;
  appendFileSync(child, "{broken interior}\n");
  await service.refresh();
  expect(captured.statuses.at(-1)).toMatchObject({ state: "incomplete", code: "corrupt-source" });
  expect(captured.snapshots.at(-1)).toBe(original);
  writeChild(["worker"], "recovered");
  await service.refresh();
  expect(captured.snapshots.at(-1)!.transcript[0]).toMatchObject({ text: "recovered" });
  truncateSync(child, ARCHIVE_FILE_MAX_BYTES + 1);
  await service.refresh();
  expect(captured.statuses.at(-1)).toMatchObject({ code: "source-too-large" });
  unlinkSync(child);
  await service.refresh();
  expect(captured.statuses.at(-1)).toMatchObject({ code: "not-found" });
  expect(captured.snapshots.at(-1)!.transcript[0]).toMatchObject({ text: "recovered" });
  writeChild(["worker"]);
  truncateSync(child, ARCHIVE_FILE_MAX_BYTES + 1);
  handle.close();
  await expect(service.observe({ root, agentPath: ["worker"] }, capture().sink)).rejects.toMatchObject({ code: "source-too-large" });
});

test("a live ready child keeps polling after temporary removal, replaces identical restored content, and clears replayed status", async () => {
  registerLive();
  const child = writeChild(["worker"]);
  const moved = `${child}.away`;
  const originalFile = statSync(child);
  const captured = capture();
  const events: ("snapshot" | "status")[] = [];
  let emitted: (() => void) | undefined;
  const sink: SubagentTranscriptSink = {
    snapshot: (snapshot) => { captured.sink.snapshot(snapshot); events.push("snapshot"); emitted?.(); },
    status: (status) => { captured.sink.status(status); events.push("status"); emitted?.(); },
  };
  const handles: SubagentTranscriptHandle[] = [];
  jest.useFakeTimers();
  try {
    const handle = await service.observe({ root, agentPath: ["worker"] }, sink);
    handles.push(handle);
    const initial = Promise.withResolvers<void>();
    emitted = initial.resolve;
    handle.start();
    await initial.promise;
    // Timer callbacks return void. Drain the in-flight read only after its emission
    // proves the observation (rather than a manual refresh) initiated the read.
    await service.refresh();
    const poll = async () => {
      const next = Promise.withResolvers<void>();
      emitted = next.resolve;
      jest.advanceTimersByTime(60_000);
      await next.promise;
      await service.refresh();
      emitted = undefined;
    };
    expect(captured.snapshots).toHaveLength(1);
    const original = captured.snapshots[0]!;
    expect(original).toMatchObject({ availability: "ready", runState: "running" });
    expect(original.transcript[0]).toMatchObject({ text: "saved child" });

    renameSync(child, moved);
    await poll();
    expect(captured.statuses).toHaveLength(1);
    expect(captured.statuses[0]).toMatchObject({ state: "unavailable", code: "not-found" });
    expect(captured.snapshots).toEqual([original]);
    expect(captured.snapshots[0]).toBe(original);

    renameSync(moved, child);
    expect(statSync(child).ino).toBe(originalFile.ino);
    expect(statSync(child).size).toBe(originalFile.size);
    await poll();
    expect(captured.snapshots).toHaveLength(2);
    const restored = captured.snapshots[1]!;
    expect(restored).not.toBe(original);
    expect(restored).toEqual(original);
    expect(events).toEqual(["snapshot", "status", "snapshot"]);

    const replay = capture();
    const second = await service.observe({ root, agentPath: ["worker"] }, replay.sink);
    handles.push(second);
    expect(second.generation).toBe(handle.generation);
    second.start();
    await service.refresh();
    expect(replay.snapshots).toEqual([restored]);
    expect(replay.statuses).toEqual([]);
    expect(captured.statuses).toHaveLength(1);

    appendFileSync(child, JSON.stringify({ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "arrived after recovery" }] } }) + "\n");
    await poll();
    expect(captured.snapshots).toHaveLength(3);
    expect(captured.snapshots[2]!.transcript).toHaveLength(2);
    expect(captured.snapshots[2]!.transcript[1]).toMatchObject({ id: "m1", kind: "assistant", markdown: "arrived after recovery" });
    expect(replay.snapshots.at(-1)).toEqual(captured.snapshots[2]);
    expect(replay.statuses).toEqual([]);
    expect(captured.statuses).toHaveLength(1);
    expect(events).toEqual(["snapshot", "status", "snapshot", "snapshot"]);
  } finally {
    for (const handle of handles) handle.close();
    jest.useRealTimers();
  }
});

test("a parked child can reopen from its cached roster row while its source is absent and recover by polling", async () => {
  registerLive();
  agents = agents.map((agent) => ({ ...agent, runState: "idle" }));
  const child = writeChild(["worker"]);
  const moved = `${child}.away`;
  const originalFile = statSync(child);
  const projector = new HostProjector("host", () => {}, () => sessionChildIds(root.rootSessionFile));
  const raw: IpcRawSnapshotOk = {
    t: "ipc.raw.snapshot.ok",
    seq: 0,
    logicalSessionId: root.rootLogicalSessionId,
    runState: "idle",
    start: 0,
    messages: [],
    streamMessage: null,
    tools: [],
    bus: [],
    approvals: [],
    agents,
    blocked_since: null,
    queued: [],
    commands: [],
    models: [],
    thinkingLevels: [],
  };
  projector.seed(raw);
  service.dispose();
  // Match HostRegistry.agents(): admission must use the session-filtered roster, not raw agents.
  service = new SubagentTranscripts({
    sessionsDir: () => sessionsDir, roots: () => [cwd], hosts: () => live,
    agents: () => projector.snapshot().agents, pollMs: 60_000,
  });
  const captured = capture();
  let emitted: (() => void) | undefined;
  const sink: SubagentTranscriptSink = {
    snapshot: (snapshot) => { captured.sink.snapshot(snapshot); emitted?.(); },
    status: (status) => { captured.sink.status(status); emitted?.(); },
  };
  const handles: SubagentTranscriptHandle[] = [];
  jest.useFakeTimers();
  try {
    const listing = await service.list(root);
    expect(listing.transcripts).toHaveLength(1);
    expect(listing.transcripts[0]).toMatchObject({ agentId: "worker", availability: "ready", target: { agentPath: ["worker"] } });
    const target = listing.transcripts[0]!.target;
    const previous = capture();
    const old = await service.observe(target, previous.sink);
    handles.push(old);
    old.start();
    await service.refresh();
    expect(previous.snapshots).toHaveLength(1);
    const original = previous.snapshots[0]!;
    expect(original).toMatchObject({ availability: "ready", runState: "idle" });
    expect(original.transcript[0]).toMatchObject({ text: "saved child" });
    old.close();

    renameSync(child, moved);
    expect(sessionChildIds(root.rootSessionFile)).toEqual(new Set());
    const reopened = await service.observe(target, sink);
    handles.push(reopened);
    expect(reopened.generation).not.toBe(old.generation);
    reopened.start();
    await service.refresh();
    expect(captured.snapshots).toHaveLength(1);
    expect(captured.snapshots[0]).toMatchObject({
      target, availability: "pending", logicalSessionId: null, sessionFile: null, runState: "idle", transcript: [],
    });
    expect(captured.statuses).toEqual([]);

    const poll = async () => {
      const next = Promise.withResolvers<void>();
      emitted = next.resolve;
      jest.advanceTimersByTime(60_000);
      // An emission proves polling started the read before refresh drains its completion.
      await next.promise;
      await service.refresh();
      emitted = undefined;
    };
    renameSync(moved, child);
    expect(statSync(child).ino).toBe(originalFile.ino);
    expect(statSync(child).size).toBe(originalFile.size);
    await poll();
    expect(captured.snapshots).toHaveLength(2);
    const restored = captured.snapshots[1]!;
    expect(restored).not.toBe(captured.snapshots[0]);
    expect(restored).toEqual(original);
    expect(captured.statuses).toEqual([]);

    appendFileSync(child, JSON.stringify({ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "arrived after reopen recovery" }] } }) + "\n");
    await poll();
    expect(captured.snapshots).toHaveLength(3);
    expect(captured.snapshots[2]).toMatchObject({ availability: "ready", runState: "idle" });
    expect(captured.snapshots[2]!.transcript).toHaveLength(2);
    expect(captured.snapshots[2]!.transcript[1]).toMatchObject({ id: "m1", kind: "assistant", markdown: "arrived after reopen recovery" });
    expect(captured.statuses).toEqual([]);
    expect(previous.snapshots).toEqual([original]);
  } finally {
    for (const handle of handles) handle.close();
    projector.dispose();
    jest.useRealTimers();
  }
});

test("rewriting a header during admission retains the prior view and cannot publish a different parent", async () => {
  const child = writeChild(["worker"]);
  const inode = statSync(child).ino;
  const captured = capture();
  const handle = await service.observe({ root, agentPath: ["worker"] }, captured.sink);
  handle.start(); await service.refresh();
  const previous = captured.snapshots.at(-1);
  const original = SecureFile.prototype.read;
  let changed = false;
  const rewrite = spyOn(SecureFile.prototype, "read").mockImplementation(async function (this: SecureFile, buffer, offset, length, position) {
    const result = await original.call(this, buffer, offset, length, position);
    if (!changed && position === 0 && fstatSync(this.fd).ino === inode) {
      changed = true;
      writeFileSync(child, journal("substituted-session-identity", join(dir, "different-parent.jsonl"), "must not publish"));
    }
    return result;
  });
  try {
    await service.refresh();
    expect(changed).toBe(true);
    expect(captured.statuses.at(-1)).toMatchObject({ code: "read-failed" });
    expect(captured.snapshots.at(-1)).toBe(previous);
  } finally { rewrite.mockRestore(); }
  await service.refresh();
  expect(captured.statuses.at(-1)).toMatchObject({ code: "forbidden" });
  expect(captured.snapshots.at(-1)).toBe(previous);
  handle.close();
});

test("directory remains useful beside corrupt and oversized targets and authorizes only real child file context", async () => {
  const child = writeChild(["worker"]);
  const corrupt = writeChild(["CorruptSource"]);
  appendFileSync(corrupt, "corrupt\n");
  const oversized = writeChild(["TooLarge"]);
  truncateSync(oversized, ARCHIVE_FILE_MAX_BYTES + 1);
  const list = await service.list(root);
  expect(list.transcripts.map((row) => row.agentId).sort()).toEqual(["CorruptSource", "TooLarge", "worker"]);
  expect(await hasLocalSession(child)).toBe(true);
  const platformAlias = canonicalPath(child);
  expect(await hasLocalSession(platformAlias)).toBe(true);
  expect(await hasLocalSession(join(dir, "unrelated.jsonl"))).toBe(false);
  unlinkSync(child);
  symlinkSync(corrupt, child);
  expect(await hasLocalSession(child)).toBe(false);
  expect(await hasLocalSession(platformAlias)).toBe(false);
});

test("unavailable directory rows require descriptor-backed filename confirmation", async () => {
  writeChild(["worker"]);
  const ghost = writeChild(["ghost"]);
  const broken = writeChild(["BrokenHeader"]);
  writeFileSync(broken, "{invalid header}\n");
  const original = SecureDirectory.prototype.file;
  let removed = false;
  const disappear = spyOn(SecureDirectory.prototype, "file").mockImplementation(async function (this: SecureDirectory, name, expected) {
    if (!removed && name === "ghost.jsonl") { removed = true; unlinkSync(ghost); }
    return original.call(this, name, expected);
  });
  try {
    const listing = await service.list(root);
    expect(removed).toBe(true);
    expect(listing.transcripts.map((row) => row.agentId).sort()).toEqual(["BrokenHeader", "worker"]);
    expect(listing.transcripts.find((row) => row.agentId === "BrokenHeader")?.availability).toBe("unavailable");
  } finally { disappear.mockRestore(); }
});

test("a child local-file lease remains pinned if its parent pathname is replaced after admission", async () => {
  writeChild(["worker"]);
  const child = writeChild(["worker", "worker.Nested"]);
  const local = join(child.slice(0, -6), "local");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "notes.txt"), "admitted local content");
  await service.list(root);
  const lease = await service.localSession(child);
  if (!lease) throw new Error("expected admitted child context");
  const parent = join(root.rootSessionFile.slice(0, -6), "worker");
  const held = join(dir, "held-parent");
  const outside = join(dir, "outside");
  mkdirSync(join(outside, "worker.Nested", "local"), { recursive: true });
  writeFileSync(join(outside, "worker.Nested", "local", "notes.txt"), "outside replacement must not be read");
  renameSync(parent, held);
  symlinkSync(outside, parent);
  try {
    const result = await readWorkspaceFile({ roots: [cwd], root: cwd, home: cwd, session: child, path: "local://notes.txt", localContext: lease });
    expect(result.content).toMatchObject({ kind: "text", text: "admitted local content" });
    expect(result.absolutePath).toBe(join(local, "notes.txt"));
  } finally { await lease.close(); }
});

test("a validated child lease retains only its frozen cwd for local links after the live host exits", async () => {
  root = { ...root, rootSessionFile: join(dir, "custom-session.jsonl") };
  writeFileSync(root.rootSessionFile, journal(root.rootLogicalSessionId));
  registerLive();
  const child = writeChild(["worker"]);
  const local = join(child.slice(0, -6), "local");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "notes.txt"), "saved after host exit");
  await service.list(root);
  live = [];
  const lease = await service.localSession(child);
  if (!lease) throw new Error("expected retained admitted child context");
  expect(lease.workspaceRoot).toBe(cwd);
  const options = { roots: [], root: canonicalPath(cwd), home: join(dir, "unrelated-home"), session: child, path: "local://notes.txt", localContext: lease };
  try {
    expect((await readWorkspaceFile(options)).content).toMatchObject({ kind: "text", text: "saved after host exit" });
    await expect(readWorkspaceFile({ ...options, root: dir })).rejects.toMatchObject({ code: "forbidden", reason: "unknown-root" });
    await expect(readWorkspaceFile({ ...options, path: join(local, "notes.txt") })).rejects.toMatchObject({ code: "forbidden", reason: "unknown-root" });
  } finally { await lease.close(); }
});

test("child local-file leases refuse artifact aliases and invalidate if the captured root changes", async () => {
  const child = writeChild(["worker"]);
  await service.list(root);
  const outside = join(dir, "outside");
  mkdirSync(join(outside, "local"), { recursive: true });
  writeFileSync(join(outside, "local", "notes.txt"), "outside");
  symlinkSync(outside, child.slice(0, -6));
  let lease = await service.localSession(child);
  if (!lease) throw new Error("expected admitted child context");
  const options = { roots: [cwd], root: cwd, home: cwd, session: child, path: "local://notes.txt" };
  try { await expect(readWorkspaceFile({ ...options, localContext: lease })).rejects.toMatchObject({ code: "forbidden" }); }
  finally { await lease.close(); }
  unlinkSync(child.slice(0, -6));
  mkdirSync(join(child.slice(0, -6), "local"), { recursive: true });
  writeFileSync(join(child.slice(0, -6), "local", "notes.txt"), "admitted");
  lease = await service.localSession(child);
  if (!lease) throw new Error("expected admitted child context");
  writeFileSync(root.rootSessionFile, journal("changed-root-uuid"));
  try { await expect(readWorkspaceFile({ ...options, localContext: lease })).rejects.toMatchObject({ code: "forbidden" }); }
  finally { await lease.close(); }
});

test("authenticated directory and child file routes enforce grants and captured scope", async () => {
  const child = writeChild(["worker"]);
  server = await startTestCompanion({ config: { projects: [{ name: "fixture", cwd }], sessionsDir } });
  const { companion } = server;
  const pairing = await pairDevice(companion);
  expect((await fetch(`${companion.url}${CompanionRoutes.subagentTranscripts(root)}`)).status).toBe(401);
  const response = await fetch(`${companion.url}${CompanionRoutes.subagentTranscripts(root)}`, authed(pairing.token));
  expect(response.status).toBe(200);
  const listing = parseWith(OmpSubagentTranscriptListResponse, await response.json());
  expect(listing.ok).toBe(true);
  const local = join(child.slice(0, -6), "local");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, "notes.txt"), "child artifact context");
  const fileResponse = await fetch(`${companion.url}${CompanionRoutes.fileRead(cwd, "local://notes.txt", child)}`, authed(pairing.token));
  expect(fileResponse.status).toBe(200);
  expect(await fileResponse.json()).toMatchObject({ content: { kind: "text", text: "child artifact context" } });
  const socket = await WsClient.open(companion.url);
  sockets.push(socket);
  const ready = await socket.hello(pairing, ["omp.observe"]);
  expect(ready.grants.terminal).toBe(false);
  expect(ready.capabilities.operations.find((operation) => operation.id === "omp.observe.subagent-transcript")?.support).toBe("supported");
  const target = { root, agentPath: ["worker"] };
  socket.send({ t: "omp.subagent-transcript.subscribe", clientOperationId: "missing", observationId: "missing", scope, target: { root, agentPath: ["absent"] } });
  expect(await socket.next("request.result", (message) => message.clientOperationId === "missing")).toMatchObject({ outcome: "rejected", code: "not-found", targetGeneration: null });
  socket.send({ t: "omp.subagent-transcript.subscribe", clientOperationId: "wrong-scope", observationId: "wrong-scope", scope: { ...scope, environment: "other-mac" }, target });
  expect(await socket.next("request.result", (message) => message.clientOperationId === "wrong-scope")).toMatchObject({ outcome: "rejected", code: "scope-mismatch" });
  const denied = await WsClient.open(companion.url);
  sockets.push(denied);
  await denied.hello(pairing, ["terminal"]);
  denied.send({ t: "omp.subagent-transcript.subscribe", clientOperationId: "denied", observationId: "denied", scope, target });
  expect(await denied.next("request.result", (message) => message.clientOperationId === "denied")).toMatchObject({ outcome: "rejected", code: "forbidden" });
  expect(socket.invalid).toEqual([]);
  expect(denied.invalid).toEqual([]);
});

test("WS child attachments share sources with independent cursors and recover replacement snapshots", async () => {
  const child = writeChild(["worker"]);
  server = await startTestCompanion({ config: { projects: [{ name: "fixture", cwd }], sessionsDir } });
  const { companion } = server;
  const pairing = await pairDevice(companion);
  const socket = await WsClient.open(companion.url);
  sockets.push(socket);
  await socket.hello(pairing, ["omp.observe"]);
  const target = { root, agentPath: ["worker"] };
  socket.send({ t: "omp.subagent-transcript.subscribe", clientOperationId: "first", observationId: "one", scope, target });
  const one = await socket.next("app.snapshot", (message) => message.bodies.some((body) => body.ns === "omp.subagent-transcript" && body.observationId === "one"));
  expect(one.cursor).toMatchObject({ scope: "omp.subagent-transcript", retention: "file-snapshot-replace" });
  socket.send({ t: "omp.subagent-transcript.subscribe", clientOperationId: "second", observationId: "two", scope, target });
  const two = await socket.next("app.snapshot", (message) => message.bodies.some((body) => body.ns === "omp.subagent-transcript" && body.observationId === "two"));
  expect(two.cursor.generation).toBe(one.cursor.generation);
  expect(two.attachmentId).not.toBe(one.attachmentId);
  socket.send({ t: "omp.subagent-transcript.unsubscribe", clientOperationId: "release", observationId: "one" });
  await socket.next("request.result", (message) => message.clientOperationId === "release" && message.outcome === "accepted");
  appendFileSync(child, JSON.stringify({ type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "newly persisted" }] } }) + "\n");
  const updated = await socket.next("app.snapshot", (message) => message.bodies.some((body) => body.ns === "omp.subagent-transcript" && body.observationId === "two" && body.transcript.length === 2));
  expect(Number(updated.cursor.position)).toBeGreaterThan(Number(two.cursor.position));
  appendFileSync(child, "{corrupt source record}\n");
  const status = await socket.next("app.event", (message) => message.body.ns === "omp.subagent-transcript-status" && message.body.observationId === "two");
  expect(status.body).toMatchObject({ state: "incomplete", code: "corrupt-source" });
  expect(Number(status.cursor.position)).toBeGreaterThan(Number(updated.cursor.position));
  writeChild(["worker"], "restored");
  const restored = await socket.next("app.snapshot", (message) => message.bodies.some((body) => body.ns === "omp.subagent-transcript" && body.observationId === "two" && body.transcript.some((entry) => entry.kind === "user" && entry.text === "restored")));
  expect(Number(restored.cursor.position)).toBeGreaterThan(Number(status.cursor.position));
  expect(socket.invalid).toEqual([]);
  expect(socket.messages.some((message) => message.t === "app.snapshot" && message.cursor.scope === "omp.observation")).toBe(false);
});
