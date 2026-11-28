import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectSessionsResponse, ProjectsResponse, parseWith } from "@omp-mobile/contracts";
import { addProject, canonicalPath, ConfigError, defaultConfig, ensureConfig, loadConfig, removeProject } from "../src/config";
import { encodeSessionDirName, listSavedSessions } from "../src/sessions";
import { FakeExtension } from "./fakes/fake-extension";
import { authed, pairDevice, startTestCompanion } from "./helpers";

const scratch: string[] = [];
const tempDir = (prefix: string) => {
  // The form OMP reports (`/tmp/…`, not `/private/tmp/…`).
  const dir = canonicalPath(mkdtempSync(`/tmp/${prefix}`));
  scratch.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** OMP's bucket for a directory outside $HOME and $TMPDIR: its realpath (`/private/tmp/…` on macOS), dashed. */
const absBucket = (dir: string) => `--${realpathSync(dir).slice(1).replaceAll("/", "-")}--`;

/** A session JSONL as OMP 18.3.5 writes it: 256-byte title slot line, header line, then entries. */
function sessionJsonl(opts: { id: string; cwd: string; slotTitle?: string; headerTitle?: string; userTurns: number }): string {
  const slot = JSON.stringify({ type: "title", v: 1, title: opts.slotTitle ?? "", source: "auto", updatedAt: "2026-09-27T10:00:00.000Z", pad: "" });
  const lines = [
    slot.replace('"pad":""', `"pad":"${" ".repeat(255 - slot.length)}"`),
    JSON.stringify({ type: "session", version: 3, id: opts.id, timestamp: "2026-09-27T09:00:00.000Z", cwd: opts.cwd, ...(opts.headerTitle ? { title: opts.headerTitle } : {}) }),
    JSON.stringify({ type: "model_change", id: "m0", parentId: null, timestamp: "2026-09-27T09:00:00.000Z", model: "x/y" }),
  ];
  for (let i = 0; i < opts.userTurns; i++) {
    lines.push(JSON.stringify({ type: "message", id: `u${i}`, parentId: null, timestamp: "2026-09-27T09:01:00.000Z", message: { role: "user", content: [{ type: "text", text: `q${i}` }] } }));
    lines.push(JSON.stringify({ type: "message", id: `a${i}`, parentId: `u${i}`, timestamp: "2026-09-27T09:01:01.000Z", message: { role: "assistant", content: [] } }));
  }
  return `${lines.join("\n")}\n`;
}

function writeSession(dir: string, name: string, content: string, mtimeSec: number): string {
  const file = join(dir, name);
  writeFileSync(file, content);
  utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

describe("projects config", () => {
  test("add stores the realpath and rejects duplicates and non-directories; remove matches either spelling", () => {
    const dir = tempDir("ompm-proj-");
    const viaRealpath = realpathSync(dir);
    const { config, project } = addProject(defaultConfig(), viaRealpath);
    expect(project).toEqual({ name: dir.split("/").pop()!, cwd: dir });
    expect(() => addProject(config, dir)).toThrow(ConfigError);
    expect(() => addProject(config, join(dir, "missing"))).toThrow(ConfigError);
    const named = addProject(defaultConfig(), dir, "My App").project;
    expect(named.name).toBe("My App");

    expect(removeProject(config, viaRealpath).removed).toEqual(project);
    expect(removeProject(config, viaRealpath).config.projects).toEqual([]);
    expect(removeProject(config, "/nowhere").removed).toBeNull();
  });

  test("ensureConfig writes the defaults; a minimal file is completed; invalid values are rejected", () => {
    const dir = tempDir("ompm-cfg-");
    const file = join(dir, "config.json");
    expect(ensureConfig(file)).toEqual(defaultConfig());
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      projects: [],
      launch: { ompPath: "omp", extraArgs: [], env: {}, tmuxSocket: null, extensionCheck: true },
      sessionsDir: null,
      allowedOrigins: [],
    });

    writeFileSync(file, JSON.stringify({ launch: { extensionCheck: false } }));
    expect(loadConfig(file).launch).toEqual({ ompPath: "omp", extraArgs: [], env: {}, tmuxSocket: null, extensionCheck: false });

    for (const bad of [
      { launch: { tmuxSocket: "a/b" } },
      { launch: { env: { "BAD-NAME": "x" } } },
      { projects: [{ name: "a", cwd: "rel" }] },
      { allowedOrigins: ["https://mac.ts.net/path"] },
      { allowedOrigins: ["file:///etc"] },
      { unknown: 1 },
    ]) {
      writeFileSync(file, JSON.stringify(bad));
      expect(() => loadConfig(file)).toThrow(ConfigError);
    }
    writeFileSync(file, "{not json");
    expect(() => loadConfig(file)).toThrow(ConfigError);
  });

  test("CLI projects add / list / remove edit $OMP_MOBILE_HOME/companion/config.json", async () => {
    const home = tempDir("ompm-cli-");
    const dir = tempDir("ompm-cli-proj-");
    const cli = async (...args: string[]) => {
      const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
        env: { ...process.env, OMP_MOBILE_HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, code };
    };
    const added = await cli("projects", "add", dir, "--name", "demo");
    expect(added).toMatchObject({ code: 0, stdout: `Added project demo (${dir}).\n` });
    expect(JSON.parse((await cli("projects", "list")).stdout)).toEqual({ projects: [{ name: "demo", cwd: dir }] });
    expect((await cli("projects", "add", dir)).code).toBe(1);
    expect((await cli("projects", "remove", dir)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(home, "companion", "config.json"), "utf8")).projects).toEqual([]);
    expect((await cli("projects", "remove", dir)).stderr).toContain("not a configured project");
  });
});

