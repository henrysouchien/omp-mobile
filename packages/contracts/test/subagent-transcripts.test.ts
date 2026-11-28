import { describe, expect, test } from "bun:test";
import {
  CompanionRoutes,
  KnownCapabilityIds,
  OmpSubagentTranscriptDescriptor,
  OmpSubagentTranscriptListResponse,
  OmpSubagentTranscriptSnapshot,
  OmpSubagentTranscriptStatus,
  OmpSubagentTranscriptTarget,
  parseMessage,
  type Snapshot,
  type EventEnvelope,
} from "../src";
import { scope } from "./samples";

const root = { cwd: "/tmp/project with spaces", rootSessionFile: "/tmp/sessions/root.jsonl", rootLogicalSessionId: "root-uuid" };
const target = { root, agentPath: ["design-2", "design-2.OurRoster"] };
const descriptor = { target, agentId: "design-2.OurRoster", parentAgentId: "design-2", logicalSessionId: null, availability: "pending" as const };
const body = OmpSubagentTranscriptSnapshot.parse({
  ns: "omp.subagent-transcript", observationId: "view-1", target,
  logicalSessionId: null, sessionFile: null, runState: "unknown", availability: "pending",
  transcript: [], truncatedBefore: 0, updateGranularity: "persisted-message",
});
const cursor = { scope: "omp.subagent-transcript" as const, generation: "file-stream-1", position: "1", retention: "file-snapshot-replace" as const };
const snapshot: Snapshot = { t: "app.snapshot", schemaVersion: 1, scope, attachmentId: "child-attachment", cursor, completeness: "settled-snapshot", bodies: [body] };
const status: EventEnvelope = {
  t: "app.event", schemaVersion: 1, scope, attachmentId: "child-attachment", cursor: { ...cursor, position: "2" }, completeness: "incomplete",
  body: { ns: "omp.subagent-transcript-status", observationId: "view-1", state: "incomplete", code: "corrupt-source" },
};

describe("subagent transcript wire contract", () => {
  test("requests and replacement/status envelopes round-trip through existing discriminants", () => {
    const requests = [
      { t: "omp.subagent-transcript.subscribe" as const, clientOperationId: "subscribe-1", scope, observationId: "view-1", target },
      { t: "omp.subagent-transcript.unsubscribe" as const, clientOperationId: "unsubscribe-1", observationId: "view-1" },
    ];
    for (const request of requests) {
      const parsed = parseMessage(JSON.stringify(request), "client");
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.message).toEqual(request);
      expect(parseMessage(request, "server").ok).toBe(false);
    }
    for (const frame of [snapshot, status]) {
      const parsed = parseMessage(JSON.stringify(frame), "server");
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.message).toEqual(frame);
      expect(parseMessage(frame, "client").ok).toBe(false);
    }
  });

  test("directory echoes one root and preserves full stems and nullable session identity", () => {
    expect(OmpSubagentTranscriptListResponse.parse({ root, transcripts: [descriptor] })).toEqual({ root, transcripts: [descriptor] });
    expect(OmpSubagentTranscriptListResponse.safeParse({ root, transcripts: [descriptor, descriptor] }).success).toBe(false);
    expect(OmpSubagentTranscriptListResponse.safeParse({ root, transcripts: [{ ...descriptor, target: { ...target, root: { ...root, rootLogicalSessionId: "another" } } }] }).success).toBe(false);
    expect(OmpSubagentTranscriptDescriptor.safeParse({ ...descriptor, hostGeneration: "pretend-host" }).success).toBe(false);
  });

  test("each path element is a single complete stem, never an authored filesystem path", () => {
    expect(OmpSubagentTranscriptTarget.parse(target).agentPath).toEqual(["design-2", "design-2.OurRoster"]);
    for (const stem of ["", ".", "..", "a/b", "a\\b", "nul\0stem"]) {
      expect(OmpSubagentTranscriptTarget.safeParse({ root, agentPath: [stem] }).success).toBe(false);
    }
    expect(OmpSubagentTranscriptTarget.safeParse({ root, agentPath: [] }).success).toBe(false);
    expect(OmpSubagentTranscriptTarget.safeParse({ ...target, sessionFile: "/tmp/arbitrary.jsonl" }).success).toBe(false);
    expect(OmpSubagentTranscriptTarget.safeParse({ ...target, root: { ...root, cwd: "relative" } }).success).toBe(false);
  });

  test("child frames cannot enter a host cursor or invent delta/token semantics", () => {
    expect(parseMessage({ ...snapshot, cursor: { ...cursor, scope: "omp.observation" } }, "server").ok).toBe(false);
    expect(parseMessage({ ...snapshot, cursor: { ...cursor, retention: "host-snapshot-plus-deltas" } }, "server").ok).toBe(false);
    expect(parseMessage({ ...snapshot, cursor: { ...cursor, position: "not-a-position" } }, "server").ok).toBe(false);
    expect(parseMessage({ ...snapshot, bodies: [body, body] }, "server").ok).toBe(false);
    expect(parseMessage({ ...status, body }, "server").ok).toBe(false);
    expect(parseMessage({ ...snapshot, bodies: [status.body] }, "server").ok).toBe(false);
    expect(OmpSubagentTranscriptSnapshot.safeParse({ ...body, updateGranularity: "token" }).success).toBe(false);
    expect(OmpSubagentTranscriptSnapshot.safeParse({ ...body, pendingUi: [] }).success).toBe(false);
    expect(OmpSubagentTranscriptSnapshot.safeParse({ ...body, transcript: [{ id: "m1", kind: "user", text: "a", partial: false }, { id: "m1", kind: "user", text: "b", partial: false }] }).success).toBe(false);
    expect(OmpSubagentTranscriptSnapshot.safeParse({ ...body, truncatedBefore: -1 }).success).toBe(false);
  });

  test("failure codes are closed and safe diagnostic detail is bounded", () => {
    const base = { ns: "omp.subagent-transcript-status", observationId: "view-1", state: "unavailable" };
    for (const code of ["not-found", "forbidden", "stale-root", "corrupt-source", "source-too-large", "read-failed"]) {
      expect(OmpSubagentTranscriptStatus.safeParse({ ...base, code }).success).toBe(true);
    }
    expect(OmpSubagentTranscriptStatus.safeParse({ ...base, code: "finished" }).success).toBe(false);
    expect(OmpSubagentTranscriptStatus.safeParse({ ...base, code: "read-failed", detail: "x".repeat(1001) }).success).toBe(false);
    expect(OmpSubagentTranscriptStatus.safeParse({ ...base, code: "read-failed", transcript: [] }).success).toBe(false);
  });

  test("directory route encodes exactly the frozen root tuple and capability remains namespaced", () => {
    const url = new URL(CompanionRoutes.subagentTranscripts(root), "http://localhost");
    expect(url.pathname).toBe("/v1/subagent-transcripts");
    expect(Object.fromEntries(url.searchParams)).toEqual(root);
    expect(KnownCapabilityIds.ompObserveSubagentTranscript).toBe("omp.observe.subagent-transcript");
  });
});
