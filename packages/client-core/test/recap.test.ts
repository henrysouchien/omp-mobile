import { describe, expect, test } from "bun:test";
import type { OmpAgentSnapshot, OmpHostSummary, TranscriptEntry } from "@omp-mobile/contracts";
import {
  deriveRecapFooter,
  emptyObservation,
  reduceEvent,
  reduceSnapshot,
  type ObservationState,
  type RecapFooterFlags,
} from "../src";
import { conversation, eventMsg, host, snapshotMsg } from "./fakes";

const earlier = "2026-10-30T10:00:00.000Z";
const later = "2026-10-30T10:00:02.000Z";
const newest = "2026-10-30T10:00:04.000Z";
const flags: RecapFooterFlags = { pendingSend: false, queuedWork: false };
const message = (timestamp: string | undefined = earlier): TranscriptEntry => ({
  id: "answer",
  kind: "assistant",
  markdown: "Finished the investigation.",
  partial: false,
  ...(timestamp === undefined ? {} : { timestamp }),
});
const observed = (extra: Partial<ObservationState> = {}, hostExtra: Partial<OmpHostSummary> = {}): ObservationState => {
  const summary = host({ latestRecap: { id: "42", text: "Investigated the deployment issue.", createdAt: later }, ...hostExtra });
  return {
    ...emptyObservation(summary),
    stale: false,
    completeness: "settled-snapshot",
    runState: "idle",
    transcript: [message()],
    ...extra,
  };
};
const agent = (extra: Partial<OmpAgentSnapshot> = {}): OmpAgentSnapshot => ({
  ns: "omp.agent",
  agentId: "child-1",
  parentAgentId: "main",
  logicalSessionId: "sess-1",
  role: "child",
  runState: "running",
  kind: "sub",
  status: "running",
  ...extra,
});

