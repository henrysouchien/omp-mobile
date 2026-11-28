import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FILE_READ_PATH_MAX, FILE_READ_TEXT_MAX, type FileReadResponse, type FileRefusalReason } from "@omp-mobile/contracts";
import { canonicalPath } from "./config";
import { openSecureFile, sameFileVersion, type SecureFile } from "./secure-files";

export type FileReadErrorCode = "not-found" | "forbidden" | "invalid-request";

export class FileReadError extends Error {
  constructor(
    readonly code: FileReadErrorCode,
    detail: string,
    /** Why a `forbidden` read was refused (`HttpError.error.reason`); the phone words it. */
    readonly reason: FileRefusalReason | null = null,
    /** What the request log records; defaults to `code`. Never carries the path. */
    readonly outcome: string = code,
  ) {
    super(detail);
  }
}

export interface ReadWorkspaceFileOptions {
  /** Workspace roots a request may name as `root` (configured projects and live host cwds). */
  roots: readonly string[];
  /** Base for relative paths; must be one of `roots`. */
  root: string;
  /** As authored: relative to `root`, `~/…`, absolute, or `local://…` (needs `session`). */
  path: string;
  /** The home directory: any file under it is readable, as is any file under a root. */
  home: string;
  /** OMP session file (`….jsonl`) whose artifacts hold `local://` files. */
  session?: string | null;
  /**
   * Whether `session` is one the companion knows (a live host's, or a saved session of a root). A known session's
   * `local/` directory is readable wherever OMP keeps its sessions (`--session-dir` / `sessionsDir` may be outside
   * home and the roots); an unknown one's only inside them.
   */
  isKnownSession?: (sessionFile: string) => boolean;
  /** Resolver-owned child context. Its physical root and descriptor lease must not be recanonicalized. */
  localContext?: FileLocalContext;
}

export interface FileLocalContext {
  root: string;
  /** Exact physical workspace cwd captured by the admitted root, not the child journal's cwd. */
  readonly workspaceRoot: string;
  open(relativePath: string): Promise<SecureFile>;
  validate(): Promise<void>;
}

/** Bytes checked for a NUL (OMP's binary sniff, `packages/utils/src/binary.ts`). */
const SNIFF_BYTES = 8192;
const REVISION_HEX = 16;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const LOCAL_SCHEME = "local://";

/** Whether `path` is `base` or below it on a segment boundary. Both are absolute and resolved. */
export function isWithin(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

/** Home-relative files and directories that hold credentials; nothing at or below them is served. */
const SENSITIVE_HOME_PATHS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".config/gh",
  ".config/gcloud",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".omp-mobile",
  "Library/Keychains",
];

/**
 * OMP's per-user roots: `~/.omp` (named profiles nest under `profiles/<name>/`) and the XDG data/state/cache defaults
 * OMP moves to after `omp config init-xdg` (`DirResolver`, reference `packages/utils/src/dirs.ts`). Session transcripts
 * and artifacts under them stay readable; only the credential files in `OMP_SECRET_FILE` are refused.
 */
const OMP_HOME_ROOTS = [".omp", ".local/share/omp", ".local/state/omp", ".cache/omp"];

/**
 * OMP files that hold provider keys and tokens (reference `packages/utils/src/dirs.ts`): `agent.db` is the auth store
 * (`getAgentDbPath`, with its SQLite sidecars); `auth*` covers `auth.json`-style stores and
 * `cache/auth-broker-snapshot.enc`; `config.yml`/`config.yaml`/`settings.json` persist credential settings
 * (`auth.broker.token`, image-host keys); `models.yml` carries custom-provider `apiKey`s; `mcp.json` carries MCP auth.
 */
const OMP_SECRET_FILE = /^(?:agent\.db(?:-wal|-shm|-journal)?|auth.*|config\.ya?ml|settings\.json|models\.(?:ya?ml|json)|mcp\.json)$/;

/**
 * Secret-bearing basenames anywhere: ssh private keys (`id_*` with no extension; `.pub` and source files like
 * `id_map.ts` stay readable), key/cert bundles, keychains, and `.env`/`.env.*` except the conventional templates.
 */
