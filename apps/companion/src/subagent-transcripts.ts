import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  OmpAgentSnapshot, OmpHostSummary, OmpSubagentTranscriptDescriptor, OmpSubagentTranscriptListResponse,
  OmpSubagentTranscriptRoot, OmpSubagentTranscriptSnapshot, OmpSubagentTranscriptStatus,
  OmpSubagentTranscriptStatusCode, OmpSubagentTranscriptTarget,
} from "@omp-mobile/contracts";
import { canonicalPath, realpathOrResolved } from "./config";
import { isWithin, type FileLocalContext } from "./files";
import { isInSessionBucket } from "./sessions";
import { ARCHIVE_FILE_MAX_BYTES, SessionJournal, SessionReadError, type SessionJournalHeader } from "./projection/archive";
import { projectSessionDisplay } from "./projection/entries";
import { openSecureDirectory, openSecureFile, openSecureFileAt, sameFileIdentity as sameFile, sameFileVersion, type SecureDirectory, type SecureFile } from "./secure-files";

const HEADER_BYTES = 64 * 1024;
const SENTINEL_BYTES = 256;
const MAX_TRANSCRIPTS = 2000;

export class SubagentTranscriptError extends Error {
  constructor(readonly code: OmpSubagentTranscriptStatusCode) {
    super({
      "not-found": "the saved subagent transcript is not present",
      forbidden: "the transcript target is not an admitted task descendant",
      "stale-root": "the captured root no longer matches this session journal",
      "corrupt-source": "the session journal is incomplete or corrupt",
      "source-too-large": "the session journal exceeds the 64 MiB read limit",
      "read-failed": "the session journal could not be read",
    }[code]);
  }
}

function failure(error: unknown): SubagentTranscriptError {
  if (error instanceof SubagentTranscriptError) return error;
  if (error instanceof SessionReadError) return new SubagentTranscriptError(error.code);
  const code = (error as NodeJS.ErrnoException)?.code;
  return new SubagentTranscriptError(code === "ENOENT" ? "not-found" : code === "ENOTDIR" || code === "EINVAL" || code === "EISDIR" || code === "ELOOP" || code === "EACCES" || code === "EPERM" ? "forbidden" : "read-failed");
}

/** A dotted task name is one stem; reserved OMP sidecars/advisors never become navigation targets. */
export function isTaskTranscriptStem(stem: string): boolean {
  return stem.length > 0 && stem.length <= 255 && stem !== "." && stem !== ".." && !/[\0/\\]/.test(stem) && !stem.startsWith(".") && !stem.startsWith("__") && !/(?:\.bak|\.backup|\.lock|\.jsonl|\.md|\.json|\.log|~)$/i.test(stem);
}

interface CheckedDirectory { path: string; info: Stats }

/** Enumeration hints only; descriptor-backed opens independently authorize every emitted filename and source. */
async function checkedDirectories(base: string, segments: readonly string[]): Promise<CheckedDirectory[]> {
  const checked: CheckedDirectory[] = [];
  for (let index = 0; index <= segments.length; index++) {
    const path = join(base, ...segments.slice(0, index));
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path || !isWithin(base, path)) throw new SubagentTranscriptError("forbidden");
    checked.push({ path, info });
  }
  return checked;
}
async function recheckDirectories(directories: readonly CheckedDirectory[]): Promise<void> {
  for (const { path, info } of directories) {
    const now = await lstat(path);
    if (!now.isDirectory() || now.isSymbolicLink() || !sameFile(info, now) || (await realpath(path)) !== path) throw new SubagentTranscriptError("forbidden");
  }
}


