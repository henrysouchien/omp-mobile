// Runs a gate across every workspace declared in the root package.json.
//   typecheck: `tsc --noEmit -p <dir>` for each workspace with a tsconfig.json.
//   test:      `bun run test` for each workspace whose package.json defines a `test` script.
import { existsSync } from "node:fs";
import { join, relative } from "node:path";

interface PackageJson {
  workspaces?: string[];
  scripts?: Record<string, string>;
}

const root = join(import.meta.dir, "..");
const mode = process.argv[2];
if (mode !== "typecheck" && mode !== "test") {
  console.error("usage: bun scripts/workspaces.ts <typecheck|test>");
  process.exit(2);
}

const rootPackage = (await Bun.file(join(root, "package.json")).json()) as PackageJson;
const dirs = new Set<string>();
for (const pattern of rootPackage.workspaces ?? []) {
  for (const match of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root, onlyFiles: true })) {
    dirs.add(join(root, match, ".."));
  }
}

const failures: string[] = [];
for (const dir of [...dirs].sort()) {
  const label = relative(root, dir);
  let cmd: string[] | null = null;
  if (mode === "typecheck") {
    if (existsSync(join(dir, "tsconfig.json"))) cmd = ["bunx", "tsc", "--noEmit", "-p", dir];
  } else {
    const pkg = (await Bun.file(join(dir, "package.json")).json()) as PackageJson;
    if (pkg.scripts?.test) cmd = ["bun", "run", "test"];
  }
  if (!cmd) {
    console.log(`- ${label}: no ${mode} target, skipped`);
    continue;
  }
  console.log(`> ${label}: ${cmd.join(" ")}`);
  const proc = Bun.spawnSync(cmd, { cwd: dir, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) failures.push(label);
}

if (failures.length > 0) {
  console.error(`${mode} failed in: ${failures.join(", ")}`);
  process.exit(1);
}
