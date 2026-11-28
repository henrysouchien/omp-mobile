import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const intervalMs = 5000;
const readers = 6;
const modulePath = new URL("../src/shared-git-status.ts", import.meta.url).href;

type Reply = { results: { ok: boolean; output: string }[]; warnings: string[] };
type Scenario = {
  name: string;
  processes: number;
  instances: number;
  repositories: number;
  seed?: "stale" | "future" | "unreadable" | "malformed JSON" | "invalid shape";
  force?: boolean;
  unavailable?: boolean;
  lockFailure?: "permanent" | "busy";
  retarget?: boolean;
};

const scenarios: Scenario[] = [
  { name: "independent instances share one repo", processes: 1, instances: readers, repositories: 1 },
  { name: "independent processes share one repo", processes: readers, instances: 1, repositories: 1 },
  { name: "independent instances poll two repos", processes: 1, instances: readers, repositories: 2 },
  { name: "independent processes poll two repos", processes: readers, instances: 1, repositories: 2 },
  // An expired result is every routine refresh: recomputed, never logged.
  { name: "stale shared cache is recomputed silently", processes: 1, instances: 1, repositories: 1, seed: "stale" },
  ...(["future", "unreadable", "malformed JSON", "invalid shape"] as const).map((seed) => ({
    name: `${seed} shared cache is recomputed with a named diagnostic`,
    processes: 1, instances: 1, repositories: 1, seed,
  })),
  { name: "force overrides a fresh shared result", processes: 1, instances: 1, repositories: 1, force: true },
  { name: "unavailable native locking retains per-instance polling with one diagnostic", processes: 1, instances: 1, repositories: 1, unavailable: true },
  { name: "permanent native acquisition failure warns once and polls independently", processes: 1, instances: 1, repositories: 1, lockFailure: "permanent" },
  { name: "busy native acquisition expires after one monotonic interval", processes: 1, instances: 1, repositories: 1, lockFailure: "busy" },
  { name: "same instance follows a retargeted cwd symlink", processes: 1, instances: 1, repositories: 2, retarget: true },
];