async function readBytes(file: SecureFile, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(bytes, read, length - read, start + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return bytes.subarray(0, read);
}
async function readHeader(file: SecureFile): Promise<SessionJournalHeader | null> {
  let tail = Buffer.alloc(0);
  let offset = 0;
  while (offset < HEADER_BYTES) {
    const chunk = await readBytes(file, offset, Math.min(512, HEADER_BYTES - offset));
    if (!chunk.length) return null;
    offset += chunk.length;
    const bytes = Buffer.concat([tail, chunk]);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      let line: string;
      try { line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, end)); }
      catch { throw new SubagentTranscriptError("corrupt-source"); }
      start = end + 1;
      if (!line.trim()) continue;
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { throw new SubagentTranscriptError("corrupt-source"); }
      if (typeof entry !== "object" || entry === null) throw new SubagentTranscriptError("corrupt-source");
      const value = entry as Record<string, unknown>;
      if (value.type === "title") continue;
      if (value.type !== "session" || typeof value.id !== "string" || !value.id || typeof value.cwd !== "string" || !value.cwd || (value.parentSession !== undefined && typeof value.parentSession !== "string")) throw new SubagentTranscriptError("corrupt-source");
      return { id: value.id, cwd: value.cwd, ...(typeof value.parentSession === "string" ? { parentSession: value.parentSession } : {}) };
    }
    tail = Buffer.from(bytes.subarray(start));
  }
  throw new SubagentTranscriptError("corrupt-source");
}

async function readStableHeader(file: SecureFile): Promise<{ header: SessionJournalHeader | null; info: Stats }> {
  const info = await file.stat();
  const header = await readHeader(file);
  if (!sameFileVersion(info, await file.stat())) throw new SubagentTranscriptError("read-failed");
  return { header, info };
}

export interface SubagentTranscriptOptions {
  sessionsDir(): string;
  roots(): readonly string[];
  hosts(): readonly OmpHostSummary[];
  agents(hostGeneration: string): readonly OmpAgentSnapshot[];
  pollMs?: number;
}
type Snapshot = Omit<OmpSubagentTranscriptSnapshot, "observationId">;
type Status = Omit<OmpSubagentTranscriptStatus, "observationId">;
export interface SubagentTranscriptSink { snapshot(snapshot: Snapshot): void; status(status: Status): void }
export interface SubagentTranscriptHandle { generation: string; start(): void; close(): void }
export interface SubagentLocalFileLease extends FileLocalContext { close(): Promise<void> }
interface AdmittedRoot { root: OmpSubagentTranscriptRoot; artifacts: string }
interface Source {
  file: SecureFile;
  directory: SecureDirectory;
  path: string;
  workspaceRoot: string;
  header: SessionJournalHeader | null;
  info: Stats;
  validate(): Promise<void>;
  close(): Promise<void>;
}
interface Sample { offset: number; bytes: Buffer }
interface Owner {
  target: OmpSubagentTranscriptTarget;
  admitted: AdmittedRoot;
  generation: string;
  sinks: Set<SubagentTranscriptSink>;
  refs: number;
  timer: Timer | undefined;
  inFlight: Promise<void> | null;
  journal: SessionJournal | null;
  info: Stats | null;
  samples: Sample[];
  snapshot: Snapshot | null;
  status: Status | null;
  lastEmission: string;
}

/** One ref-counted stat/sentinel follower per canonical root + ordered stems, shared by all sockets. */
export class SubagentTranscripts {
  private readonly admitted = new Map<string, AdmittedRoot>();
  private readonly owners = new Map<string, Owner>();
  constructor(private readonly options: SubagentTranscriptOptions) {}

  private async admit(root: OmpSubagentTranscriptRoot): Promise<AdmittedRoot> {
    if (!isAbsolute(root.rootSessionFile) || !root.rootSessionFile.endsWith(".jsonl") || !isAbsolute(root.cwd)) throw new SubagentTranscriptError("forbidden");
    const fileParent = await realpath(dirname(root.rootSessionFile));
    const file = join(fileParent, basename(root.rootSessionFile));
    const canonical: OmpSubagentTranscriptRoot = { cwd: realpathOrResolved(root.cwd), rootSessionFile: file, rootLogicalSessionId: root.rootLogicalSessionId };
    const key = JSON.stringify(canonical);
    const known = this.admitted.get(key);
    const live = this.options.hosts().some((host) => host.sessionFile && realpathOrResolved(host.sessionFile) === file && realpathOrResolved(host.cwd) === canonical.cwd);
    const remembered = [...this.admitted.values()].some((entry) => entry.root.rootSessionFile === file && entry.root.cwd === canonical.cwd);
    const allowedCwd = this.options.roots().some((cwd) => realpathOrResolved(cwd) === canonical.cwd);
    if (!known && !live && !remembered && !(allowedCwd && isInSessionBucket(this.options.sessionsDir(), canonical.cwd, file))) throw new SubagentTranscriptError("forbidden");
    const admitted = known ?? { root: canonical, artifacts: file.slice(0, -".jsonl".length) };
    await this.validateRoot(admitted);
    this.admitted.set(key, admitted);
    return admitted;
  }

