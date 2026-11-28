import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { LaunchResponse, type OmpObservationEvent } from "@omp-mobile/contracts";
import { TmuxAdapter } from "@omp-mobile/terminal";
import { canonicalPath } from "../src/config";
import { shellQuote } from "../src/launch";
import { authed, ompNoToolsArgs, pairDevice, scope, startTestCompanion, tmuxSocket, WsClient } from "./helpers";

// The user's real install path: the bridge (and, standing in for a real provider, the synthetic provider) sit in
// OMP's AMBIENT extensions directory `<agentDir>/extensions/`; OMP is started with no `--trusted-extension`, so it
// discovers them exactly as it discovers ~/.omp/agent/extensions/ for the user. Everything else stays disposable:
// allowlisted env (`env -i`), private agent/config/XDG dirs, empty --plugin-dir, private tmux server.
const ROOT = resolve(import.meta.dir, "../../..");
const EXTENSION = join(ROOT, "integrations/omp-extension");
const tmux = new TmuxAdapter({ socketName: tmuxSocket });

let scratch: string;
let project: string;
let agentDir: string;
let ompWrapper: string;
let terminalId: string | null = null;
let ompPid: number | null = null;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  const build = Bun.spawnSync(["bun", "run", "build"], { cwd: EXTENSION, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(`bridge build failed: ${build.stderr.toString()}`);
  const omp = Bun.which("omp");
  const tmuxBin = Bun.which("tmux");
  if (!omp || !tmuxBin) throw new Error("the ambient launch test needs `omp` and `tmux` on PATH");

  scratch = canonicalPath(mkdtempSync("/tmp/ompm-a-"));
  project = join(scratch, "proj");
  const runtime = join(scratch, "runtime");
  agentDir = join(runtime, "agent");
  for (const dir of [project, join(agentDir, "extensions"), ...["config", "tmp", "plugins", "xdg-data/omp", "xdg-state/omp", "xdg-cache/omp"].map((d) => join(runtime, d))]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(join(EXTENSION, "dist/omp-mobile-bridge.js"), join(agentDir, "extensions/omp-mobile-bridge.js"));
  copyFileSync(join(EXTENSION, "dev/synthetic-provider.ts"), join(agentDir, "extensions/ompm-synthetic-provider.ts"));
  writeFileSync(join(agentDir, "config.yml"), "startup:\n  quiet: true\n  setupWizard: false\n  checkUpdate: false\nmarketplace:\n  autoUpdate: off\n");

  const env = [
    `PATH=/usr/bin:/bin:/usr/sbin:/sbin:${dirname(tmuxBin)}`,
    "TERM=xterm-256color",
    "LANG=en_US.UTF-8",
    `TMPDIR=${runtime}/tmp`,
    `PI_CODING_AGENT_DIR=${agentDir}`,
    `PI_CONFIG_DIR=${relative(homedir(), join(runtime, "config"))}`,
    `XDG_DATA_HOME=${runtime}/xdg-data`,
    `XDG_STATE_HOME=${runtime}/xdg-state`,
    `XDG_CACHE_HOME=${runtime}/xdg-cache`,
  ].map(shellQuote);
  // Environment only: every OMP argument comes from the companion (`--cwd` + launch.extraArgs).
  ompWrapper = join(scratch, "omp-env");
  writeFileSync(
    ompWrapper,
    `#!/bin/sh\nexec /usr/bin/env -i ${env.join(" ")} OMP_MOBILE_HOME="$OMP_MOBILE_HOME" TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" ${shellQuote(omp)} "$@"\n`,
  );
  chmodSync(ompWrapper, 0o755);
});

afterAll(async () => {
  if (terminalId) await tmux.killSession(terminalId);
  await tmux.run(["kill-server"]);
  rmSync(join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid!()}`, tmuxSocket), { force: true });
  // OMP writes into its agent dir while shutting down after SIGHUP; removing scratch first would leave files behind.
  // No exit event exists for a process we did not spawn, so poll its pid (bounded), then SIGKILL a straggler.
  if (ompPid !== null) {
    for (const deadline = Date.now() + 5000; alive(ompPid) && Date.now() < deadline; ) await Bun.sleep(50);
    if (alive(ompPid)) process.kill(ompPid, "SIGKILL");
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

test(
  "OMP launched by the companion loads the AMBIENTLY installed bridge: registration, live host, prompt round trip, no load error",
  async () => {
    const extraArgs = ["--plugin-dir", join(scratch, "runtime/plugins"), "--no-skills", "--no-rules", ...ompNoToolsArgs("omp"), "--no-lsp", "--no-prewalk", "--no-title", "--model", "ompm-synthetic/local"];
    const t = await startTestCompanion({
      // `launch.env` names the agent dir, so the companion's install check looks at the ambient bundle OMP loads.
      config: { projects: [{ name: "proj", cwd: project }], launch: { ompPath: ompWrapper, extraArgs, env: { PI_CODING_AGENT_DIR: agentDir } }, sessionsDir: join(agentDir, "sessions") },
      launchTimeoutMs: 30_000,
    });
    try {
      const pairing = await pairDevice(t.companion);
      const res = await fetch(`${t.companion.url}/v1/hosts/launch`, authed(pairing.token, { method: "POST", body: JSON.stringify({ projectCwd: project, mode: "fresh" }) }));
      const body = await res.json();
      expect(res.status, JSON.stringify(body)).toBe(200);
      const launched = LaunchResponse.parse(body);
      terminalId = launched.terminal.terminalId;
      const host = launched.host;
      expect(host).toMatchObject({ cwd: project, attached: true, model: "ompm-synthetic/local" });
      ompPid = host.pid;

      // Registration on disk, in the companion's hosts dir, for the pane's own process.
      const registrations = [...new Bun.Glob(`${host.pid}-*.json`).scanSync(t.companion.paths.hostsDir)];
      expect(registrations).toHaveLength(1);

      const ws = await WsClient.open(t.companion.url, pairing.token);
      const ready = await ws.hello(pairing);
      expect(ready.host).toEqual({ available: true, hostId: host.hostId, generation: host.hostGeneration });

      ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: host.hostGeneration });
      await ws.next("app.snapshot");
      ws.send({
        t: "omp.prompt",
        clientOperationId: "prompt-1",
        scope,
        hostGeneration: host.hostGeneration,
        logicalSessionId: host.logicalSessionId,
        text: "hello from the ambient bridge",
      });
      const result = await ws.next("request.result", (m) => m.clientOperationId === "prompt-1", 10_000);
      expect(result.outcome).toBe("accepted");

      const settled = (kind: "user" | "assistant", text: string) => (m: { body: unknown }) => {
        const event = m.body as OmpObservationEvent;
        if (event.ns !== "omp.observation" || event.kind !== "transcript-append" || event.entry.partial) return false;
        const { entry } = event;
        return entry.kind === "user" ? kind === "user" && entry.text.includes(text) : entry.kind === "assistant" && kind === "assistant" && entry.markdown.includes(text);
      };
      await ws.next("app.event", settled("user", "hello from the ambient bridge"), 15_000);
      await ws.next("app.event", settled("assistant", "Synthetic local reply to: hello from the ambient bridge"), 15_000);
      ws.close();
      expect(ws.invalid).toEqual([]);

      // OMP reports extension load failures in the TUI; the pane must show none. The TUI repaints on its own
      // schedule, so wait for the reply to render before reading the whole scrollback.
      const reply = "Synthetic local reply to: hello from the ambient bridge";
      let pane = "";
      for (const deadline = Date.now() + 10_000; Date.now() < deadline && !pane.includes(reply); await Bun.sleep(200)) {
        pane = (await tmux.run(["capture-pane", "-p", "-J", "-S", "-", "-t", launched.terminal.terminalId])).stdout;
      }
      expect(pane).toContain(reply);
      expect(pane).not.toMatch(/failed to load|extension (load )?error|error loading/i);
    } finally {
      await t.close();
    }
  },
  90_000,
);