describe("saved sessions", () => {
  test("session dir names follow OMP's encoding for home, temp and other absolute paths", () => {
    const home = tempDir("ompm-home-");
    const temp = tempDir("ompm-tmpdir-");
    // Paths are realpath'd (like OMP), so they must exist to resolve through the macOS /tmp → /private/tmp link.
    mkdirSync(join(home, "code", "labs"), { recursive: true });
    mkdirSync(join(temp, "a", "b"), { recursive: true });
    expect(encodeSessionDirName(join(home, "code", "labs"), home, temp)).toBe("-code-labs");
    expect(encodeSessionDirName(home, home, temp)).toBe("-");
    expect(encodeSessionDirName(join(temp, "a", "b"), home, temp)).toBe("-tmp-a-b");
    expect(encodeSessionDirName(temp, home, temp)).toBe("-tmp");
    expect(encodeSessionDirName("/opt/work/x", home, temp)).toBe("--opt-work-x--");
    // Canonicalized with realpath: on macOS /tmp/x is /private/tmp/x.
    const other = tempDir("ompm-abs-");
    expect(encodeSessionDirName(other, home, temp)).toBe(absBucket(other));
  });

  test("lists *.jsonl newest first with slot title, header, user turns and live flag; skips .bak, hidden, headerless", () => {
    const home = tempDir("ompm-home-");
    const sessionsDir = tempDir("ompm-sessions-");
    const cwd = join(home, "proj");
    mkdirSync(cwd);
    const dir = join(sessionsDir, "-proj");
    mkdirSync(dir);
    const older = writeSession(dir, "2026-09-27T09-00-00-000Z_a.jsonl", sessionJsonl({ id: "a", cwd, headerTitle: "Header title", userTurns: 1 }), 1_790_000_000);
    const newer = writeSession(dir, "2026-09-27T10-00-00-000Z_b.jsonl", sessionJsonl({ id: "b", cwd, slotTitle: "Slot title", headerTitle: "Old", userTurns: 3 }), 1_790_000_100);
    writeSession(dir, "2026-09-27T10-00-00-000Z_b.jsonl.bak", sessionJsonl({ id: "bak", cwd, userTurns: 0 }), 1_790_000_200);
    writeSession(dir, ".2026-09-27T10-00-00-000Z_b.jsonl.lock.os", "", 1_790_000_200);
    writeSession(dir, "broken.jsonl", '{"type":"title","v":1}\nnot json\n', 1_790_000_300);
    mkdirSync(join(dir, "2026-09-27T10-00-00-000Z_b"));

    const sessions = listSavedSessions({ sessionsDir, cwd, liveSessionFiles: new Set([newer]), home });
    expect(ProjectSessionsResponse.parse({ sessions }).sessions).toEqual(sessions);
    expect(sessions).toEqual([
      { sessionFile: newer, id: "b", title: "Slot title", firstMessage: "q0", timestamp: new Date(1_790_000_100_000).toISOString(), cwd, turns: 3, live: true },
      { sessionFile: older, id: "a", title: "Header title", firstMessage: "q0", timestamp: new Date(1_790_000_000_000).toISOString(), cwd, turns: 1, live: false },
    ]);
    expect(listSavedSessions({ sessionsDir, cwd, liveSessionFiles: new Set(), home, limit: 1 }).map((s) => s.id)).toEqual(["b"]);
    expect(listSavedSessions({ sessionsDir, cwd: join(home, "other"), liveSessionFiles: new Set(), home })).toEqual([]);

    // Files of 2 MB or more are not read whole: turns is unknown; the first message is still found in the header bytes.
    const big = sessionJsonl({ id: "big", cwd, userTurns: 1 }) + `${JSON.stringify({ type: "custom", data: "x".repeat(2 * 1024 * 1024) })}\n`;
    writeSession(dir, "2026-09-27T11-00-00-000Z_c.jsonl", big, 1_790_000_400);
    expect(listSavedSessions({ sessionsDir, cwd, liveSessionFiles: new Set(), home })[0]).toMatchObject({ id: "big", turns: null, firstMessage: "q0" });

    // No user message yet: null, not an empty string.
    writeSession(dir, "2026-09-27T12-00-00-000Z_d.jsonl", sessionJsonl({ id: "empty", cwd, userTurns: 0 }), 1_790_000_500);
    expect(listSavedSessions({ sessionsDir, cwd, liveSessionFiles: new Set(), home })[0]).toMatchObject({ id: "empty", turns: 0, firstMessage: null });
  });

  test("GET /v1/projects counts live hosts per project; /v1/projects/sessions lists a configured project's sessions", async () => {
    const project = tempDir("ompm-p-");
    const sessionsDir = tempDir("ompm-sd-");
    const bucket = join(sessionsDir, absBucket(project));
    mkdirSync(bucket);
    const file = writeSession(bucket, "s1.jsonl", sessionJsonl({ id: "s1", cwd: project, slotTitle: "Fix bug", userTurns: 2 }), 1_790_000_000);
    const t = await startTestCompanion({ config: { projects: [{ name: "proj", cwd: project }, { name: "idle", cwd: "/opt/idle" }], sessionsDir } });
    const fake = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, cwd: project, sessionFile: file });
    try {
      const pairing = await pairDevice(t.companion);
      const projects = ProjectsResponse.parse(await (await fetch(`${t.companion.url}/v1/projects`, authed(pairing.token))).json());
      expect(projects.projects).toEqual([
        { name: "proj", cwd: project, liveHosts: 1 },
        { name: "idle", cwd: "/opt/idle", liveHosts: 0 },
      ]);

      const url = (cwd: string) => `${t.companion.url}/v1/projects/sessions?cwd=${encodeURIComponent(cwd)}`;
      const res = await fetch(url(project), authed(pairing.token));
      expect(res.status).toBe(200);
      expect(ProjectSessionsResponse.parse(await res.json()).sessions).toEqual([
        { sessionFile: file, id: "s1", title: "Fix bug", firstMessage: "q0", timestamp: new Date(1_790_000_000_000).toISOString(), cwd: project, turns: 2, live: true },
      ]);
      expect((await fetch(url("/etc"), authed(pairing.token))).status).toBe(403);
      expect((await fetch(`${t.companion.url}/v1/projects/sessions`, authed(pairing.token))).status).toBe(422);
      expect((await fetch(url(project))).status).toBe(401);
    } finally {
      fake.stop({ cleanup: true });
      await t.close();
    }
  });
});
