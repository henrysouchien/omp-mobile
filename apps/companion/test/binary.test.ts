/**
 * The compiled companion (`scripts/build-companion.ts`), built for this machine and run the way a user without a
 * checkout runs it: no Bun on PATH, from an empty directory, on its own home.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseCommand } from "../src/cli-args";
import { stableBinaryPath } from "../src/packaged";

const ROOT = resolve(import.meta.dir, "../../..");
const arch = process.arch === "arm64" ? "arm64" : "x64";
let work: string;
let binary: string;

function run(args: string[]): { code: number; out: string } {
  const res = Bun.spawnSync([binary, ...args], {
    cwd: work,
    env: { HOME: process.env.HOME ?? "", PATH: "/usr/bin:/bin", OMP_MOBILE_HOME: join(work, "home") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: res.exitCode, out: `${res.stdout.toString()}${res.stderr.toString()}` };
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "ompm-binary-"));
  const build = Bun.spawnSync(["bun", "scripts/build-companion.ts", "--arch", arch, "--out", join(work, "out")], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(`build failed: ${build.stderr.toString()}`);
  binary = join(work, "out", `ompm-darwin-${arch}`);
}, 120_000);

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("the compiled companion", () => {
  test("reports the version it was built as, and its digest is the one in SHA256SUMS", () => {
    const { code, out } = run(["version"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^omp-mobile-companion \d+\.\d+\.\d+\+[0-9a-f]{7}(\.dirty)?\n$/);
    const digest = createHash("sha256").update(readFileSync(binary)).digest("hex");
    expect(readFileSync(join(work, "out", "SHA256SUMS"), "utf8")).toBe(`${digest}  ompm-darwin-${arch}\n`);
  });

  test("install-extension writes the bridge it carries: the same bytes as the bundle it was built with", () => {
    const target = join(work, "agent", "extensions", "omp-mobile-bridge.js");
    const { code, out } = run(["install-extension", "--target", target, "--yes"]);
    expect([code, out]).toEqual([0, expect.stringContaining("Will write the OMP bridge built into this companion to")]);
    expect(readFileSync(target).equals(readFileSync(join(ROOT, "integrations/omp-extension/dist/omp-mobile-bridge.js")))).toBe(true);
    // OMP loads every file in that directory without asking: it must not be writable by others.
    expect(statSync(join(work, "agent", "extensions")).mode & 0o777).toBe(0o700);
    expect(statSync(target).mode & 0o777).toBe(0o644);
  });

  test("install-service installs the binary itself: it refuses --sha, and without a terminal to confirm it changes nothing", () => {
    expect(run(["install-service", "--sha", "HEAD"])).toMatchObject({ code: 2, out: expect.stringContaining("this binary installs itself") });
    const planned = run(["install-service"]);
    expect(planned.out).toMatch(new RegExp(`to run \\S*ompm-darwin-${arch} serve for OMP_MOBILE_HOME=`));
    expect(planned.out).toContain("nothing was changed");
  });
});

describe("from a checkout", () => {
  test("install-service still needs the commit to build", () => {
    expect(parseCommand(["install-service", "--yes"])).toMatchObject({ kind: "usage-error", message: "install-service needs --sha REV" });
    expect(parseCommand(["install-service", "--yes"], true)).toMatchObject({ kind: "run" });
  });
});

describe("stableBinaryPath", () => {
  test("prefers the name on PATH when it leads to this binary, so the service survives a package upgrade", () => {
    const cellar = join(work, "Cellar", "ompm", "0.1.0", "bin");
    const bin = join(work, "bin");
    mkdirSync(cellar, { recursive: true });
    mkdirSync(bin);
    const real = join(cellar, "ompm");
    writeFileSync(real, "#!/bin/sh\n");
    const link = join(bin, "ompm");
    symlinkSync(real, link);
    expect(stableBinaryPath(real, () => link)).toBe(link);
    // Another program of the same name on PATH, or none: the binary's own path.
    expect(stableBinaryPath(real, () => "/usr/bin/true")).toBe(real);
    expect(stableBinaryPath(real, () => null)).toBe(real);
  });
});
