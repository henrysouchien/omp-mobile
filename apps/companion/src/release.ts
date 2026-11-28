import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { getPackaged } from "./packaged";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Companion releases built from a commit (a runtime builds from a SHA; nothing running depends on a tree).
 * `buildRelease` exports the commit from git's object store into a scratch directory it creates, installs dependencies
 * from that commit's lockfile, bundles `apps/companion/src/cli.ts` into one file with the commit baked in, and deletes
 * the scratch directory. The LaunchAgent runs the bundle, so a restart never reads a checkout.
 */

/** Replaced at bundle time with the release's short SHA; undefined when running from source. */
declare const OMP_MOBILE_COMPANION_RELEASE: string | undefined;

/** The release this process was bundled from, or null when it runs from source. */
export function bundledRelease(): string | null {
  const packaged = getPackaged();
  if (packaged) return packaged.version;
  return typeof OMP_MOBILE_COMPANION_RELEASE === "string" ? OMP_MOBILE_COMPANION_RELEASE : null;
}

export interface Release {
  /** Full commit SHA. */
  sha: string;
  short: string;
  /** The bundled companion: `<releasesDir>/<short>/companion.js`. */
  bundle: string;
}

function run(cmd: string[], cwd?: string): string {
  const res = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (${res.exitCode}): ${res.stderr.toString().trim().slice(0, 2000)}`);
  }
  return res.stdout.toString();
}

/** Resolves `rev` to a full commit SHA in the repository at `repo`. */
export function resolveCommit(repo: string, rev: string): string {
  return run(["git", "-C", repo, "rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]).trim();
}

/** Builds (or reuses) the release for `rev`. `bun` is the executable used to install and bundle. */
export function buildRelease(opts: { repo: string; rev: string; releasesDir: string; bun: string }): Release {
  const sha = resolveCommit(opts.repo, opts.rev);
  const short = sha.slice(0, 7);
  const dir = join(opts.releasesDir, short);
  const bundle = join(dir, "companion.js");
  if (Bun.file(bundle).size > 0) return { sha, short, bundle };

  mkdirSync(opts.releasesDir, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(tmpdir(), `ompm-release-${short}-`));
  try {
    const src = join(scratch, "src");
    mkdirSync(src);
    // `git archive` reads the commit's objects, not any working tree.
    const tar = join(scratch, "src.tar");
    run(["git", "-C", opts.repo, "archive", "--format=tar", `--output=${tar}`, sha]);
    run(["tar", "-xf", tar, "-C", src]);
    run([opts.bun, "install", "--frozen-lockfile"], src);
    const staged = join(scratch, "companion.js");
    run(
      [
        opts.bun,
        "build",
        join(src, "apps", "companion", "src", "cli.ts"),
        "--target",
        "bun",
        "--outfile",
        staged,
        "--define",
        `OMP_MOBILE_COMPANION_RELEASE=${JSON.stringify(short)}`,
      ],
      src,
    );
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Copy beside the target, then rename: the bundle path never holds a partial file.
    copyFileSync(staged, `${bundle}.partial`);
    renameSync(`${bundle}.partial`, bundle);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { sha, short, bundle };
}
