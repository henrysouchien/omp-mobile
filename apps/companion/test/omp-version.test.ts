import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ompFloorProblem, readOmpVersion } from "../src/omp-version";

let dir: string;
const fake = (name: string, script: string): string => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ompm-version-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("an OMP older than the floor is named with the version needed; a supported one is no problem", async () => {
  expect(await ompFloorProblem(fake("old", "echo omp/18.16.0"))).toBe("OMP 18.16.0 is older than 19.0, the oldest release OMP Mobile supports; update OMP");
  expect(await ompFloorProblem(fake("current", "echo omp/19.2.1"))).toBeNull();
});

test("a binary that cannot be asked for its version is not reported as old", async () => {
  expect(await readOmpVersion(join(dir, "missing"))).toBeNull();
  expect(await readOmpVersion("ompm-no-such-binary-on-path")).toBeNull();
  expect(await readOmpVersion(fake("fails", "echo omp/18.0.0; exit 3"))).toBeNull();
  expect(await readOmpVersion(fake("other", "echo 18.0.0"))).toBeNull();
  const started = Date.now();
  expect(await ompFloorProblem(fake("hangs", "exec sleep 30"))).toBeNull();
  expect(Date.now() - started).toBeLessThan(4000);
});