describe("deriveRecapFooter", () => {
  test("returns plain text only for a fresh complete idle session with a strictly later persisted recap", () => {
    expect(deriveRecapFooter(observed(), flags)).toBe("Investigated the deployment issue.");
    const text = "Résumé\n調査済み 🧭 **plain text**";
    expect(deriveRecapFooter(observed({}, { latestRecap: { id: "43", text, createdAt: later } }), flags)).toBe(text);
    expect(deriveRecapFooter(null, flags)).toBeNull();
    expect(deriveRecapFooter(undefined, flags)).toBeNull();
  });

  test("a real summary-only live event can reveal a recap after a settled snapshot", () => {
    const summary = host({ latestRecap: null });
    const snapshot = snapshotMsg(1, [summary, conversation({ runState: "idle", transcript: [message()] })]);
    if (snapshot.t !== "app.snapshot") throw new Error("Expected a snapshot fixture");
    const settled = reduceSnapshot(emptyObservation(summary), snapshot);
    expect(settled.completeness).toBe("settled-snapshot");
    expect(deriveRecapFooter(settled, flags)).toBeNull();

    const update = eventMsg(2, host({
      latestRecap: { id: "42", text: "Newly persisted recap.", createdAt: later },
    }));
    if (update.t !== "app.event") throw new Error("Expected an event fixture");
    const outcome = reduceEvent(settled, update);
    expect(outcome.resnapshot).toBe(false);
    expect(outcome.state.completeness).toBe("live-partial");
    expect(outcome.state.transcript).toBe(settled.transcript);
    expect(deriveRecapFooter(outcome.state, flags)).toBe("Newly persisted recap.");

    const append = eventMsg(3, {
      ns: "omp.observation",
      kind: "transcript-append",
      hostGeneration: summary.hostGeneration,
      logicalSessionId: summary.logicalSessionId,
      entry: { ...message(newest), id: "new-answer" },
    });
    if (append.t !== "app.event") throw new Error("Expected an event fixture");
    const newer = reduceEvent(outcome.state, append).state;
    expect(newer.completeness).toBe("live-partial");
    expect(newer.runState).toBe("idle");
    expect(deriveRecapFooter(newer, flags)).toBeNull();
  });

  test("missing, null or blank recaps create no footer", () => {
    for (const latestRecap of [undefined, null, { id: "42", text: " \n\t", createdAt: later }]) {
      expect(deriveRecapFooter(observed({}, { latestRecap }), flags)).toBeNull();
    }
  });

  test("requires fresh observations with known tails and matching host/session identity", () => {
    const cases: Partial<ObservationState>[] = [
      { stale: true },
      { error: "forbidden" },
      { completeness: "unknown" },
      { completeness: "incomplete" },
      { host: null },
      { logicalSessionId: null },
      { logicalSessionId: "another-session" },
    ];
    for (const extra of cases) expect(deriveRecapFooter(observed(extra), flags)).toBeNull();
    expect(deriveRecapFooter(observed({}, { attached: false }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({}, { unresponsiveSince: earlier }), flags)).toBeNull();
  });

  test("main idle must agree in both host and observation; unknown is not completed", () => {
    for (const runState of ["unknown", "running"] as const) {
      expect(deriveRecapFooter(observed({ runState }), flags)).toBeNull();
      expect(deriveRecapFooter(observed({}, { runState }), flags)).toBeNull();
    }
  });

  test("running children suppress the footer even while the main agent is idle", () => {
    expect(deriveRecapFooter(observed({}, { agentsRunning: 1 }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ agents: [agent()] }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ agents: [agent({ runState: "idle" })] }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ agents: [agent({ status: "idle" })] }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ agents: [agent({ runState: "idle", status: "parked" })] }), flags))
      .toBe("Investigated the deployment issue.");
    // Parked read-only advisors are not working subagents.
    expect(deriveRecapFooter(observed({ agents: [agent({ kind: "advisor" })] }), flags))
      .toBe("Investigated the deployment issue.");
  });

  test("all authoritative and composition pending/queued work hides the footer", () => {
    const pendingUi: ObservationState["pendingUi"] = [{
      id: "approval", kind: "tool-approval", title: "Allow write?", answerable: false, backendExpiresAt: null,
    }];
    const queued: ObservationState["queued"] = [{ id: "queued", kind: "followUp", text: "Next task" }];
    expect(deriveRecapFooter(observed({ pendingUi }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ queued }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({}, { queued }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({}, { awaitingInput: true }), flags)).toBeNull();
    expect(deriveRecapFooter(observed(), { ...flags, pendingSend: true })).toBeNull();
    expect(deriveRecapFooter(observed(), { ...flags, queuedWork: true })).toBeNull();
  });

  test("compaction and partial transcript work hide the footer", () => {
    expect(deriveRecapFooter(observed({}, { activity: { verb: "Compacting…", startedAt: earlier } }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ transcript: [{ ...message(), partial: true }] }), flags)).toBeNull();
    for (const phase of ["pending", "running", "partial"] as const) {
      const tool: TranscriptEntry = {
        id: "tool:call", kind: "tool", partial: false, timestamp: earlier,
        call: { view: "bash", toolName: "bash", toolCallId: "call", args: {}, phase,
          command: "echo example", outputTail: "", outputTruncated: false },
      };
      expect(deriveRecapFooter(observed({ transcript: [tool] }), flags)).toBeNull();
    }
    const compaction: TranscriptEntry = {
      id: "compact", kind: "compaction", partial: true, timestamp: earlier, summary: "Maintenance", tokensBefore: 100,
    };
    expect(deriveRecapFooter(observed({ transcript: [compaction] }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ transcript: [{ ...compaction, partial: false }] }), flags))
      .toBe("Investigated the deployment issue.");
  });

  test("compares at second precision, including offsets; exact and same-second ties are ambiguous", () => {
    for (const createdAt of [earlier, "2026-10-30T10:00:00.999Z", "2026-10-30T12:00:00.999+02:00"]) {
      expect(deriveRecapFooter(observed({}, { latestRecap: { id: "42", text: "Recap", createdAt } }), flags)).toBeNull();
    }
    const state = observed({ transcript: [message("2026-10-30T10:00:00.999Z")] }, {
      latestRecap: { id: "42", text: "Next second", createdAt: "2026-10-30T12:00:01+02:00" },
    });
    expect(deriveRecapFooter(state, flags)).toBe("Next second");
  });

  test("uses the newest raw transcript timestamp, not the final array element or visible/folded rows", () => {
    const hidden: TranscriptEntry = {
      id: "reasoning", kind: "thinking", text: "Hidden reasoning", proseOnly: true, hidden: true,
      partial: false, timestamp: newest,
    };
    expect(deriveRecapFooter(observed({ transcript: [hidden, message()] }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({ transcript: [message(), hidden] }), flags)).toBeNull();
  });

  test("invalid or missing authoritative timestamps, or no transcript tail, cannot establish freshness", () => {
    expect(deriveRecapFooter(observed({ transcript: [] }), flags)).toBeNull();
    const untimed = message();
    delete untimed.timestamp;
    for (const transcript of [[untimed], [message(), untimed], [message("invalid")], [message("2026-02-30T10:00:00Z")]]) {
      expect(deriveRecapFooter(observed({ transcript }), flags)).toBeNull();
    }
    for (const createdAt of ["invalid", "", "2026-02-30T10:00:00Z"]) {
      expect(deriveRecapFooter(observed({}, { latestRecap: { id: "42", text: "Recap", createdAt } }), flags)).toBeNull();
    }
    expect(deriveRecapFooter(observed({}, { activity: { verb: "Working", startedAt: "invalid" } }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({}, { activity: { verb: "Working" } }), flags)).toBeNull();
  });

  test("a newer authoritative activity timestamp suppresses an older recap even after idle", () => {
    const activity = { verb: "Investigating", startedAt: newest };
    expect(deriveRecapFooter(observed({}, { activity }), flags)).toBeNull();
    expect(deriveRecapFooter(observed({}, { activity: { ...activity, startedAt: earlier } }), flags))
      .toBe("Investigated the deployment issue.");
  });

  test("new work then idle does not resurrect a recap older than that work; a newer summary alone can show", () => {
    const state = observed();
    expect(deriveRecapFooter(state, flags)).toBe("Investigated the deployment issue.");
    const transcript: TranscriptEntry[] = [...state.transcript, {
      id: "new-prompt", kind: "user", partial: false, text: "Investigate another issue", timestamp: newest,
    }];
    const working = { ...state, runState: "running" as const, transcript };
    expect(deriveRecapFooter(working, flags)).toBeNull();
    const idle = { ...working, runState: "idle" as const };
    expect(deriveRecapFooter(idle, flags)).toBeNull();
    const refreshed = { ...idle, host: { ...idle.host!, latestRecap: {
      id: "43", text: "Investigated both issues.", createdAt: "2026-10-30T10:00:05Z",
    } } };
    expect(deriveRecapFooter(refreshed, flags)).toBe("Investigated both issues.");
    expect(refreshed.transcript).toBe(idle.transcript);
  });

  test("session switching cannot borrow the previous session's footer", () => {
    const prior = observed();
    const switching = { ...prior, logicalSessionId: "sess-2", completeness: "incomplete" as const };
    expect(deriveRecapFooter(switching, flags)).toBeNull();
    expect(deriveRecapFooter({ ...switching, completeness: "settled-snapshot" }, flags)).toBeNull();
    const newSession = observed({ logicalSessionId: "sess-2" }, { logicalSessionId: "sess-2", latestRecap: null });
    expect(deriveRecapFooter(newSession, flags)).toBeNull();
  });

  test("is deterministic and does not mutate the observation, transcript, recap, or composition flags", () => {
    const state = observed();
    const before = JSON.stringify(state);
    Object.freeze(state.host!.latestRecap!);
    Object.freeze(state.host!);
    Object.freeze(state.transcript[0]!);
    Object.freeze(state.transcript);
    Object.freeze(state);
    Object.freeze(flags);
    expect(deriveRecapFooter(state, flags)).toBe("Investigated the deployment issue.");
    expect(deriveRecapFooter(state, flags)).toBe("Investigated the deployment issue.");
    expect(JSON.stringify(state)).toBe(before);
  });
});