  private async rootSource(admitted: AdmittedRoot, directory?: SecureDirectory): Promise<{ file: SecureFile; info: Stats }> {
    const file = directory ? await directory.file(basename(admitted.root.rootSessionFile)) : await openSecureFile(admitted.root.rootSessionFile);
    try {
      const { header, info } = await readStableHeader(file);
      if (!header) throw new SubagentTranscriptError("corrupt-source");
      if (header.id !== admitted.root.rootLogicalSessionId || realpathOrResolved(header.cwd) !== admitted.root.cwd) throw new SubagentTranscriptError("stale-root");
      return { file, info };
    } catch (error) { await file.close(); throw error; }
  }

  private async validateRoot(admitted: AdmittedRoot): Promise<void> {
    const source = await this.rootSource(admitted);
    await source.file.close();
  }

  private validatePath(path: readonly string[]): void {
    if (!path.length || path.some((stem) => !isTaskTranscriptStem(stem))) throw new SubagentTranscriptError("forbidden");
  }

  private async source(admitted: AdmittedRoot, path: readonly string[]): Promise<Source> {
    this.validatePath(path);
    const bucket = await openSecureDirectory(dirname(admitted.root.rootSessionFile));
    const opened: SecureFile[] = [bucket];
    const versions: { file: SecureFile; info: Stats }[] = [];
    try {
      const root = await this.rootSource(admitted, bucket);
      opened.push(root.file);
      versions.push(root);
      let directory = await bucket.directory(basename(admitted.artifacts));
      opened.push(directory);
      let parent = admitted.root.rootSessionFile;
      for (let index = 0; index < path.length; index++) {
        const sessionFile = join(admitted.artifacts, ...path.slice(0, index), `${path[index]}.jsonl`);
        const file = await directory.file(`${path[index]}.jsonl`);
        opened.push(file);
        const { header, info } = await readStableHeader(file);
        versions.push({ file, info });
        if (header?.parentSession && realpathOrResolved(resolve(dirname(sessionFile), header.parentSession)) !== parent) throw new SubagentTranscriptError("forbidden");
        if (index === path.length - 1) {
          const validate = async () => {
            for (const version of versions) if (!sameFileVersion(version.info, await version.file.stat())) throw new SubagentTranscriptError("read-failed");
          };
          await validate();
          return {
            file, directory, path: sessionFile, workspaceRoot: admitted.root.cwd, header, info, validate,
            close: async () => { await Promise.all(opened.map((file) => file.close())); },
          };
        }
        if (!header) throw new SubagentTranscriptError("corrupt-source");
        directory = await directory.directory(path[index]!);
        opened.push(directory);
        parent = sessionFile;
      }
      throw new SubagentTranscriptError("not-found");
    } catch (error) { await Promise.all(opened.map((file) => file.close())); throw error; }
  }

  /** Trust only a roster still attached to the exact captured root; resolve ancestry from parent refs. */
  private roster(admitted: AdmittedRoot): { path: string[]; agent: OmpAgentSnapshot }[] {
    const host = this.options.hosts().find((host) => host.logicalSessionId === admitted.root.rootLogicalSessionId && host.sessionFile && realpathOrResolved(host.sessionFile) === admitted.root.rootSessionFile && realpathOrResolved(host.cwd) === admitted.root.cwd);
    if (!host) return [];
    const agents = this.options.agents(host.hostGeneration);
    const byId = new Map(agents.map((agent) => [agent.agentId, agent]));
    return agents.flatMap((agent) => {
      if (agent.role === "root" || agent.kind === "advisor") return [];
      const path: string[] = [];
      const seen = new Set<string>();
      let current: OmpAgentSnapshot | undefined = agent;
      while (current && current.role !== "root") {
        if (seen.has(current.agentId) || current.kind === "advisor" || !isTaskTranscriptStem(current.agentId)) return [];
        seen.add(current.agentId);
        path.unshift(current.agentId);
        current = current.parentAgentId ? byId.get(current.parentAgentId) : undefined;
      }
      return current?.role === "root" ? [{ path, agent }] : [];
    });
  }

