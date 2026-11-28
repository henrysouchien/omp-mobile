#!/usr/bin/env bun
/**
 * Cuts a companion release on this Mac. Nothing runs on a hosted service: the checks, the build and the upload all
 * happen here, from the commit that is checked out.
 *
 *   bun scripts/release.ts [--publish] [--skip-checks]
 *
 * 1. Reads the version from apps/companion/package.json.
 * 2. Runs `bun run check` (typecheck and every test suite), unless --skip-checks.
 * 3. Builds both binaries into dist/release/ and generates the Homebrew formula with this version's download URLs.
 * 4. Without --publish, stops there and prints the upload command. With --publish, requires a clean tree whose HEAD
 *    is tagged `v<version>`, then creates the GitHub release with `gh` and uploads the four files.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const REPOSITORY = "https://github.com/henrysouchien/omp-mobile";
const publish = process.argv.includes("--publish");
const skipChecks = process.argv.includes("--skip-checks");
for (const arg of process.argv.slice(2)) {
  if (arg !== "--publish" && arg !== "--skip-checks") {
    process.stderr.write(`unknown option ${arg}\nusage: bun scripts/release.ts [--publish] [--skip-checks]\n`);
    process.exit(2);
  }
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Runs a step with its output shown; a failure stops the release. */
function step(title: string, cmd: string[]): void {
  process.stdout.write(`\n==> ${title}\n`);
  const res = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
  if (res.exitCode !== 0) fail(`${cmd.join(" ")} failed (${res.exitCode}); nothing was published`);
}

function git(...args: string[]): { code: number; out: string } {
  const res = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return { code: res.exitCode, out: res.stdout.toString().trim() };
}

const { version } = JSON.parse(readFileSync(join(ROOT, "apps/companion/package.json"), "utf8")) as { version: string };
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`apps/companion version must be MAJOR.MINOR.PATCH: ${version}`);
const tag = `v${version}`;

if (publish) {
  if (git("status", "--porcelain", "--untracked-files=no").out !== "") fail("tracked files differ from HEAD: commit or discard them before publishing");
  const tagged = git("tag", "--points-at", "HEAD").out.split("\n");
  if (!tagged.includes(tag)) fail(`HEAD is not tagged ${tag}: tag the release commit (git tag ${tag}) and push the tag first`);
}

if (!skipChecks) step("checks: typecheck and every test suite", ["bun", "run", "check"]);
const out = join(ROOT, "dist/release");
step("build both architectures", ["bun", "scripts/build-companion.ts", "--arch", "all", "--out", out]);
step("Homebrew formula", [
  "bun", "scripts/brew-formula.ts", "--version", version, "--base-url", `${REPOSITORY}/releases/download/${tag}`, "--dir", out, "--out", join(out, "omp-mobile.rb"),
]);

const files = ["ompm-darwin-arm64", "ompm-darwin-x64", "SHA256SUMS", "omp-mobile.rb"].map((name) => join(out, name));
const upload = ["gh", "release", "create", tag, ...files, "--title", tag, "--generate-notes", "--verify-tag"];
if (!publish) {
  process.stdout.write(`\nBuilt ${tag} in ${out}. Not published. To publish, tag the commit ${tag}, push the tag, and run:\n  bun scripts/release.ts --publish\n`);
  process.exit(0);
}
step(`publish ${tag}`, upload);
process.stdout.write(`\nPublished ${tag}. Copy ${join(out, "omp-mobile.rb")} into the tap repository as Formula/omp-mobile.rb and push it.\n`);
