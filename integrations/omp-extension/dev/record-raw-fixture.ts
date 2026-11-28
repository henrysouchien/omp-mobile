#!/usr/bin/env bun
/**
 * Records the raw bridge wire of one rich demo run for the companion's projection tests:
 *
 *   bun integrations/omp-extension/dev/record-raw-fixture.ts [out.ndjson]
 *
 * Starts a disposable OMP through scripts/dev-omp.sh (tmux -L ompm-dev, session `ompm-fixture`, rich synthetic
 * script, real tools, runtime and OMP_MOBILE_HOME under a fresh /tmp dir), connects to its bridge socket, sends
 * `ipc.hello`, `ipc.raw.snapshot`, `ipc.subscribe` and the prompt `demo`, and keeps every line the bridge sends
 * until the demo's background-subagent follow-up turn ended and a final `ipc.raw.snapshot` was answered. The
 * lines are written as received, except that the local login name becomes `user` (default
 * apps/companion/test/fixtures/rich-demo.ndjson), then the OMP is stopped.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { HostRegistration, parseIpcMessage, type IpcExtensionMessage } from "@omp-mobile/contracts";
import { LineDecoder } from "../src/ndjson";

const NAME = "ompm-fixture";
const TIMEOUT_MS = 180_000;
/** Closing text of the rich demo's follow-up turn (dev/synthetic-provider.ts demoTurn step 3). */
const FOLLOW_UP_MARKER = "subagent reported back";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const script = join(repoRoot, "scripts", "dev-omp.sh");
const out = process.argv[2] ?? join(repoRoot, "apps", "companion", "test", "fixtures", "rich-demo.ndjson");
// Short base path: the socket path must fit macOS sun_path (103 bytes).
const base = mkdtempSync("/tmp/ompm-fx-");

const launched = Bun.spawnSync([script, NAME], {
  env: {
    ...process.env,
    OMP_MOBILE_HOME: join(base, "home"),
    OMP_MOBILE_DEV_ROOT: base,
    OMPM_SYNTHETIC_SCRIPT: "rich",
    OMPM_TOOLS: "bash,read,write,edit,grep,glob,task",
    OMPM_SYNTHETIC_START_DELAY_MS: "0",
  },
  stdout: "pipe",
  stderr: "pipe",
});
if (launched.exitCode !== 0) {
  rmSync(base, { recursive: true, force: true });
  throw new Error(`dev-omp.sh failed (${launched.exitCode}): ${launched.stderr.toString()}${launched.stdout.toString()}`);
}
const registrationPath = /registration:\s+(\S+)/.exec(launched.stdout.toString())?.[1];

try {
  if (!registrationPath) throw new Error(`no registration path in:\n${launched.stdout.toString()}`);
  const registration = HostRegistration.parse(JSON.parse(readFileSync(registrationPath, "utf8")));
  const lines: string[] = [];
  const frames: IpcExtensionMessage[] = [];
  const invalid: string[] = [];
  const decoder = new LineDecoder();
  let wake = () => {};
  const socket = await Bun.connect({
    unix: registration.socketPath,
    socket: {
      data: (_socket, chunk) => {
        for (const line of decoder.push(chunk)) {
          lines.push(line);
          const parsed = parseIpcMessage(line, "extension");
          if (parsed.ok) frames.push(parsed.message);
          else invalid.push(`${parsed.error} :: ${line.slice(0, 500)}`);
        }
        wake();
      },
    },
  });
  const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
  const deadline = Date.now() + TIMEOUT_MS;
  const waitFor = async (label: string, done: () => boolean) => {
    while (!done()) {
      if (invalid.length > 0) throw new Error(`invalid bridge frames:\n${invalid.join("\n")}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };

  send({ t: "ipc.hello", protocol: 1 });
  send({ t: "ipc.raw.snapshot" });
  send({ t: "ipc.subscribe" });
  await waitFor("the first snapshot", () => frames.some((f) => f.t === "ipc.raw.snapshot.ok"));
  const first = frames.find((f) => f.t === "ipc.raw.snapshot.ok");
  if (first?.t !== "ipc.raw.snapshot.ok") throw new Error("unreachable");
  send({ t: "ipc.prompt", clientOperationId: "fixture-demo", logicalSessionId: first.logicalSessionId, text: "demo" });

  // The demo's task subagent runs in the background; its result arrives as a follow-up turn that ends the demo.
  const followUpEnded = () => {
    let followUp = false;
    for (const frame of frames) {
      if (frame.t !== "ipc.raw.event" || frame.body.kind !== "session") continue;
      const event = frame.body.event;
      if (event.type === "message_end" && JSON.stringify(event.message ?? null).includes(FOLLOW_UP_MARKER)) followUp = true;
      if (followUp && event.type === "agent_end") return true;
    }
    return false;
  };
  await waitFor("the demo's follow-up turn to end", followUpEnded);
  const mark = frames.length;
  send({ t: "ipc.raw.snapshot" });
  await waitFor("the final snapshot", () => frames.slice(mark).some((f) => f.t === "ipc.raw.snapshot.ok"));
  socket.end();
  if (invalid.length > 0) throw new Error(`invalid bridge frames:\n${invalid.join("\n")}`);

  mkdirSync(dirname(out), { recursive: true });
  // A fixture is the same whoever records it: tool output (`ls -la` owners, home paths) names the local login.
  const login = new RegExp(`\\b${userInfo().username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
  writeFileSync(out, `${lines.map((line) => line.replace(login, "user")).join("\n")}\n`);
  const counts: Record<string, number> = {};
  for (const frame of frames) {
    const key = frame.t === "ipc.raw.event" ? `raw.${frame.body.kind}${frame.body.kind === "session" ? `.${frame.body.event.type}` : ""}` : frame.t;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  console.log(`wrote ${lines.length} frames to ${out}`);
  console.log(JSON.stringify(counts, null, 2));
} finally {
  Bun.spawnSync([script, "--stop", NAME], { stdout: "ignore", stderr: "ignore" });
  rmSync(base, { recursive: true, force: true });
}