  async list(root: OmpSubagentTranscriptRoot): Promise<OmpSubagentTranscriptListResponse> {
    try {
      const admitted = await this.admit(root);
      const descriptors = new Map<string, OmpSubagentTranscriptDescriptor>();
      const live = this.roster(admitted);
      const inspect = async (path: string[]): Promise<void> => {
        const target = { root, agentPath: path };
        const matching = live.find((row) => JSON.stringify(row.path) === JSON.stringify(path));
        let logicalSessionId: string | null = null;
        let availability: OmpSubagentTranscriptDescriptor["availability"] = "unavailable";
        try {
          const source = await this.source(admitted, path);
          try { logicalSessionId = source.header?.id ?? null; availability = source.header ? "ready" : matching ? "pending" : "unavailable"; }
          finally { await source.close(); }
        } catch (error) {
          if (failure(error).code === "not-found" && matching) availability = "pending";
          if (!matching) {
            // A pathname readdir result is not authority, even for an unavailable row.
            // Confirm that this name identifies a real admitted-tree file before exposing metadata.
            try {
              const file = await openSecureFile(join(admitted.artifacts, ...path.slice(0, -1), `${path.at(-1)}.jsonl`));
              await file.close();
            } catch { return; }
          }
        }
        descriptors.set(JSON.stringify(path), { target, agentId: path.at(-1)!, parentAgentId: path.length > 1 ? path.at(-2)! : matching?.agent.parentAgentId ?? null, logicalSessionId, availability });
      };
      const walk = async (path: string[]): Promise<void> => {
        if (descriptors.size >= MAX_TRANSCRIPTS) throw new SubagentTranscriptError("source-too-large");
        let directories: CheckedDirectory[];
        let entries;
        try {
          directories = await checkedDirectories(admitted.artifacts, path);
          entries = await readdir(join(admitted.artifacts, ...path), { withFileTypes: true });
          await recheckDirectories(directories);
        } catch (error) {
          if (failure(error).code === "not-found") return;
          throw error;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entry.isSymbolicLink()) continue;
          if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            const stem = entry.name.slice(0, -6);
            if (!isTaskTranscriptStem(stem)) continue;
            if (descriptors.size >= MAX_TRANSCRIPTS) throw new SubagentTranscriptError("source-too-large");
            await inspect([...path, stem]);
          } else if (entry.isDirectory() && isTaskTranscriptStem(entry.name)) {
            // Only task directories with a corresponding admitted journal are descendants.
            try { const parent = await this.source(admitted, [...path, entry.name]); await parent.close(); }
            catch { continue; }
            await walk([...path, entry.name]);
          }
        }
      };
      await walk([]);
      for (const row of live) {
        if (!descriptors.has(JSON.stringify(row.path))) {
          if (descriptors.size >= MAX_TRANSCRIPTS) throw new SubagentTranscriptError("source-too-large");
          await inspect(row.path);
        }
      }
      return { root, transcripts: [...descriptors.values()].sort((a, b) => a.target.agentPath.join("/").localeCompare(b.target.agentPath.join("/"))) };
    } catch (error) { throw failure(error); }
  }

  async observe(target: OmpSubagentTranscriptTarget, sink: SubagentTranscriptSink): Promise<SubagentTranscriptHandle> {
    let admitted: AdmittedRoot;
    try { admitted = await this.admit(target.root); this.validatePath(target.agentPath); }
    catch (error) { throw failure(error); }
    const canonical = { root: admitted.root, agentPath: [...target.agentPath] };
    const key = JSON.stringify([canonical.root, canonical.agentPath]);
    let owner = this.owners.get(key);
    if (!owner) {
      try {
        const source = await this.source(admitted, canonical.agentPath);
        try {
          if ((await source.file.stat()).size > ARCHIVE_FILE_MAX_BYTES) throw new SubagentTranscriptError("source-too-large");
          if (!source.header && !this.roster(admitted).some((row) => JSON.stringify(row.path) === JSON.stringify(canonical.agentPath))) throw new SubagentTranscriptError("corrupt-source");
        } finally { await source.close(); }
      } catch (error) {
        if (failure(error).code !== "not-found" || !this.roster(admitted).some((row) => JSON.stringify(row.path) === JSON.stringify(canonical.agentPath))) throw failure(error);
      }
      owner = this.owners.get(key);
    }
    if (!owner) {
      owner = { target: canonical, admitted, generation: `child_${randomUUID()}`, sinks: new Set(), refs: 0, timer: undefined, inFlight: null, journal: null, info: null, samples: [], snapshot: null, status: null, lastEmission: "" };
      const current = owner;
      current.timer = setInterval(() => { void this.refreshOwner(current); }, this.options.pollMs ?? 500);
      this.owners.set(key, current);
    }
    const current = owner;
    current.refs += 1;
    let closed = false;
    let started = false;
    return {
      generation: current.generation,
      start: () => {
        if (closed || started) return;
        started = true;
        current.sinks.add(sink);
        if (current.snapshot) sink.snapshot(current.snapshot);
        if (current.status) sink.status(current.status);
        void this.refreshOwner(current);
      },
      close: () => {
        if (closed) return;
        closed = true;
        current.sinks.delete(sink);
        current.refs -= 1;
        if (!current.refs) { clearInterval(current.timer); this.owners.delete(key); }
      },
    };
  }

  /** Resolve lexical stems through the admitted root; never canonicalize a child parent as new authority. */
  private async knownSource(sessionFile: string): Promise<Source | null> {
    if (!isAbsolute(sessionFile) || !sessionFile.endsWith(".jsonl")) return null;
    const file = resolve(sessionFile);
    for (const admitted of this.admitted.values()) {
      const alias = join(canonicalPath(dirname(admitted.artifacts)), basename(admitted.artifacts));
      const base = isWithin(admitted.artifacts, file) ? admitted.artifacts : isWithin(alias, file) ? alias : null;
      if (!base) continue;
      const parts = relative(base, file).split(sep);
      const stem = parts.pop()!.slice(0, -6);
      try {
        const source = await this.source(admitted, [...parts, stem]);
        if (source.header) return source;
        await source.close();
      } catch { return null; }
    }
    return null;
  }

  /** Keeps journal/ancestor descriptors and identity validation alive until linked-file delivery finishes. */
  async localSession(sessionFile: string): Promise<SubagentLocalFileLease | null> {
    const source = await this.knownSource(sessionFile);
    if (!source) return null;
    return {
      root: join(source.path.slice(0, -6), "local"),
      workspaceRoot: source.workspaceRoot,
      open: async (path) => {
        const artifacts = await source.directory.directory(basename(source.path, ".jsonl"));
        let local: SecureDirectory | undefined;
        try {
          local = await artifacts.directory("local");
          return await openSecureFileAt(local, path);
        } finally { await local?.close(); await artifacts.close(); }
      },
      validate: source.validate,
      close: source.close,
    };
  }

  /** Coalesces timer ticks and explicit reconciliation into one read per source. */
  async refresh(): Promise<void> { await Promise.all([...this.owners.values()].map((owner) => this.refreshOwner(owner))); }
  private refreshOwner(owner: Owner): Promise<void> {
    if (owner.inFlight) return owner.inFlight;
    owner.inFlight = this.reconcile(owner).finally(() => { owner.inFlight = null; });
    return owner.inFlight;
  }

  private async reconcile(owner: Owner): Promise<void> {
    try {
      const matching = this.roster(owner.admitted).find((row) => JSON.stringify(row.path) === JSON.stringify(owner.target.agentPath));
      let source: Source;
      try { source = await this.source(owner.admitted, owner.target.agentPath); }
      catch (error) {
        if (failure(error).code !== "not-found" || !matching || owner.snapshot?.availability === "ready") throw error;
        this.publish(owner, { ns: "omp.subagent-transcript", target: owner.target, logicalSessionId: null, sessionFile: null, runState: matching.agent.runState, availability: "pending", transcript: [], truncatedBefore: 0, updateGranularity: "persisted-message" });
        return;
      }
      try {
        const info = source.info;
        if (info.size > ARCHIVE_FILE_MAX_BYTES) throw new SubagentTranscriptError("source-too-large");
        if (!source.header) {
          if (!matching || owner.snapshot?.availability === "ready") throw new SubagentTranscriptError("corrupt-source");
          await source.validate();
          this.publish(owner, { ns: "omp.subagent-transcript", target: owner.target, logicalSessionId: null, sessionFile: source.path, runState: matching.agent.runState, availability: "pending", transcript: [], truncatedBefore: 0, updateGranularity: "persisted-message" });
          return;
        }
        const old = owner.info;
        let append = old !== null && owner.journal !== null && sameFile(old, info) && info.size > old.size;
        let unchanged = old !== null && sameFile(old, info) && info.size === old.size && info.mtimeMs === old.mtimeMs && info.ctimeMs === old.ctimeMs;
        if (append || unchanged) {
          for (const sample of owner.samples) {
            if (!(await readBytes(source.file, sample.offset, sample.bytes.length)).equals(sample.bytes)) { append = false; unchanged = false; break; }
          }
        }
        if (!unchanged) {
          const journal = append ? owner.journal! : new SessionJournal();
          const start = append ? old!.size : 0;
          const bytes = await readBytes(source.file, start, info.size - start);
          if (bytes.length !== info.size - start) throw new SubagentTranscriptError("read-failed");
          journal.append(bytes);
          // Header admission and every pinned parent belong to the same stable version interval.
          if (!journal.header || JSON.stringify(journal.header) !== JSON.stringify(source.header)) throw new SubagentTranscriptError("read-failed");
          const samples: Sample[] = [];
          for (const offset of new Set([0, Math.max(0, Math.floor(info.size / 2) - SENTINEL_BYTES / 2), Math.max(0, info.size - SENTINEL_BYTES)])) samples.push({ offset, bytes: await readBytes(source.file, offset, Math.min(SENTINEL_BYTES, info.size - offset)) });
          owner.journal = journal;
          owner.info = info;
          owner.samples = samples;
        }
        await source.validate();
        const header = owner.journal?.header;
        if (!header || JSON.stringify(header) !== JSON.stringify(source.header)) throw new SubagentTranscriptError("read-failed");
        const projected = unchanged && owner.snapshot?.availability === "ready" ? { transcript: owner.snapshot.transcript, truncatedBefore: owner.snapshot.truncatedBefore } : projectSessionDisplay(owner.journal!.display(), owner.journal!.toolStarts());
        this.publish(owner, { ns: "omp.subagent-transcript", target: owner.target, logicalSessionId: header.id, sessionFile: source.path, runState: matching?.agent.logicalSessionId === header.id ? matching.agent.runState : "unknown", availability: "ready", ...projected, updateGranularity: "persisted-message" });
      } finally { await source.close(); }
    } catch (error) {
      const problem = failure(error);
      owner.journal = null;
      owner.info = null;
      owner.samples = [];
      const status: Status = { ns: "omp.subagent-transcript-status", state: problem.code === "corrupt-source" ? "incomplete" : "unavailable", code: problem.code, detail: problem.message };
      const key = JSON.stringify(status);
      owner.status = status;
      if (owner.lastEmission !== key) { owner.lastEmission = key; for (const sink of owner.sinks) sink.status(status); }
    }
  }

  private publish(owner: Owner, snapshot: Snapshot): void {
    const key = JSON.stringify(snapshot);
    owner.snapshot = snapshot;
    owner.status = null;
    if (owner.lastEmission !== key) { owner.lastEmission = key; for (const sink of owner.sinks) sink.snapshot(snapshot); }
  }

  dispose(): void {
    for (const owner of this.owners.values()) { clearInterval(owner.timer); owner.sinks.clear(); }
    this.owners.clear();
    this.admitted.clear();
  }
}
