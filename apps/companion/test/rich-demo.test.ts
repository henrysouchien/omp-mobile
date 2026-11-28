/**
 * Raw frames recorded from a real OMP running the rich synthetic demo (integrations/omp-extension/dev/
 * record-raw-fixture.ts): the companion's projection of the live raw stream must converge on its projection of the
 * bridge's final raw snapshot, and carry the demo's typed rendering (thinking, Markdown, typed tool views, subagents).
 */
import { expect, jest, test } from "bun:test";
import { join } from "node:path";
import { parseIpcMessage, type IpcExtensionMessage, type OmpObservationEvent, type TranscriptEntry } from "@omp-mobile/contracts";
import { HostProjector } from "../src/projection/host-projector";

const lines = (await Bun.file(join(import.meta.dir, "fixtures", "rich-demo.ndjson")).text()).trim().split("\n");
const frames: IpcExtensionMessage[] = lines.map((line) => {
  const parsed = parseIpcMessage(line, "extension");
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.message;
});
const snapshots = frames.flatMap((f) => (f.t === "ipc.raw.snapshot.ok" ? [f] : []));
const events = frames.flatMap((f) => (f.t === "ipc.raw.event" ? [f] : []));

/** What a phone holds after the snapshot plus every `transcript-append` (an append with a known id replaces it). */
function upsert(transcript: TranscriptEntry[], entry: TranscriptEntry): TranscriptEntry[] {
  const at = transcript.findIndex((e) => e.id === entry.id);
  return at === -1 ? [...transcript, entry] : transcript.map((e, i) => (i === at ? entry : e));
}

test("the live projection of the rich demo converges on the projection of the final raw snapshot", () => {
  jest.useFakeTimers();
  try {
    const emitted: OmpObservationEvent[] = [];
    const live = new HostProjector("gen", (body) => emitted.push(body));
    live.seed(snapshots[0]!);
    let phone = live.snapshot().transcript;
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => snapshots[0]!.seq + i + 1));
    for (const event of events) {
      expect(live.apply(event.body)).toBe(false);
      jest.advanceTimersByTime(50);
    }
    jest.advanceTimersByTime(5_000);
    for (const body of emitted) if (body.kind === "transcript-append") phone = upsert(phone, body.entry);

    const settled = new HostProjector("gen", () => {});
    settled.seed(snapshots.at(-1)!);
    const expected = settled.snapshot();
    expect(live.snapshot()).toEqual(expected);
    expect(phone).toEqual(expected.transcript);
    expect(expected.runState).toBe("idle");

    const kinds = new Set(expected.transcript.map((e) => (e.kind === "tool" ? `tool:${e.call.view}` : e.kind)));
    for (const kind of ["user", "thinking", "assistant", "tool:task"]) expect(kinds).toContain(kind);
    expect([...kinds].filter((k) => k.startsWith("tool:")).length).toBeGreaterThanOrEqual(3);
    const task = expected.transcript.find((e) => e.kind === "tool" && e.call.view === "task");
    expect(task?.kind === "tool" && task.call.view === "task" && task.call.progress.length).toBeGreaterThan(0);
  } finally {
    jest.useRealTimers();
  }
});
