import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { HttpError, LaunchResponse, TerminalsResponse, parseWith, type PairResponse } from "@omp-mobile/contracts";
import { TmuxAdapter } from "@omp-mobile/terminal";
import { canonicalPath } from "../src/config";
import { bridgeExtensionPath, shellQuote } from "../src/launch";
import { encodeSessionDirName } from "../src/sessions";
import { FakeExtension } from "./fakes/fake-extension";
import { authed, ompNoToolsArgs, pairDevice, startTestCompanion, tmuxSocket, type TestCompanion } from "./helpers";

// Real OMP launched by the companion on the PRIVATE test tmux server, isolated like scripts/dev-omp.sh: allowlisted
// env (`env -i`), disposable agent/config/XDG dirs, --trusted-extension only, the local synthetic provider (no network).
const ROOT = resolve(import.meta.dir, "../../..");
const EXTENSION = join(ROOT, "integrations/omp-extension");
const BUNDLE = join(EXTENSION, "dist/omp-mobile-bridge.js");
const PROVIDER = join(EXTENSION, "dev/synthetic-provider.ts");
const tmux = new TmuxAdapter({ socketName: tmuxSocket });

let scratch: string;
let project: string;
let ompWrapper: string;
let slowWrapper: string;

beforeAll(async () => {
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: EXTENSION, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(`bridge build failed: ${build.stderr.toString()}`);
  const omp = Bun.which("omp");
  const tmuxBin = Bun.which("tmux");
  if (!omp || !tmuxBin) throw new Error("the launch tests need `omp` and `tmux` on PATH");

  scratch = canonicalPath(mkdtempSync("/tmp/ompm-l-"));
  project = join(scratch, "proj");
  const runtime = join(scratch, "runtime");
  for (const dir of [project, ...["agent", "config", "tmp", "plugins", "sessions", "xdg-data/omp", "xdg-state/omp", "xdg-cache/omp"].map((d) => join(runtime, d))]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(runtime, "agent/config.yml"), "startup:\n  quiet: true\n  setupWizard: false\n  checkUpdate: false\nmarketplace:\n  autoUpdate: off\n");
  const env = [
    `PATH=/usr/bin:/bin:/usr/sbin:/sbin:${dirname(tmuxBin)}`,
    "TERM=xterm-256color",
    "LANG=en_US.UTF-8",
    `TMPDIR=${runtime}/tmp`,
    `PI_CODING_AGENT_DIR=${runtime}/agent`,
    `PI_CONFIG_DIR=${relative(homedir(), join(runtime, "config"))}`,
    `XDG_DATA_HOME=${runtime}/xdg-data`,
    `XDG_STATE_HOME=${runtime}/xdg-state`,
    `XDG_CACHE_HOME=${runtime}/xdg-cache`,
  ].map(shellQuote);
  const ompArgs = [omp, "--trusted-extension", PROVIDER, "--plugin-dir", `${runtime}/plugins`, "--no-skills", "--no-rules", ...ompNoToolsArgs(omp), "--no-lsp", "--no-prewalk", "--no-title", "--model", "ompm-synthetic/local", "--session-dir", `${runtime}/sessions`].map(shellQuote);
  // OMP_MOBILE_HOME comes from the companion (`new-session -e`); TMUX/TMUX_PANE from tmux itself.
  ompWrapper = join(scratch, "omp-isolated");
  writeFileSync(
    ompWrapper,
    `#!/bin/sh\nexec /usr/bin/env -i ${env.join(" ")} OMP_MOBILE_HOME="$OMP_MOBILE_HOME" TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" ${ompArgs.join(" ")} "$@"\n`,
  );
  slowWrapper = join(scratch, "omp-never-registers");
  writeFileSync(slowWrapper, `#!/bin/sh\necho "still starting mark=$OMPM_TEST_MARK home=$OMP_MOBILE_HOME args=$*"\nexec sleep 60\n`);
  chmodSync(ompWrapper, 0o755);
  chmodSync(slowWrapper, 0o755);
});

/** tmux sessions a test launched; killed after each test even when an assertion failed. */
const cleanup: string[] = [];
afterEach(async () => {
  for (const id of cleanup.splice(0)) await tmux.killSession(id);
});

afterAll(async () => {
  await tmux.run(["kill-server"]);
  // The server exits by itself once the last launched session is killed, so its socket path cannot be asked for;
  // tmux 3.6 leaves the file behind, at tmux's default location.
  rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid!()}`, tmuxSocket), { force: true });
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function withCompanion(
  config: Record<string, unknown>,
  run: (t: TestCompanion, pairing: PairResponse) => Promise<void>,
  opts: { launchTimeoutMs?: number } = {},
): Promise<void> {
  const t = await startTestCompanion({ config, ...opts });
  try {
    await run(t, await pairDevice(t.companion));
  } finally {
    await t.close();
  }
}

function launch(t: TestCompanion, token: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${t.companion.url}/v1/hosts/launch`, authed(token, { method: "POST", body: JSON.stringify(body) }));
}

