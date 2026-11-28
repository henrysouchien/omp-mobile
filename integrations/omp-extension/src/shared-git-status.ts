import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { constants } from "node:os";
import { dlopen, read } from "bun:ffi";
import type { HostLogger } from "./log";

export interface GitStatusResult {
  ok: boolean;
  output: string;
}

interface SharedResult extends GitStatusResult {
  root: string;
  polledAt: number;
}

interface StatusLock {
  acquire(fd: number): boolean;
}

// Kernel ownership, not a PID lease: closing the fd (including process death) releases the lock.
// Never unlink these lock files: a replacement inode would allow two simultaneous owners.
const nativeLock: StatusLock | Error = (() => {
  try {
    const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
    const library = dlopen(libc, { flock: { args: ["i32", "i32"], returns: "i32" } });
    const errnoName = process.platform === "darwin" ? "__error" : "__errno_location";
    const errors = dlopen(libc, { [errnoName]: { args: [], returns: "ptr" } });
    const errnoPointer = errors.symbols[errnoName]!()!;
    return {
      acquire: (fd) => {
        if (library.symbols.flock(fd, 2 | 4) === 0) return true; // LOCK_EX | LOCK_NB
        const errno = read.i32(errnoPointer);
        if (errno === constants.errno.EWOULDBLOCK || errno === constants.errno.EINTR) return false;
        throw new Error(`shared git status flock failed (errno ${errno})`);
      },
    };
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
})();

function parseResult(text: string): SharedResult {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected shared git result object");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "ok,output,polledAt,root"
    || typeof record.root !== "string" || typeof record.polledAt !== "number" || !Number.isFinite(record.polledAt)
    || typeof record.ok !== "boolean" || typeof record.output !== "string") {
    throw new Error("invalid shared git result fields");
  }
  return { root: record.root, polledAt: record.polledAt, ok: record.ok, output: record.output };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function git(cwd: string, args: string[]): Promise<GitStatusResult> {
  try {
    const child = Bun.spawn(["git", "--no-optional-locks", "-C", cwd, ...args], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore",
    });
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { ok: exitCode === 0, output };
  } catch {
    // Preserve the bridge's existing no-git/no-repository observation.
    return { ok: false, output: "" };
  }
}

/** Shared observations for every bridge using this OMP_MOBILE_HOME, whether or not a companion is running. */
export class SharedGitStatus {
  readonly #roots = new Map<string, Promise<string | undefined>>();
  #warnedUnavailable = false;

  constructor(
    readonly home: string,
    readonly intervalMs: number,
    readonly logger: HostLogger,
    readonly lock: StatusLock | Error = nativeLock,
  ) {}

  async #root(cwd: string): Promise<string | undefined> {
    // A host's cwd string can remain the same while a directory symlink is retargeted.
    let canonicalCwd: string;
    try {
      canonicalCwd = realpathSync(cwd);
    } catch {
      return undefined;
    }
    let pending = this.#roots.get(canonicalCwd);
    if (!pending) {
      pending = git(canonicalCwd, ["rev-parse", "--show-toplevel"]).then(({ ok, output }) => ok ? realpathSync(output.replace(/\n$/, "")) : undefined);
      this.#roots.set(canonicalCwd, pending);
    }
    return pending;
  }

  #independent(cwd: string, error: unknown): Promise<GitStatusResult> {
    if (!this.#warnedUnavailable) {
      this.#warnedUnavailable = true;
      this.logger.warn("shared git status locking unavailable; polling independently", error);
    }
    return git(cwd, ["status", "--porcelain=v1", "--branch"]);
  }

  async read(cwd: string, { force = false }: { force?: boolean } = {}): Promise<GitStatusResult> {
    if (this.lock instanceof Error) return this.#independent(cwd, this.lock);
    const root = await this.#root(cwd);
    if (root === undefined) return { ok: false, output: "" };
    const directory = join(this.home, "git-status");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(root).digest("hex");
    const path = join(directory, `${key}.json`);
    let reason: { message: string; error?: unknown } | undefined;
    const cached = (): SharedResult | undefined => {
      let result: SharedResult;
      try {
        result = parseResult(readFileSync(path, "utf8"));
        if (result.root !== root) throw new Error("shared git result root mismatch");
      } catch (error) {
        if (!isMissing(error)) reason = { message: `unreadable shared git status result ${path}; recomputing`, error };
        return undefined;
      }
      const age = Date.now() - result.polledAt;
      // An expired result is every routine refresh, not a fault: only one dated in the future is logged.
      if (age < 0) {
        reason = { message: `shared git status result ${path} is dated in the future; recomputing` };
        return undefined;
      }
      if (age >= this.intervalMs) return undefined;
      return result;
    };
    const existing = cached();
    if (!force && existing) return { ok: existing.ok, output: existing.output };
    const fd = openSync(join(directory, `${key}.lock`), "a", 0o600);
    try {
      const deadline = performance.now() + this.intervalMs;
      for (;;) {
        let acquired: boolean;
        try {
          acquired = this.lock.acquire(fd);
        } catch (error) {
          return this.#independent(cwd, error);
        }
        if (acquired) break;
        // Other hosts consume the published answer rather than lining up to recompute it.
        const result = cached();
        if (!force && result) return { ok: result.ok, output: result.output };
        const remaining = deadline - performance.now();
        if (remaining <= 0) return this.#independent(cwd, new Error(`shared git status lock busy for ${this.intervalMs}ms`));
        await Bun.sleep(Math.min(20, remaining));
      }
      // A writer may have finished between the first read and acquiring the lock.
      const result = cached();
      if (!force && result) return { ok: result.ok, output: result.output };
      if (reason) this.logger.warn(reason.message, reason.error);
      const polledAt = Date.now();
      const status = await git(root, ["status", "--porcelain=v1", "--branch"]);
      const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
      try {
        writeFileSync(temporary, JSON.stringify({ root, polledAt, ...status }), { mode: 0o600 });
        renameSync(temporary, path);
      } finally {
        try { unlinkSync(temporary); } catch (error) { if (!isMissing(error)) throw error; }
      }
      return status;
    } finally {
      closeSync(fd);
    }
  }
}
