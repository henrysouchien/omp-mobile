import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSessionSwitchTarget } from "../src/host";

const cwd = "/work/project";
let base: string;
let sessionsDir: string;
let live: string;

const sessionJsonl = (header: Record<string, unknown>) =>
  `${JSON.stringify({ type: "title", v: 1, title: "t" }).padEnd(255, " ")}\n${JSON.stringify({ type: "session", version: 3, id: "s", ...header })}\n`;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ompm-switch-")));
  sessionsDir = join(base, "sessions", "--work-project--");
  mkdirSync(sessionsDir, { recursive: true });
  live = join(sessionsDir, "live.jsonl");
  writeFileSync(live, sessionJsonl({ cwd }));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test("accepts a same-cwd session file in the live session's directory", () => {
  const target = join(sessionsDir, "other.jsonl");
  writeFileSync(target, sessionJsonl({ cwd: `${cwd}/` }));
  expect(checkSessionSwitchTarget(target, live, cwd)).toBe("ok");
});

test("refuses a file outside the sessions directory even when its header claims this cwd", () => {
  const outside = join(base, "outside.jsonl");
  writeFileSync(outside, sessionJsonl({ cwd }));
  expect(checkSessionSwitchTarget(outside, live, cwd)).toBe("cwd-mismatch");
  mkdirSync(join(sessionsDir, "nested"));
  const nested = join(sessionsDir, "nested", "child.jsonl");
  writeFileSync(nested, sessionJsonl({ cwd }));
  expect(checkSessionSwitchTarget(nested, live, cwd)).toBe("cwd-mismatch");
  expect(checkSessionSwitchTarget(`${sessionsDir}/../../outside.jsonl`, live, cwd)).toBe("cwd-mismatch");
});

test("refuses a symlink in the sessions directory that points outside it", () => {
  const outside = join(base, "outside.jsonl");
  writeFileSync(outside, sessionJsonl({ cwd }));
  const link = join(sessionsDir, "link.jsonl");
  symlinkSync(outside, link);
  expect(checkSessionSwitchTarget(link, live, cwd)).toBe("cwd-mismatch");
});

test("accepts a target named through a symlinked sessions root (both sides compared after realpath)", () => {
  const target = join(sessionsDir, "other.jsonl");
  writeFileSync(target, sessionJsonl({ cwd }));
  const linkedRoot = join(base, "linked-sessions");
  symlinkSync(sessionsDir, linkedRoot);
  expect(checkSessionSwitchTarget(join(linkedRoot, "other.jsonl"), live, cwd)).toBe("ok");
  expect(checkSessionSwitchTarget(target, join(linkedRoot, "live.jsonl"), cwd)).toBe("ok");
});

test("fails closed on another cwd or a header without one", () => {
  const other = join(sessionsDir, "other.jsonl");
  writeFileSync(other, sessionJsonl({ cwd: "/elsewhere" }));
  expect(checkSessionSwitchTarget(other, live, cwd)).toBe("cwd-mismatch");
  writeFileSync(other, sessionJsonl({}));
  expect(checkSessionSwitchTarget(other, live, cwd)).toBe("cwd-mismatch");
  writeFileSync(other, "not a session\n");
  expect(checkSessionSwitchTarget(other, live, cwd)).toBe("cwd-mismatch");
});

test("refuses everything when the live session has no file (--no-session)", () => {
  expect(checkSessionSwitchTarget(live, undefined, cwd)).toBe("cwd-mismatch");
});

test("missing files and non-regular files are not-found without blocking", () => {
  expect(checkSessionSwitchTarget(join(sessionsDir, "missing.jsonl"), live, cwd)).toBe("not-found");
  mkdirSync(join(sessionsDir, "dir.jsonl"));
  expect(checkSessionSwitchTarget(join(sessionsDir, "dir.jsonl"), live, cwd)).toBe("not-found");
  // A FIFO with no writer would block a plain open(2) forever.
  const fifo = join(sessionsDir, "fifo.jsonl");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  expect(checkSessionSwitchTarget(fifo, live, cwd)).toBe("not-found");
});