async function errorOf(res: Response): Promise<{ status: number; code: string; detail: string }> {
  const parsed = HttpError.parse(await res.json());
  return { status: res.status, ...parsed.error };
}

/** OMP sessions root the test companion checks resume paths against (never the real ~/.omp). */
const sessionsRoot = () => join(scratch, "sessions-root");
const projectConfig = (launchConfig: Record<string, unknown>) => ({ projects: [{ name: "proj", cwd: project }], launch: launchConfig, sessionsDir: sessionsRoot() });

describe("POST /v1/hosts/launch", () => {
  test(
    "fresh launch runs the real OMP in tmux, waits for its bridge, and returns host + terminal; a second launch meanwhile is refused",
    async () => {
      await withCompanion(projectConfig({ ompPath: ompWrapper, extraArgs: ["--trusted-extension", BUNDLE] }), async (t, pairing) => {
        const first = launch(t, pairing.token, { projectCwd: project, mode: "fresh" });
        const second = await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "continue" }));
        expect(second).toMatchObject({ status: 409, code: "already-live", detail: "launch in progress" });

        const res = await first;
        const body = await res.json();
        const launched = LaunchResponse.parse(body);
        cleanup.push(launched.terminal.terminalId);
        expect(res.status).toBe(200);
        expect(launched.terminal.name).toBe("omp-proj-1");
        expect(launched.host).toMatchObject({ cwd: project, attached: true });
        const pane = (await tmux.run(["display-message", "-p", "-t", launched.terminal.terminalId, "#{pane_id}\t#{pane_pid}\t#{remain-on-exit}"])).stdout.trim().split("\t");
        // `exec`: OMP is the pane's process, so the session closes when OMP exits.
        expect(launched.host.pid).toBe(Number(pane[1]));
        expect(pane[2]).not.toBe("on");
        expect(launched.host.tmux).toMatchObject({ sessionId: launched.terminal.terminalId, paneId: pane[0] });

        const terminals = TerminalsResponse.parse(await (await fetch(`${t.companion.url}/v1/terminals`, authed(pairing.token))).json()).terminals;
        expect(terminals.find((s) => s.terminalId === launched.terminal.terminalId)).toMatchObject({ owner: "omp", generation: launched.terminal.generation });
      });
    },
    60_000,
  );

  test("refusals: unconfigured cwd 403, resume outside the project's bucket 403, bridge not installed 409, resume of a live session 409, bad body 422", async () => {
    await withCompanion(projectConfig({ ompPath: ompWrapper }), async (t, pairing) => {
      expect(await errorOf(await launch(t, pairing.token, { projectCwd: "/etc", mode: "fresh" }))).toMatchObject({ status: 403, code: "forbidden" });
      expect(await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "fresh" }))).toMatchObject({
        status: 409,
        code: "extension-not-installed",
      });
      expect(await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "resume" }))).toMatchObject({ status: 422, code: "invalid-request" });
    });

    // The check follows launch.env's agent dir, where the launched OMP loads extensions (not the companion's ~/.omp).
    const emptyAgentDir = join(scratch, "agent-without-bridge");
    await withCompanion(projectConfig({ ompPath: ompWrapper, env: { PI_CODING_AGENT_DIR: emptyAgentDir } }), async (t, pairing) => {
      const refusal = await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "fresh" }));
      expect(refusal).toMatchObject({ status: 409, code: "extension-not-installed" });
      const expected = join(emptyAgentDir, "extensions/omp-mobile-bridge.js");
      expect(refusal.detail).toBe(`the OMP Mobile bridge is not installed at ${expected}; run install-extension --target ${expected} on the Mac`);
    });

    const agentDir = join(scratch, "agent-with-bridge");
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(join(agentDir, "extensions/omp-mobile-bridge.js"), "");
    const bucket = join(sessionsRoot(), encodeSessionDirName(project));
    mkdirSync(bucket, { recursive: true });
    const sessionFile = join(bucket, "live.jsonl");
    writeFileSync(sessionFile, "");
    const foreign = join(scratch, "foreign.jsonl");
    writeFileSync(foreign, "");
    await withCompanion(
      projectConfig({ ompPath: ompWrapper, env: { PI_CODING_AGENT_DIR: agentDir } }),
      async (t, pairing) => {
        const fake = FakeExtension.start({ hostsDir: t.companion.paths.hostsDir, cwd: project, sessionFile });
        try {
          expect(await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "resume", sessionFile }))).toMatchObject({
            status: 409,
            code: "already-live",
          });
          expect(await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "resume", sessionFile: join(bucket, "gone.jsonl") }))).toMatchObject({
            status: 404,
            code: "not-found",
          });
          // Existing files that are not this project's sessions are never handed to OMP.
          for (const outside of [foreign, join(sessionsRoot(), "live.jsonl"), join(bucket, "..", "..", "foreign.jsonl")]) {
            expect(await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "resume", sessionFile: outside }))).toMatchObject({
              status: 403,
              code: "forbidden",
            });
          }
        } finally {
          fake.stop({ cleanup: true });
        }
      },
    );
  });

  test("an OMP that exits before registering → 504 with its exit status, and the tmux session is removed", async () => {
    await withCompanion(projectConfig({ ompPath: "false", extensionCheck: false }), async (t, pairing) => {
      const failure = await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "fresh" }));
      expect(failure).toMatchObject({ status: 504, code: "launch-timeout" });
      expect(failure.detail).toContain("exited with status 1");
      expect((await tmux.list()).filter((s) => s.name.startsWith("omp-proj"))).toEqual([]);
    });
  });

  test("a launch that fails on an OMP older than the supported floor says so before anything else", async () => {
    const oldOmp = join(scratch, "omp-18");
    writeFileSync(oldOmp, `#!/bin/sh\n[ "$1" = "--version" ] && { echo omp/18.16.0; exit 0; }\nexit 1\n`);
    chmodSync(oldOmp, 0o755);
    await withCompanion(projectConfig({ ompPath: oldOmp, extensionCheck: false }), async (t, pairing) => {
      const failure = await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "fresh" }));
      expect(failure).toMatchObject({ status: 504, code: "launch-timeout" });
      expect(failure.detail).toStartWith("OMP 18.16.0 is older than 19.0, the oldest release OMP Mobile supports; update OMP (OMP exited with status 1");
    });
  });

  test("an OMP that never registers is killed after the timeout → 504 with the pane's last lines", async () => {
    await withCompanion(
      projectConfig({ ompPath: slowWrapper, extensionCheck: false, env: { OMPM_TEST_MARK: "m1" } }),
      async (t, pairing) => {
        const failure = await errorOf(await launch(t, pairing.token, { projectCwd: project, mode: "continue", name: "custom name" }));
        expect(failure).toMatchObject({ status: 504, code: "launch-timeout" });
        expect(failure.detail).toContain("did not register within 1s");
        expect(failure.detail).toContain(`still starting mark=m1 home=${t.home} args=--cwd ${project} -c`);
        expect((await tmux.list()).filter((s) => s.name === "custom-name")).toEqual([]);
      },
      { launchTimeoutMs: 1000 },
    );
  });
});

