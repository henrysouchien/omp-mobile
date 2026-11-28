/**
 * End to end through the raw path: a real OMP TUI (scripts/dev-omp.sh, private `tmux -L ompm-dev`, synthetic rich
 * demo) with the repo's raw bridge, this companion's registry + projection, and a phone-side WebSocket. The phone's
 * live view (snapshot + every `transcript-append`) must equal a fresh snapshot once the demo settled.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { OmpConversationSnapshot, PairResponse, TranscriptEntry } from "@omp-mobile/contracts";
import { pairDevice, scope, startTestCompanion, WsClient, type TestCompanion } from "./helpers";

const repoRoot = join(import.meta.dir, "..", "..", "..");
const script = join(repoRoot, "scripts", "dev-omp.sh");
const ompBin = process.env.OMP_BIN || Bun.which("omp");
const missing = !ompBin ? "omp binary not found (set OMP_BIN)" : !Bun.which("tmux") ? "tmux not found" : undefined;
if (missing) console.warn(`[companion rich-demo-live] SKIPPED: ${missing}`);

function upsert(transcript: TranscriptEntry[], entry: TranscriptEntry): TranscriptEntry[] {
  const at = transcript.findIndex((e) => e.id === entry.id);
  return at === -1 ? [...transcript, entry] : transcript.map((e, i) => (i === at ? entry : e));
}

describe.skipIf(Boolean(missing))("rich demo through a real raw bridge", () => {
  // Short base path: bridge socket paths must fit macOS sun_path (103 bytes).
  const base = mkdtempSync("/tmp/ompm-cl-");
  const name = `crich-${process.pid}`;
  let t: TestCompanion;
  let pairing: PairResponse;

  beforeAll(async () => {
    t = await startTestCompanion();
    pairing = await pairDevice(t.companion);
    const proc = Bun.spawn([script, name], {
      env: {
        ...process.env,
        OMP_MOBILE_HOME: t.home,
        OMP_MOBILE_DEV_ROOT: base,
        OMP_BIN: ompBin ?? "",
        OMPM_SYNTHETIC_SCRIPT: "rich",
        OMPM_TOOLS: "bash,read,write,edit,grep,glob,task",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`dev-omp.sh failed (${code}): ${stderr}${stdout}`);
  }, 45_000);

  afterAll(async () => {
    Bun.spawnSync([script, "--stop", name], { stdout: "ignore", stderr: "ignore" });
    await t?.close();
    rmSync(base, { recursive: true, force: true });
  });

  test("the phone's live transcript of a demo run equals the settled snapshot, with typed thinking, tools and subagents", async () => {
    await t.companion.hosts.scan();
    const [host] = t.companion.hosts.list();
    const ws = await WsClient.open(t.companion.url, pairing.token);
    await ws.hello(pairing);
    ws.send({ t: "omp.subscribe", clientOperationId: "sub-1", scope, hostGeneration: host!.hostGeneration });
    const first = await ws.next("app.snapshot");
    let phone = (first.bodies[0] as OmpConversationSnapshot).transcript;

    ws.send({ t: "omp.prompt", clientOperationId: "demo", scope, hostGeneration: host!.hostGeneration, logicalSessionId: host!.logicalSessionId, text: "run the demo" });
    expect((await ws.next("request.result", (r) => r.clientOperationId === "demo")).outcome).toMatch(/^(accepted|sent)$/);
    // The subagent reports back as a follow-up turn; the demo is over when that turn's run goes idle.
    await ws.next(
      "app.event",
      (e) => e.body.ns === "omp.observation" && e.body.kind === "transcript-append" && e.body.entry.kind === "assistant" && !e.body.entry.partial && e.body.entry.markdown.includes("subagent reported back"),
      90_000,
    );
    await ws.next("app.event", (e) => e.body.ns === "omp.observation" && e.body.kind === "run-state" && e.body.runState === "idle", 20_000);
    for (const message of ws.messages) {
      if (message.t === "app.event" && message.body.ns === "omp.observation" && message.body.kind === "transcript-append") phone = upsert(phone, message.body.entry);
    }

    ws.send({ t: "omp.subscribe", clientOperationId: "sub-2", scope, hostGeneration: host!.hostGeneration });
    const settled = (await ws.next("app.snapshot")).bodies[0] as OmpConversationSnapshot;
    expect(phone).toEqual(settled.transcript);
    const kinds = new Set(settled.transcript.map((e) => (e.kind === "tool" ? `tool:${e.call.view}` : e.kind)));
    for (const kind of ["user", "thinking", "assistant", "tool:bash", "tool:read", "tool:edit", "tool:grep", "tool:task"]) expect(kinds).toContain(kind);
    const task = settled.transcript.find((e) => e.kind === "tool" && e.call.view === "task");
    expect(task?.kind === "tool" && task.call.view === "task" && task.call.progress.map((p) => [p.id, p.status])).toEqual([["ReadmeScout", "completed"]]);
    ws.close();
    expect(ws.invalid).toEqual([]);
  }, 150_000);
});
