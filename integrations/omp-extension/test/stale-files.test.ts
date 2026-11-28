import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STALE_LOG_MS, removeStaleHostFiles, removeStaleHostFilesAsync } from "../src/host";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("removes only this extension's files whose owning pid is dead", async () => {
  dir = mkdtempSync(join(tmpdir(), "ompm-stale-"));
  const exited = Bun.spawn(["true"]);
  await exited.exited;
  const dead = exited.pid;
  const alive = process.pid;
  const names = [
    `${dead}-0123abcd.json`,
    `${dead}-0123abcd.sock`,
    `${dead}-0123abcd.json.tmp-ffee`,
    `${alive}-89abcdef.json`,
    `${alive}-89abcdef.sock`,
    `${dead}-notahex.json`,
    "devices.json",
  ];
  for (const name of names) writeFileSync(join(dir, name), "");

  const removed = removeStaleHostFiles(dir).sort();

  expect(removed).toEqual([`${dead}-0123abcd.json`, `${dead}-0123abcd.json.tmp-ffee`, `${dead}-0123abcd.sock`]);
  expect(readdirSync(dir).sort()).toEqual([`${alive}-89abcdef.json`, `${alive}-89abcdef.sock`, `${dead}-notahex.json`, "devices.json"].sort());
});

test("keeps bridge logs of live processes and recent crashes; removes dead ones once aged out", async () => {
  dir = mkdtempSync(join(tmpdir(), "ompm-stale-"));
  const exited = Bun.spawn(["true"]);
  await exited.exited;
  const dead = exited.pid;
  const now = Date.now();
  const old = new Date(now - STALE_LOG_MS - 60_000);
  for (const name of [`bridge-${dead}.log`, `bridge-${process.pid}.log`, "bridge-x.log"]) {
    writeFileSync(join(dir, name), "");
    utimesSync(join(dir, name), old, old);
  }

  expect(removeStaleHostFiles(dir, now - STALE_LOG_MS)).toEqual([]);
  expect(removeStaleHostFiles(dir, now)).toEqual([`bridge-${dead}.log`]);
  expect(readdirSync(dir).sort()).toEqual([`bridge-${process.pid}.log`, "bridge-x.log"]);
});

test("removeStaleHostFilesAsync removes stale files across batches without blocking", async () => {
  dir = mkdtempSync(join(tmpdir(), "ompm-stale-async-"));
  const exited = Bun.spawn(["true"]);
  await exited.exited;
  const dead = exited.pid;
  const now = Date.now();
  const old = new Date(now - STALE_LOG_MS - 60_000);
  writeFileSync(join(dir, `${dead}-0123abcd.json`), "");
  writeFileSync(join(dir, `${process.pid}-89abcdef.json`), "");
  writeFileSync(join(dir, `bridge-${dead}.log`), "");
  utimesSync(join(dir, `bridge-${dead}.log`), old, old);

  const removed = (await removeStaleHostFilesAsync(dir, now)).sort();

  expect(removed).toEqual([`${dead}-0123abcd.json`, `bridge-${dead}.log`]);
  expect(readdirSync(dir).sort()).toEqual([`${process.pid}-89abcdef.json`]);
});
