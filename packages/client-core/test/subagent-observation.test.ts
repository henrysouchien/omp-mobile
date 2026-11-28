import { describe, expect, test } from "bun:test";
import type { EventEnvelope, OmpSubagentTranscriptSnapshot, OmpSubagentTranscriptTarget, Snapshot } from "@omp-mobile/contracts";
import { emptySubagentObservation, markSubagentStale, reduceSubagentSnapshot, reduceSubagentStatus, subagentTranscriptKey } from "../src";
import { beginSubagentObservation } from "../src/subagent-observation";
import { scope } from "./fakes";

const target: OmpSubagentTranscriptTarget = {
  root: { cwd: "/tmp/project", rootSessionFile: "/tmp/sessions/root.jsonl", rootLogicalSessionId: "root-1" },
  agentPath: ["design-2", "design-2.OurRoster"],
};
function snapshot(position = "1", overrides: Partial<OmpSubagentTranscriptSnapshot> = {}): Snapshot {
  return {
    t: "app.snapshot", schemaVersion: 1, scope, attachmentId: "child-att",
    cursor: { scope: "omp.subagent-transcript", generation: "child-stream", retention: "file-snapshot-replace", position },
    completeness: "settled-snapshot",
    bodies: [{
      ns: "omp.subagent-transcript", observationId: "view-1", target, logicalSessionId: "child-uuid",
      sessionFile: "/tmp/sessions/root/design-2/design-2.OurRoster.jsonl", runState: "running", availability: "ready",
      transcript: [{ id: "m1", kind: "user", text: "child task", partial: false }], truncatedBefore: 7,
      updateGranularity: "persisted-message", ...overrides,
    }],
  };
}
function status(position = "2"): EventEnvelope {
  return {
    t: "app.event", schemaVersion: 1, scope, attachmentId: "child-att",
    cursor: { scope: "omp.subagent-transcript", generation: "child-stream", retention: "file-snapshot-replace", position },
    completeness: "incomplete",
    body: { ns: "omp.subagent-transcript-status", observationId: "view-1", state: "unavailable", code: "read-failed", detail: "source could not be read" },
  };
}

describe("file-backed child observation model", () => {
  test("target keys preserve root identity, ancestry and full dotted stems", () => {
    const key = subagentTranscriptKey(target);
    expect(key).toBe(subagentTranscriptKey({ agentPath: [...target.agentPath], root: { ...target.root } }));
    for (const other of [
      { ...target, agentPath: ["design-2.OurRoster"] },
      { ...target, agentPath: ["design-2", "design-2", "OurRoster"] },
      { ...target, root: { ...target.root, cwd: "/other" } },
      { ...target, root: { ...target.root, rootSessionFile: "/tmp/sessions/other.jsonl" } },
      { ...target, root: { ...target.root, rootLogicalSessionId: "other-root" } },
    ]) expect(subagentTranscriptKey(other)).not.toBe(key);
  });

  test("replacement snapshots replace branch/tool views rather than append, without inferring completion", () => {
    const first = reduceSubagentSnapshot(emptySubagentObservation(target, "view-1"), snapshot());
    expect(first).toMatchObject({ stale: false, status: null, attachmentId: "child-att", snapshot: { runState: "running", truncatedBefore: 7 } });
    const replacement = reduceSubagentSnapshot(first, snapshot("2", {
      transcript: [{ id: "r1", kind: "assistant", markdown: "rewritten branch", partial: false }],
      logicalSessionId: "rewritten-child", runState: "unknown", truncatedBefore: 0,
    }));
    expect(replacement.snapshot?.transcript.map((entry) => entry.id)).toEqual(["r1"]);
    expect(replacement.snapshot?.logicalSessionId).toBe("rewritten-child");
    expect(replacement.snapshot?.runState).toBe("unknown");
  });

  test("error and disconnect preserve last content and file-link context; next snapshot clears status", () => {
    const ready = reduceSubagentSnapshot(emptySubagentObservation(target, "view-1"), snapshot());
    const failed = reduceSubagentStatus(ready, status());
    expect(failed.snapshot).toBe(ready.snapshot);
    expect(failed).toMatchObject({ stale: true, status: { state: "unavailable", code: "read-failed" } });
    expect(markSubagentStale(failed)).toBe(failed);
    const disconnected = markSubagentStale(ready);
    expect(disconnected.snapshot).toBe(ready.snapshot);
    const recovered = reduceSubagentSnapshot(failed, snapshot("3"));
    expect(recovered.stale).toBe(false);
    expect(recovered.status).toBeNull();
  });

  test("pending is a fresh honest source state with no invented child UUID or session path", () => {
    const pending = reduceSubagentSnapshot(emptySubagentObservation(target, "view-1"), snapshot("1", {
      logicalSessionId: null, sessionFile: null, availability: "pending", transcript: [], runState: "running",
    }));
    expect(pending).toMatchObject({ stale: false, status: null, snapshot: { availability: "pending", logicalSessionId: null, sessionFile: null } });
  });

  test("duplicates, old cursors, other targets, streams and attachments cannot replace the view", () => {
    const ready = reduceSubagentSnapshot(emptySubagentObservation(target, "view-1"), snapshot("9007199254740993"));
    expect(reduceSubagentSnapshot(ready, snapshot("9007199254740992"))).toBe(ready);
    expect(reduceSubagentSnapshot(ready, snapshot("9007199254740993"))).toBe(ready);
    expect(reduceSubagentSnapshot(ready, { ...snapshot("9007199254740994"), attachmentId: "another-att" })).toBe(ready);
    const wrongStream = snapshot("9007199254740994");
    expect(reduceSubagentSnapshot(ready, { ...wrongStream, cursor: { ...wrongStream.cursor, generation: "another-stream" } })).toBe(ready);
    expect(reduceSubagentSnapshot(ready, snapshot("9007199254740994", { target: { ...target, agentPath: ["another"] } }))).toBe(ready);
    expect(reduceSubagentSnapshot(ready, snapshot("9007199254740994", { observationId: "retired-view" }))).toBe(ready);
    expect(reduceSubagentStatus(ready, status("2"))).toBe(ready);
  });

  test("reconnect changes the correlation fence while retaining the view until its fresh attachment", () => {
    const first = reduceSubagentSnapshot(emptySubagentObservation(target, "view-1"), snapshot());
    const reconnect = beginSubagentObservation(first, "view-2");
    expect(reconnect).toMatchObject({ stale: true, cursor: null, attachmentId: null });
    expect(reconnect.snapshot).toBe(first.snapshot);
    expect(reduceSubagentSnapshot(reconnect, snapshot("3"))).toBe(reconnect);
    expect(reduceSubagentStatus(reconnect, status("3"))).toBe(reconnect);
    const next = snapshot("1", { observationId: "view-2" });
    const fresh = reduceSubagentSnapshot(reconnect, { ...next, attachmentId: "fresh-att", cursor: { ...next.cursor, generation: "fresh-stream" } });
    expect(fresh).toMatchObject({ stale: false, observationId: "view-2", attachmentId: "fresh-att", cursor: { generation: "fresh-stream" } });
  });
});
