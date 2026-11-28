#!/usr/bin/env bun
/**
 * Builds the companion as one self-contained executable per architecture, with the OMP bridge inside it:
 *
 *   bun scripts/build-companion.ts [--arch arm64|x64|all] [--out DIR]
 *
 * The result (`DIR/ompm-darwin-<arch>`, default `dist/release/`) needs no checkout, no Bun and no `bun install` on
 * the Mac it runs on: `install-extension` writes the embedded bridge and `install-service` points the LaunchAgent at
 * the binary itself. The version is `<apps/companion version>+<short commit>`, with `.dirty` when tracked files
 * differ from that commit. `DIR/SHA256SUMS` lists the files' digests.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const COMPANION = join(ROOT, "apps/companion");
const EXTENSION = join(ROOT, "integrations/omp-extension");
const BRIDGE = join(EXTENSION, "dist/omp-mobile-bridge.js");
const ARCHS = ["arm64", "x64"] as const;
type Arch = (typeof ARCHS)[number];

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function run(cmd: string[], cwd = ROOT): string {
  const res = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) fail(`${cmd.join(" ")} failed (${res.exitCode}):\n${res.stderr.toString().trim().slice(0, 4000)}`);
  return res.stdout.toString();
}

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) fail(`--${name} needs a value`);
  return value;
}

const archOption = option("arch") ?? "all";
const isArch = (value: string): value is Arch => (ARCHS as readonly string[]).includes(value);
if (archOption !== "all" && !isArch(archOption)) fail(`--arch must be arm64, x64 or all`);
const archs: readonly Arch[] = archOption === "all" ? ARCHS : [archOption as Arch];
const out = resolve(option("out") ?? join(ROOT, "dist/release"));

const commit = run(["git", "rev-parse", "--short=7", "HEAD"]).trim();
const dirty = run(["git", "status", "--porcelain", "--untracked-files=no"]).trim() !== "";
const { version: packageVersion } = JSON.parse(readFileSync(join(COMPANION, "package.json"), "utf8")) as { version: string };
const version = `${packageVersion}+${commit}${dirty ? ".dirty" : ""}`;

run(["bun", "run", "build"], EXTENSION);
const bridgeBuild = createHash("sha256").update(readFileSync(BRIDGE)).digest("hex").slice(0, 8);

// The entry module is generated because it imports a build product: the bridge bundle as text.
const entryDir = join(COMPANION, "dist");
const entry = join(entryDir, "binary-entry.ts");
mkdirSync(entryDir, { recursive: true });
writeFileSync(
  entry,
  [
    `import bridge from ${JSON.stringify(relative(entryDir, BRIDGE))} with { type: "text" };`,
    `import { runPackaged } from "../src/cli";`,
    `runPackaged({ version: ${JSON.stringify(version)}, bridge });`,
    "",
  ].join("\n"),
);

mkdirSync(out, { recursive: true });
const sums: string[] = [];
try {
  for (const arch of archs) {
    const name = `ompm-darwin-${arch}`;
    const file = join(out, name);
    run(["bun", "build", "--compile", `--target=bun-darwin-${arch}`, entry, "--outfile", file]);
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    sums.push(`${digest}  ${name}`);
    process.stdout.write(`${file}\n  sha256 ${digest}\n`);
  }
} finally {
  rmSync(entry, { force: true });
}
writeFileSync(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
process.stdout.write(`version ${version}, bridge ${bridgeBuild}\n`);
