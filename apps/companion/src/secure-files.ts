import { dlopen, FFIType, ptr, read as nativeRead } from "bun:ffi";
import { close, constants, fstat, read, type Stats } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { getSystemErrorName } from "node:util";

const libcPath = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
// Node omits O_CLOEXEC from its public fs constants; keep descriptors private across spawned processes.
const CLOSE_ON_EXEC = process.platform === "darwin" ? 0x1000000 : 0x80000;
const libc = dlopen(libcPath, {
  openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
});
const errnoLibrary = process.platform === "darwin"
  ? dlopen(libcPath, { __error: { args: [], returns: FFIType.ptr } })
  : dlopen(libcPath, { __errno_location: { args: [], returns: FFIType.ptr } });

function nativeOpenAt(directory: number, name: string, flags: number): number {
  if (name.includes("\0")) throw Object.assign(new Error("invalid filesystem component"), { code: "EINVAL" });
  const bytes = Buffer.from(`${name}\0`);
  const fd = libc.symbols.openat(directory, ptr(bytes), flags | CLOSE_ON_EXEC);
  if (fd >= 0) return fd;
  const pointer = "__error" in errnoLibrary.symbols ? errnoLibrary.symbols.__error() : errnoLibrary.symbols.__errno_location();
  if (pointer === null) throw Object.assign(new Error("filesystem open failed"), { code: "EIO" });
  const errno = nativeRead.i32(pointer);
  throw Object.assign(new Error("filesystem open failed"), { code: getSystemErrorName(-errno), errno: -errno });
}

/** Descriptor identity/version checks shared by file reads and journal snapshots. */
export function sameFileIdentity(a: Stats, b: Stats): boolean { return a.dev === b.dev && a.ino === b.ino; }
export function sameFileVersion(a: Stats, b: Stats): boolean {
  return sameFileIdentity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Numeric descriptors are never reopened through a pathname. All I/O after admission uses this owner. */
export class SecureFile {
  private closed = false;
  constructor(readonly fd: number) {}

  stat(): Promise<Stats> {
    const result = Promise.withResolvers<Stats>();
    fstat(this.fd, (error, info) => error ? result.reject(error) : result.resolve(info));
    return result.promise;
  }

  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }> {
    const result = Promise.withResolvers<{ bytesRead: number }>();
    read(this.fd, buffer, offset, length, position, (error, bytesRead) => error ? result.reject(error) : result.resolve({ bytesRead }));
    return result.promise;
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    const result = Promise.withResolvers<void>();
    close(this.fd, (error) => error ? result.reject(error) : result.resolve());
    return result.promise;
  }
}

/** A pinned directory: every relative open rejects aliases rather than following them. */
export class SecureDirectory extends SecureFile {
  private async component(name: string, directory: boolean): Promise<SecureFile> {
    if (!name || name === "." || name === ".." || /[\0/\\]/.test(name)) throw Object.assign(new Error("invalid filesystem component"), { code: "EINVAL" });
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0);
    const fd = nativeOpenAt(this.fd, name, flags);
    const file = directory ? new SecureDirectory(fd) : new SecureFile(fd);
    try {
      const info = await file.stat();
      if (directory ? !info.isDirectory() : !info.isFile()) throw Object.assign(new Error("not a regular filesystem source"), { code: info.isDirectory() ? "EISDIR" : "EINVAL" });
      return file;
    } catch (error) { await file.close(); throw error; }
  }

  async directory(name: string): Promise<SecureDirectory> {
    return await this.component(name, true) as SecureDirectory;
  }

  async file(name: string, expected?: Stats): Promise<SecureFile> {
    const file = await this.component(name, false);
    try {
      if (expected && !sameFileIdentity(expected, await file.stat())) throw Object.assign(new Error("filesystem source changed during admission"), { code: "ESTALE" });
      return file;
    } catch (error) { await file.close(); throw error; }
  }
}

/** Walk a physical absolute path from '/', anchoring each component with openat. No symlink is traversed. */
export async function openSecureDirectory(path: string): Promise<SecureDirectory> {
  if (!isAbsolute(path) || path.includes("\0")) throw Object.assign(new Error("invalid filesystem path"), { code: "EINVAL" });
  let directory = new SecureDirectory(nativeOpenAt(-1, "/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    for (const component of path.split(sep).filter(Boolean)) {
      const next = await directory.directory(component);
      await directory.close();
      directory = next;
    }
    return directory;
  } catch (error) { await directory.close(); throw error; }
}

export async function openSecureFile(path: string, expected?: Stats): Promise<SecureFile> {
  if (!isAbsolute(path) || path.includes("\0")) throw Object.assign(new Error("invalid filesystem path"), { code: "EINVAL" });
  const index = path.lastIndexOf(sep);
  const directory = await openSecureDirectory(path.slice(0, index) || "/");
  try { return await directory.file(path.slice(index + 1), expected); }
  finally { await directory.close(); }
}

/** Resolve descendants beneath an already admitted directory without consulting its pathname again. */
export async function openSecureFileAt(directory: SecureDirectory, path: string): Promise<SecureFile> {
  if (isAbsolute(path) || !path || path.includes("\0")) throw Object.assign(new Error("invalid filesystem path"), { code: "EINVAL" });
  const components = path.split(sep);
  const owned: SecureDirectory[] = [];
  let current = directory;
  try {
    for (const component of components.slice(0, -1)) {
      current = await current.directory(component);
      owned.push(current);
    }
    return await current.file(components.at(-1)!);
  } finally { await Promise.all(owned.map((directory) => directory.close())); }
}