describe("bridgeExtensionPath (where the launched OMP loads the bridge)", () => {
  const cwd = "/work/proj";
  test("default agent dir under HOME, honouring PI_CONFIG_DIR", () => {
    expect(bridgeExtensionPath({ HOME: "/h" }, [], cwd)).toBe("/h/.omp/agent/extensions/omp-mobile-bridge.js");
    expect(bridgeExtensionPath({ HOME: "/h", PI_CONFIG_DIR: "cfg/omp" }, [], cwd)).toBe("/h/cfg/omp/agent/extensions/omp-mobile-bridge.js");
  });
  test("PI_CODING_AGENT_DIR replaces the agent dir; a relative one resolves against the launch cwd", () => {
    expect(bridgeExtensionPath({ HOME: "/h", PI_CODING_AGENT_DIR: "/a" }, [], cwd)).toBe("/a/extensions/omp-mobile-bridge.js");
    expect(bridgeExtensionPath({ HOME: "/h", PI_CODING_AGENT_DIR: "rt/agent" }, [], cwd)).toBe("/work/proj/rt/agent/extensions/omp-mobile-bridge.js");
  });
  test("a profile wins over PI_CODING_AGENT_DIR: --profile, then OMP_PROFILE, then PI_PROFILE; `default` is no profile", () => {
    const env = { HOME: "/h", PI_CODING_AGENT_DIR: "/a", OMP_PROFILE: "work", PI_PROFILE: "pi" };
    expect(bridgeExtensionPath(env, ["--profile", "cli"], cwd)).toBe("/h/.omp/profiles/cli/agent/extensions/omp-mobile-bridge.js");
    expect(bridgeExtensionPath(env, ["--profile=cli"], cwd)).toBe("/h/.omp/profiles/cli/agent/extensions/omp-mobile-bridge.js");
    expect(bridgeExtensionPath(env, [], cwd)).toBe("/h/.omp/profiles/work/agent/extensions/omp-mobile-bridge.js");
    expect(bridgeExtensionPath({ HOME: "/h", PI_PROFILE: "pi" }, [], cwd)).toBe("/h/.omp/profiles/pi/agent/extensions/omp-mobile-bridge.js");
    expect(bridgeExtensionPath({ ...env, OMP_PROFILE: "default" }, [], cwd)).toBe("/a/extensions/omp-mobile-bridge.js");
  });
});