// Each child imports the real module and waits for the same start signal. Its clock
// is local to that process, so no test-runner globals or other test files are patched.
const worker = `
import { SharedGitStatus } from ${JSON.stringify(modulePath)};
import { symlinkSync, unlinkSync } from "node:fs";
const config = JSON.parse(process.env.SHARED_GIT_TEST_CONFIG);
Date.now = () => config.now;
const warnings = [];
const lock = config.unavailable ? new Error("test native flock unavailable")
  : config.lockFailure === "permanent" ? { acquire() { throw new Error("test permanent flock error"); } }
  : config.lockFailure === "busy" ? { acquire: () => false } : undefined;
const polls = Array.from({ length: config.instances }, () => new SharedGitStatus(
  config.home, config.lockFailure === "busy" ? 10 : ${intervalMs},
  { warn: (message, error) => warnings.push(message + (error ? " " + String(error) : "")) },
  lock
));
await Bun.stdin.text();
let results;
if (config.retarget) {
  symlinkSync(config.roots[0], config.link);
  const first = await polls[0].read(config.link);
  unlinkSync(config.link);
  symlinkSync(config.roots[1], config.link);
  results = [first, await polls[0].read(config.link)];
} else if (config.unavailable || config.lockFailure) {
  const first = await polls[0].read(config.cwds[0]);
  // This integration case deliberately exercises the native wait's monotonic
  // timeout while Date.now stays fixed; fake wall-clock timers cannot drive it.
  if (config.lockFailure === "busy") await Bun.sleep(15);
  results = [first, await polls[0].read(config.cwds[0])];
} else {
  results = await Promise.all(polls.flatMap((poll) => config.cwds.map((cwd) => poll.read(cwd, { force: config.force }))));
}
console.log(JSON.stringify({ results, warnings }));
`;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function git(executable: string, cwd: string, args: string[]): string {
  const result = Bun.spawnSync([executable, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

test.each(scenarios)("shared git status: $name", async (scenario) => {
  const temp = mkdtempSync(join(tmpdir(), "omp-shared-git-"));
  try {
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("git is required for shared git status integration tests");
    const bin = join(temp, "bin");
    const home = join(temp, "home");
    const invocationLog = join(temp, "status.log");
    mkdirSync(bin);
    mkdirSync(join(home, "git-status"), { recursive: true });
    writeFileSync(invocationLog, "");
    // Observe actual status calls without replacing Git's output or root discovery.
    writeFileSync(join(bin, "git"), `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = status ]; then
    printf '%s|%s\\n' "$PWD" "$*" >> ${shellQuote(invocationLog)}
    sleep 0.05
    break
  fi
done
exec ${shellQuote(realGit)} "$@"
`);
    chmodSync(join(bin, "git"), 0o755);
    const roots = Array.from({ length: scenario.repositories }, (_, index) => {
      const root = join(temp, `repo-${index}`);
      mkdirSync(root);
      git(realGit, root, ["init", "--quiet"]);
      writeFileSync(join(root, `untracked-${index}.txt`), `repo ${index}\n`);
      mkdirSync(join(root, "nested"));
      return realpathSync(root);
    });
    const expected = roots.map((root) => git(realGit, root, ["--no-optional-locks", "status", "--porcelain=v1", "--branch"]));
    const resultPaths = roots.map((root) => join(home, "git-status", `${createHash("sha256").update(root).digest("hex")}.json`));
    const countInvocations = () => readFileSync(invocationLog, "utf8").trim().split("\n").filter(Boolean);

    async function wave(now: number, force = false): Promise<Reply[]> {
      const children = Array.from({ length: scenario.processes }, () => Bun.spawn([process.execPath, "--eval", worker], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          SHARED_GIT_TEST_CONFIG: JSON.stringify({ home, now, force, unavailable: scenario.unavailable, lockFailure: scenario.lockFailure, retarget: scenario.retarget, roots, link: join(temp, "cwd-link"), instances: scenario.instances, cwds: scenario.force ? roots : roots.flatMap((root) => [root, join(root, "nested")]) }),
        },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      }));
      try {
        // Drain both pipes immediately, including on failures, to avoid hiding a child error.
        const outputs = children.map(async (child) => {
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
          ]);
          if (exitCode !== 0) throw new Error(`shared git worker exited ${exitCode}: ${stderr}`);
          return JSON.parse(stdout) as Reply;
        });
        for (const child of children) child.stdin.end();
        const replies = await Promise.all(outputs);
        for (const reply of replies) {
          expect(reply.results).toHaveLength(scenario.unavailable || scenario.lockFailure || scenario.retarget ? 2 : scenario.instances * roots.length * (scenario.force ? 1 : 2));
          reply.results.forEach((result, index) => {
            expect(result.ok).toBe(true);
            expect(result.output.trim()).toBe(expected[(scenario.force || scenario.retarget ? index : Math.floor(index / 2)) % roots.length]!.trim());
          });
        }
        return replies;
      } finally {
        for (const child of children) {
          if (child.exitCode === null) child.kill();
        }
        await Promise.all(children.map((child) => child.exited));
      }
    }

    const start = Date.now();
    if (scenario.seed) {
      const record = { root: roots[0], polledAt: start, ok: true, output: "must not be reused" };
      if (scenario.seed === "stale") record.polledAt = start - intervalMs;
      if (scenario.seed === "future") record.polledAt = start + intervalMs;
      writeFileSync(resultPaths[0]!, scenario.seed === "malformed JSON" ? "{not json" : JSON.stringify(
        scenario.seed === "invalid shape" ? { ...record, ok: "true" } : record,
      ));
      if (scenario.seed === "unreadable") chmodSync(resultPaths[0]!, 0o000);
    }
    const initial = await wave(start);
    if (scenario.unavailable || scenario.lockFailure) {
      expect(countInvocations()).toHaveLength(2);
      expect(initial[0]!.warnings).toHaveLength(1);
      if (scenario.unavailable) {
        expect(initial[0]!.warnings[0]).toMatch(/unavailable/i);
        expect(initial[0]!.warnings[0]).toContain("test native flock unavailable");
      } else if (scenario.lockFailure === "permanent") {
        expect(initial[0]!.warnings[0]).toContain("test permanent flock error");
      } else {
        expect(initial[0]!.warnings[0]).toMatch(/lock|busy|timed? ?out|interval/i);
      }
      return;
    }
    if (scenario.retarget) {
      expect(countInvocations()).toHaveLength(2);
      expect(initial[0]!.results[0]!.output).not.toBe(initial[0]!.results[1]!.output);
      return;
    }
    expect(countInvocations()).toHaveLength(roots.length);
    if (scenario.seed) {
      const named = initial.flatMap((reply) => reply.warnings).filter((warning) => warning.includes(resultPaths[0]!));
      if (scenario.seed === "stale") expect(named).toEqual([]);
      else expect(named.some((warning) => /future|unreadable/i.test(warning))).toBe(true);
    }
    await wave(start + intervalMs - 1);
    expect(countInvocations()).toHaveLength(roots.length);
    await wave(start + intervalMs, scenario.force === true);
    expect(countInvocations()).toHaveLength(roots.length * 2);
    if (scenario.force) {
      await wave(start + intervalMs + 1, true);
      expect(countInvocations()).toHaveLength(roots.length * 3);
    }
    for (const invocation of countInvocations()) {
      expect(invocation).toContain("--no-optional-locks");
      expect(invocation).toMatch(/--porcelain(?:=v1)?(?:\s|$)/);
      expect(invocation).toContain("--branch");
    }
    for (const [index, path] of resultPaths.entries()) {
      const record = JSON.parse(readFileSync(path, "utf8"));
      expect(record.root).toBe(roots[index]);
      expect(record.polledAt).toBe(start + intervalMs + (scenario.force ? 1 : 0));
      expect(record.ok).toBe(true);
      expect(record.output.trim()).toBe(expected[index]!.trim());
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 30000);
