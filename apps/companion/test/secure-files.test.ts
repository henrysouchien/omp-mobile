import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSecureDirectory, openSecureFile, openSecureFileAt } from "../src/secure-files";

let dir: string;
beforeEach(() => { dir = realpathSync(mkdtempSync("/tmp/ompm-secure-files-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

test("secure regular files retain descriptor identity and close idempotently", async () => {
  const path = join(dir, "source.txt");
  writeFileSync(path, "admitted");
  const expected = statSync(path);
  const file = await openSecureFile(path, expected);
  try {
    expect((await file.stat()).ino).toBe(expected.ino);
    const bytes = new Uint8Array(expected.size);
    expect((await file.read(bytes, 0, bytes.length, 0)).bytesRead).toBe(bytes.length);
    expect(Buffer.from(bytes).toString()).toBe("admitted");
  } finally { await file.close(); }
  await file.close();
  await expect(file.stat()).rejects.toMatchObject({ code: "EBADF" });
});

test("pinned directory opens cannot be redirected by replacing its ancestor pathname", async () => {
  const path = join(dir, "admitted");
  const held = join(dir, "held");
  const outside = join(dir, "outside");
  mkdirSync(path); mkdirSync(outside);
  writeFileSync(join(path, "source.txt"), "original admitted inode");
  writeFileSync(join(outside, "source.txt"), "not admitted by this directory");
  const directory = await openSecureDirectory(path);
  try {
    renameSync(path, held);
    symlinkSync(outside, path);
    const file = await directory.file("source.txt");
    try {
      const bytes = new Uint8Array((await file.stat()).size);
      await file.read(bytes, 0, bytes.length, 0);
      expect(Buffer.from(bytes).toString()).toBe("original admitted inode");
    } finally { await file.close(); }
    await expect(openSecureFile(join(path, "source.txt"))).rejects.toBeDefined();
  } finally { await directory.close(); }
});

test("expected leaf identity rejects a replacement regular file before returning its descriptor", async () => {
  const path = join(dir, "source.txt");
  writeFileSync(path, "first");
  const expected = statSync(path);
  renameSync(path, join(dir, "previous.txt"));
  writeFileSync(path, "second");
  await expect(openSecureFile(path, expected)).rejects.toMatchObject({ code: "ESTALE" });
});

test("relative secure opens close their own intermediates but preserve the admitted caller directory", async () => {
  mkdirSync(join(dir, "docs", "nested"), { recursive: true });
  writeFileSync(join(dir, "docs", "nested", "notes.txt"), "nested");
  const directory = await openSecureDirectory(dir);
  try {
    const file = await openSecureFileAt(directory, "docs/nested/notes.txt");
    try {
      const bytes = new Uint8Array(6);
      await file.read(bytes, 0, bytes.length, 0);
      expect(Buffer.from(bytes).toString()).toBe("nested");
    } finally { await file.close(); }
    expect((await directory.stat()).isDirectory()).toBe(true);
    for (const path of ["../outside", "docs/../outside", "/absolute", "docs//notes"]) await expect(openSecureFileAt(directory, path)).rejects.toBeDefined();
  } finally { await directory.close(); }
});

test("secure opens reject symlink leaves, FIFOs, directories, invalid paths and components", async () => {
  const path = join(dir, "source.txt");
  writeFileSync(path, "regular");
  symlinkSync(path, join(dir, "alias.txt"));
  await expect(openSecureFile(join(dir, "alias.txt"))).rejects.toBeDefined();
  await expect(openSecureFile(dir)).rejects.toBeDefined();
  await expect(openSecureFile("relative.txt")).rejects.toMatchObject({ code: "EINVAL" });
  await expect(openSecureFile(`${path}\0suffix`)).rejects.toMatchObject({ code: "EINVAL" });
  const fifo = join(dir, "fifo");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  await expect(openSecureFile(fifo)).rejects.toBeDefined();
  unlinkSync(fifo);
  const directory = await openSecureDirectory(dir);
  try {
    for (const component of ["", ".", "..", "a/b", "a\\b", "nul\0part"]) await expect(directory.file(component)).rejects.toMatchObject({ code: "EINVAL" });
  } finally { await directory.close(); }
});