const SENSITIVE_NAME = /^(?:id_[^.]+|.*\.(?:pem|key|p12|pfx)|.*\.keychain.*|\.env|\.env\.(?!(?:example|sample|template|dist)$).+)$/;

/** The lexical path and, when it exists, its realpath (so a `~/.ssh` that is itself a symlink is still covered). */
async function bothForms(path: string): Promise<string[]> {
  try {
    const real = await realpath(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/**
 * Whether `rel` (relative to an OMP root) sits inside a sessions directory: `agent/sessions` (or XDG's flattened
 * `sessions`, `profiles/<name>/sessions`). Matching the parent keeps a profile named `sessions` from exempting itself.
 */
function inOmpSessions(rel: string): boolean {
  const dirs = rel.split(sep).slice(0, -1);
  for (let i = 0; i < dirs.length; i++) {
    if (dirs[i] === "sessions" && (i === 0 || dirs[i - 1] === "agent" || (i === 2 && dirs[0] === "profiles"))) return true;
  }
  return false;
}

/** The credential denylist for one home directory, with its home-relative locations resolved once. */
export interface SensitivePaths {
  /**
   * Whether `path` (absolute; callers check it both as written and with symlinks followed) is a credential location
   * that must never be served, whatever the root.
   */
  matches(path: string): boolean;
  /** Whether everything at or below directory `path` is a credential location (a walk need not enter it). */
  coversTree(path: string): boolean;
}

export async function sensitivePaths(home: string): Promise<SensitivePaths> {
  const [denied, ompRoots] = await Promise.all([
    Promise.all(SENSITIVE_HOME_PATHS.map((p) => bothForms(join(home, p)))).then((forms) => forms.flat()),
    Promise.all(OMP_HOME_ROOTS.map((p) => bothForms(join(home, p)))).then((forms) => forms.flat()),
  ]);
  const coversTree = (path: string) => denied.some((base) => isWithin(base, path));
  return {
    coversTree,
    matches(path) {
      if (SENSITIVE_NAME.test(basename(path).toLowerCase()) || coversTree(path)) return true;
      if (!OMP_SECRET_FILE.test(basename(path))) return false;
      return ompRoots.some((base) => isWithin(base, path) && !inOmpSessions(relative(base, path)));
    },
  };
}

/**
 * A path that does not resolve, with symlinks followed as far as it exists: its deepest existing ancestor's canonical
 * realpath plus the remaining segments (`proj/link-to-ssh/absent` → `~/.ssh/absent`).
 */
async function resolveMissing(path: string): Promise<string> {
  const rest: string[] = [];
  let current = resolve(path);
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    rest.unshift(basename(current));
    current = parent;
    try {
      return join(await realpath(current), ...rest);
    } catch {
      // Keep climbing.
    }
  }
}

/**
 * `local://X` → `<sessionFile minus .jsonl>/local/X`: OMP's artifacts dir is the session file without `.jsonl`
 * (`artifactsDirectoryFor`, coding-agent `src/session/session-manager.ts:127-130`) and `local://` lives in its `local/`
 * subdirectory (`resolveLocalRoot`, `src/internal-urls/local-protocol.ts:237-245`). Returns the target and the
 * directory it must stay inside.
 */
function resolveLocal(path: string, session: string | null | undefined): { target: string; within: string } {
  if (!session) throw new FileReadError("invalid-request", "local:// files are session artifacts; pass the session file to resolve them");
  if (!session.startsWith("/") || !session.endsWith(".jsonl")) throw new FileReadError("invalid-request", "session must be an absolute .jsonl session file");
  let name: string;
  try {
    name = decodeURIComponent(path.slice(LOCAL_SCHEME.length).replaceAll("\\", "/")).replace(/^\/+/, "");
  } catch {
    throw new FileReadError("invalid-request", "invalid URL encoding in local:// path");
  }
  if (!name) throw new FileReadError("invalid-request", "local:// path names no file");
  const within = join(resolve(session.slice(0, -".jsonl".length)), "local");
  return { target: resolve(within, name), within };
}

/** Where `path` points before symlinks are followed, plus the directory a `local://` file must stay inside. */
function resolveTarget(opts: ReadWorkspaceFileOptions): { target: string; within: string | null } {
  const { path, root, home } = opts;
  if (path.startsWith(LOCAL_SCHEME)) return resolveLocal(path, opts.session);
  if (SCHEME.test(path)) throw new FileReadError("invalid-request", `${path.slice(0, path.indexOf("://") + 3)} URLs are not files; only paths and local:// can be read`);
  if (path === "~" || path.startsWith("~/")) return { target: join(home, path.slice(1)), within: null };
  return { target: resolve(root, path), within: null };
}

/** The UTF-8 sequence boundary at or before `end` (never splits a multi-byte character). */
function utf8Boundary(bytes: Uint8Array, end: number): number {
  let cut = end;
  // Step back over continuation bytes to the lead byte, then drop it if its sequence does not fit before `end`.
  while (cut > 0 && (bytes[cut - 1]! & 0xc0) === 0x80) cut--;
  if (cut === 0) return end;
  const lead = bytes[cut - 1]!;
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return cut - 1 + length <= end ? end : cut - 1;
}

/**
 * Reads one workspace file for a paired device. The request `root` must be an allowed root; the file's realpath must
 * sit under the home directory, an allowed root or (for `local://`) a known session's `local/` directory, so a
 * symlink pointing elsewhere is refused. Credential locations (`isSensitive`) are refused under any root, on the path
 * as written and as resolved, before anything reveals whether the file exists. Text is capped at
 * `FILE_READ_TEXT_MAX`, cut at the last newline; binary files (NUL in the first 8 KiB, or not UTF-8) carry no content.
 */
export async function readWorkspaceFile(opts: ReadWorkspaceFileOptions): Promise<FileReadResponse> {
  if (!opts.root.startsWith("/")) throw new FileReadError("invalid-request", "root must be an absolute path");
  if (!opts.path) throw new FileReadError("invalid-request", "path is required");
  if (opts.path.length > FILE_READ_PATH_MAX) throw new FileReadError("invalid-request", `path is longer than ${FILE_READ_PATH_MAX} characters`);

  const { target, within } = resolveTarget(opts);
  const localContext = within ? opts.localContext : undefined;
  const roots = await Promise.all(opts.roots.map(async (root) => ({ root, canonical: canonicalPath(root), physical: await realpath(root).catch(() => resolveMissing(root)) })));
  const requestRoot = canonicalPath(opts.root);
  const exactLeasedRoot = localContext && (resolve(opts.root) === localContext.workspaceRoot || await realpath(opts.root).catch(() => null) === localContext.workspaceRoot);
  if (!roots.some((root) => root.canonical === requestRoot) && !exactLeasedRoot) {
    throw new FileReadError("forbidden", "root is not a configured project, live host directory or captured subagent root", "unknown-root");
  }
  if (exactLeasedRoot && !roots.some((root) => root.physical === localContext.workspaceRoot)) {
    roots.push({ root: opts.root, canonical: requestRoot, physical: localContext.workspaceRoot });
  }
  const home = canonicalPath(opts.home);
  const physicalHome = await realpath(opts.home).catch(() => resolveMissing(opts.home));
  // Only a root session's parent may be canonicalized here. Children supply a resolver-owned pinned lease.
  const localBoundary = localContext?.root ?? (within && opts.session
    ? join(await realpath(dirname(opts.session)).catch(() => resolveMissing(dirname(opts.session!))), basename(opts.session, ".jsonl"), "local")
    : null);
  const sessionRoot = localContext ? localBoundary : localBoundary && opts.session && opts.isKnownSession?.(opts.session) ? localBoundary : null;
  const allowed = [physicalHome, ...roots.map((root) => root.physical), ...(sessionRoot ? [sessionRoot] : [])];
  const [outside, outsideReason]: [string, FileRefusalReason] =
    within && !sessionRoot
      ? ["outside the home directory and the workspace roots, and the session is not a live or saved OMP session", "local-without-session"]
      : ["outside the home directory and the workspace roots", "outside-roots"];

  let physical: string | null = null;
  let failure: unknown;
  try {
    physical = localContext ? resolve(localContext.root, relative(within!, target)) : await realpath(target);
  } catch (error) { failure = error; }
  const resolved = physical ?? await resolveMissing(target);
  const sensitive = await sensitivePaths(home);
  if (sensitive.matches(target) || sensitive.matches(resolved)) {
    throw new FileReadError("forbidden", "sensitive path", "sensitive", "forbidden-sensitive");
  }
  if (!allowed.some((base) => isWithin(base, resolved))) throw new FileReadError("forbidden", outside, outsideReason);
  if (localBoundary && !isWithin(localBoundary, resolved)) throw new FileReadError("forbidden", "outside the session's local:// directory", "outside-roots");
  if (physical === null) {
    const code = (failure as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new FileReadError("not-found", "no such file");
    if (code === "EACCES" || code === "EPERM") throw new FileReadError("forbidden", "permission denied", "permission-denied");
    throw failure;
  }

  let handle: SecureFile | null = null;
  let admitted: Stats;
  try {
    if (localContext) {
      handle = await localContext.open(relative(localContext.root, physical));
      admitted = await handle.stat();
    } else {
      admitted = await stat(physical);
      if (admitted.isDirectory()) throw new FileReadError("invalid-request", "path is a directory");
      if (!admitted.isFile()) throw new FileReadError("invalid-request", "path is not a regular file");
      handle = await openSecureFile(physical, admitted);
    }
  } catch (error) {
    await handle?.close();
    if (error instanceof FileReadError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new FileReadError("not-found", "no such file");
    if (code === "EACCES" || code === "EPERM") throw new FileReadError("forbidden", "permission denied", "permission-denied");
    if (code === "EISDIR" || code === "EINVAL") throw new FileReadError("invalid-request", "path is not a regular file");
    throw new FileReadError("forbidden", "the file changed during admission or contains a symlink", "outside-roots");
  }
  const size = admitted.size;
  const readLength = Math.min(size, FILE_READ_TEXT_MAX);
  const bytes = new Uint8Array(readLength);
  let read = 0;
  try {
    if (!sameFileVersion(admitted, await handle.stat())) throw new FileReadError("invalid-request", "the file changed while it was being read");
    while (read < readLength) {
      const { bytesRead } = await handle.read(bytes, read, readLength - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read !== readLength || !sameFileVersion(admitted, await handle.stat())) throw new FileReadError("invalid-request", "the file changed while it was being read");
    try { await localContext?.validate(); }
    catch { throw new FileReadError("forbidden", "the session context changed while the file was being read", "outside-roots"); }
  } finally { await handle.close(); }
  const head = bytes.subarray(0, read);
  const revision = createHash("sha256").update(`${size}:`).update(head).digest("hex").slice(0, REVISION_HEX);

  let content: FileReadResponse["content"] = { kind: "binary" };
  if (!head.subarray(0, SNIFF_BYTES).includes(0)) {
    const truncated = size > read;
    let end = read;
    if (truncated) {
      const newline = head.lastIndexOf(0x0a);
      end = newline >= 0 ? newline + 1 : utf8Boundary(head, read);
    }
    try { content = { kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, end)), truncated }; }
    catch { content = { kind: "binary" }; }
  }
  // OMP's /tmp spelling is presentation only; all authorization and descriptor I/O used physical paths above.
  const real = localContext ? physical : canonicalPath(physical);
  const requested = roots.find((root) => root.canonical === requestRoot)!;
  const matched = isWithin(requested.physical, physical)
    ? requested
    : roots.filter((root) => isWithin(root.physical, physical)).sort((a, b) => b.physical.length - a.physical.length)[0];
  const relativePath = matched ? relative(matched.physical, physical) : "";
  return {
    path: relativePath || real, absolutePath: real, root: matched?.root ?? null,
    size, modifiedAt: admitted.mtime.toISOString(), revision, content,
  };
}
