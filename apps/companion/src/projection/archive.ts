import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { openSecureFile, sameFileVersion } from "../secure-files";
import { isRecord, type OmpMessage } from "./raw";

/** The same bound applies to root history and observed child journals. */
export const ARCHIVE_FILE_MAX_BYTES = 64 * 1024 * 1024;
export type SessionReadCode = "corrupt-source" | "source-too-large" | "read-failed";
export class SessionReadError extends Error {
  constructor(readonly code: SessionReadCode) {
    super(code === "corrupt-source" ? "the session journal is incomplete or corrupt" : code === "source-too-large" ? "the session journal exceeds the 64 MiB read limit" : "the session journal could not be read");
  }
}

export interface BranchMessage {
  message: OmpMessage;
  /** Displayed by OMP but omitted from its rebuilt model context. */
  displayOnly: boolean;
}
export interface SessionDisplay {
  archived: OmpMessage[];
  branch: BranchMessage[];
}
export interface SessionJournalHeader {
  id: string;
  cwd: string;
  parentSession?: string;
}

/** Incremental JSONL parser: incomplete final bytes (including split UTF-8) never become journal truth. */
export class SessionJournal {
  header: SessionJournalHeader | null = null;
  private tail = Buffer.alloc(0);
  private readonly entries: Record<string, unknown>[] = [];
  private readonly byId = new Map<string, Record<string, unknown>>();

  get incomplete(): boolean { return this.tail.length > 0; }

  append(bytes: Uint8Array): void {
    const data = this.tail.length ? Buffer.concat([this.tail, bytes]) : Buffer.from(bytes);
    let start = 0;
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      let line: string;
      try { line = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(start, end)); }
      catch { throw new SessionReadError("corrupt-source"); }
      start = end + 1;
      if (!line.trim()) continue;
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { throw new SessionReadError("corrupt-source"); }
      if (!isRecord(entry) || typeof entry.type !== "string") throw new SessionReadError("corrupt-source");
      if (entry.type === "title") continue; // OMP's fixed-width title slot precedes the header.
      if (entry.type === "session") {
        if (this.header || this.entries.length || typeof entry.id !== "string" || !entry.id || typeof entry.cwd !== "string" || !entry.cwd || (entry.parentSession !== undefined && typeof entry.parentSession !== "string")) throw new SessionReadError("corrupt-source");
        this.header = { id: entry.id, cwd: entry.cwd, ...(typeof entry.parentSession === "string" ? { parentSession: entry.parentSession } : {}) };
        continue;
      }
      if (!this.header || typeof entry.id !== "string" || !entry.id || this.byId.has(entry.id) || (entry.parentId !== undefined && entry.parentId !== null && typeof entry.parentId !== "string") || (entry.activeLeafId !== undefined && entry.activeLeafId !== null && typeof entry.activeLeafId !== "string")) throw new SessionReadError("corrupt-source");
      if (entry.type === "message" && (!isRecord(entry.message) || typeof entry.message.role !== "string")) throw new SessionReadError("corrupt-source");
      this.entries.push(entry);
      this.byId.set(entry.id, entry);
    }
    this.tail = Buffer.from(data.subarray(start));
  }

  private path(): Record<string, unknown>[] {
    const last = this.entries.at(-1);
    let leafId = last ? (last.activeLeafId === undefined ? last.id : last.activeLeafId) : null;
    if (typeof leafId === "string" && !this.byId.has(leafId)) {
      leafId = null;
      for (let index = this.entries.length - 1; index >= 0; index--) {
        const entry = this.entries[index]!;
        if (entry.activeLeafId === undefined || entry.activeLeafId === entry.id) {
          leafId = entry.id ?? null;
          break;
        }
      }
    }
    const path: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (let current = typeof leafId === "string" ? this.byId.get(leafId) : undefined; current; ) {
      const id = current.id as string;
      if (seen.has(id)) throw new SessionReadError("corrupt-source");
      seen.add(id);
      path.push(current);
      if (typeof current.parentId !== "string") break;
      const parent = this.byId.get(current.parentId);
      if (!parent) throw new SessionReadError("corrupt-source");
      current = parent;
    }
    return path.reverse();
  }

  display(): SessionDisplay {
    if (!this.header) throw new SessionReadError("corrupt-source");
    const path = this.path();
    let compactionIndex = path.length - 1;
    while (compactionIndex >= 0 && path[compactionIndex]!.type !== "compaction") compactionIndex--;
    let contextStart = 0;
    const archived: OmpMessage[] = [];
    if (compactionIndex >= 0) {
      const compaction = path[compactionIndex]!;
      const firstKept = path.findIndex((entry, i) => i < compactionIndex && entry.id === compaction.firstKeptEntryId);
      contextStart = firstKept >= 0 ? firstKept : compactionIndex + 1;
      archived.push(...path.slice(0, firstKept >= 0 ? firstKept : compactionIndex).flatMap(displayMessage));
    }
    const branch: BranchMessage[] = [];
    for (const entry of path.slice(contextStart)) {
      const message = isRecord(entry.message) ? entry.message : undefined;
      const displayOnly = (entry.type === "message" && message?.role === "assistant" && (message.retryRecovery !== undefined || isEmptyErrorTurn(message))) || (entry.type === "custom_message" && (entry.customType === "prewalk-plan" || entry.customType === "vibe-mode-context"));
      for (const shown of displayMessage(entry)) branch.push({ message: shown, displayOnly });
    }
    return { archived, branch };
  }

  /** Durable tool-start markers refine pending calls only; they never invent output or orphan calls. */
  toolStarts(): { toolCallId: string; toolName?: unknown }[] {
    return this.path().flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== "tool_execution_start" || !isRecord(entry.data) || typeof entry.data.toolCallId !== "string") return [];
      return [{ toolCallId: entry.data.toolCallId, toolName: entry.data.toolName }];
    });
  }
}

/** Explicit diagnostics: callers must not turn unreadable/oversized sources into empty saved history. */
export async function readSessionDisplay(sessionFile: string): Promise<SessionDisplay> {
  try {
    const file = await openSecureFile(join(await realpath(dirname(sessionFile)), basename(sessionFile)));
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new SessionReadError("read-failed");
      if (info.size > ARCHIVE_FILE_MAX_BYTES) throw new SessionReadError("source-too-large");
      const journal = new SessionJournal();
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== info.size || !sameFileVersion(info, await file.stat())) throw new SessionReadError("read-failed");
      journal.append(bytes);
      return journal.display();
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof SessionReadError) throw error;
    throw new SessionReadError("read-failed");
  }
}

function isEmptyErrorTurn(message: Record<string, unknown>): boolean {
  if (message.stopReason !== "error") return false;
  const content = Array.isArray(message.content) ? message.content : [];
  return !content.some((block) => {
    if (!isRecord(block)) return false;
    if (block.type === "text") return typeof block.text === "string" && block.text.trim() !== "";
    if (block.type === "thinking") return (typeof block.thinking === "string" && block.thinking.trim() !== "") || (typeof block.thinkingSignature === "string" && block.thinkingSignature.trim() !== "");
    if (block.type === "redactedThinking") return typeof block.data === "string" && block.data.trim() !== "";
    return block.type !== "fallback";
  });
}

/** OMP display conversion, shared by main history and file observations. */
function displayMessage(entry: Record<string, unknown>): OmpMessage[] {
  const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : undefined;
  switch (entry.type) {
    case "message":
      return isRecord(entry.message) && typeof entry.message.role === "string" ? [entry.message as OmpMessage] : [];
    case "custom_message":
      return [{ role: "custom", customType: entry.customType, content: entry.content, display: entry.display, details: entry.details, attribution: entry.attribution, timestamp }];
    case "branch_summary":
      return entry.summary ? [{ role: "branchSummary", summary: entry.summary, fromId: entry.fromId, timestamp }] : [];
    case "compaction":
      return [{ role: "compactionSummary", summary: entry.summary, shortSummary: entry.shortSummary, tokensBefore: entry.tokensBefore, tokensAfter: entry.tokensAfter, method: entry.method, warning: entry.warning, timestamp }];
    default:
      return [];
  }
}
