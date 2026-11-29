/// <reference types="bun" />
import { describe, expect, test } from "bun:test";

import { ClientError, emptyObservation, PROTOCOL_MISMATCH, type ConnectionState, type ObservationState } from "@omp-mobile/client-core";
import type { OmpAgentSnapshot, OmpHostModel, OmpHostSummary, RequestResult, TranscriptEntry } from "@omp-mobile/contracts";

import {
  agentActivity,
  agentTranscriptRows,
  rosterAgentPath,
  rootOwnsRoster,
  subagentTranscriptRoot,
  subagentSourceNotice,
  subagentHistoryNotice,
  isPersistedTranscriptAppend,
  transcriptRoster,
  subagentDirectoryRosterKey,
  subagentEmptyTitle,
  subagentTranscriptAccess,
  bridgeTooOld,
  describeFileError,
  describeOutcome,
  fileLocation,
  fileSizeLabel,
  hostActivity,
  hostCommandPrompt,
  hostListDescriptor,
  hostRecency,
  hostTitle,
  modelSections,
  modelTitle,
  outcomeNeedsReading,
  refusedSendText,
  sessionRecapText,
  spokenTitle,
  subagentRun,
  unsupportedMessage,
  UPDATE_BRIDGE_TEXT,
} from "./presentation";

function result(outcome: RequestResult["outcome"], code?: string, detail?: string): RequestResult {
  return {
    t: "request.result",
    clientOperationId: "op-1" as RequestResult["clientOperationId"],
    targetGeneration: "gen-1",
    outcome,
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
  };
}

describe("file reader copy", () => {
  test("each companion refusal says what happened to that path, and only a retry that can succeed is offered", () => {
    expect(describeFileError(new ClientError("not-found", "no such file", 404), "docs/PLAN.md")).toEqual({
      title: "File not found",
      detail: "docs/PLAN.md isn't on your Mac. It may have been moved or deleted.",
      retry: true,
    });
    expect(describeFileError(new ClientError("not-found", "missing", 404), "local://plan.md").title).toBe(
      "Session file not found",
    );
    // A refusal without a reason gets the generic sentence, never one read off its detail; a refusal never retries.
    expect(describeFileError(new ClientError("forbidden", "sensitive path", 403), "./.env")).toEqual({
      title: "Can't open this file",
      detail: "The companion on your Mac won't send it to the phone.",
      retry: false,
    });
    expect(describeFileError(new ClientError("invalid-request", "docs is a directory", 422), "docs").title).toBe(
      "Can't open this path",
    );
    expect(describeFileError(new ClientError("client.network", "request failed", null), "a.ts")).toMatchObject({
      title: "Can't reach your Mac",
      retry: true,
    });
    expect(describeFileError(new ClientError(PROTOCOL_MISMATCH, "invalid response", 200), "a.ts").title).toBe(
      "Can't read this file",
    );
  });

  test("a refusal is worded by the companion's reason, never by its detail; an unknown reason gets the generic sentence", () => {
    const refused = (reason: string, detail: string, path: string) =>
      describeFileError(new ClientError("forbidden", detail, 403, reason), path);
    // The detail says "permission"/"root"/"sensitive" on purpose: the reason wins.
    expect(refused("sensitive", "permission denied", "./.env")).toEqual({
      title: "This file is private on the Mac",
      detail: "It can hold passwords or keys, so the companion never sends it to the phone.",
      retry: false,
    });
    expect(refused("outside-roots", "root", "/etc/hosts")).toEqual({
      title: "Outside the folders the phone may read",
      detail: "The phone can open files in your home folder and in your projects on the Mac.",
      retry: false,
    });
    expect(refused("outside-roots", "x", "local://../x").detail).toContain("this session's own folder");
    expect(refused("local-without-session", "outside the home directory", "local://plan.md")).toMatchObject({
      title: "Session not known on the Mac",
      retry: false,
    });
    expect(refused("permission-denied", "sensitive", "a.ts").detail).toBe("macOS doesn't let the companion read it.");
    expect(refused("unknown-root", "sensitive", "a.ts").detail).toBe(
      "This conversation's folder is no longer a project or a running session on your Mac.",
    );
    expect(refused("from-the-future", "sensitive path", "a.ts")).toEqual({
      title: "Can't open this file",
      detail: "The companion on your Mac won't send it to the phone.",
      retry: false,
    });
    expect(
      describeFileError(
        new ClientError(
          "forbidden",
          "outside the home directory and the workspace roots, and the session is not a live or saved OMP session",
          403,
        ),
        "local://plan.md",
      ).title,
    ).toBe("Can't open this file");
  });

  test("the header places a file as project · folder, and never shows a path it cannot vouch for", () => {
    const root = "/Users/me/omp-mobile";
    // Loaded: the companion's display path, under the root that holds it, named as the companion names it.
    expect(fileLocation("docs/PLAN.md", root, { path: "docs/PLAN.md", root }, [])).toBe("omp-mobile · docs");
    expect(fileLocation("README.md", root, { path: "README.md", root }, [{ name: "OMP Mobile", cwd: root }])).toBe(
      "OMP Mobile",
    );
    expect(fileLocation("~/notes/a.md", root, { path: "/Users/me/notes/a.md", root: null }, [])).toBe("~/notes");
    // Before or without an answer: `./` is the root itself, an absolute path inside the root is placed in it, and a
    // climb out of it shows nothing rather than "../../etc".
    expect(fileLocation("./.env", root, null, [])).toBe("omp-mobile");
    expect(fileLocation(`${root}/docs/a.md`, root, null, [])).toBe("omp-mobile · docs");
    expect(fileLocation("../../etc/hosts", root, null, [])).toBeNull();
    expect(fileLocation("/etc/hosts", root, null, [])).toBe("/etc");
    // A session artifact keeps one honest label whatever folder it resolves to.
    expect(fileLocation("local://plan.md", root, { path: "abc-123/local/plan.md", root: "/tmp/sessions" }, [])).toBe(
      "Session file",
    );
  });

  test("sizes round to one decimal at the unit boundaries", () => {
    expect(fileSizeLabel(1)).toBe("1 byte");
    expect(fileSizeLabel(1023)).toBe("1023 bytes");
    expect(fileSizeLabel(1024)).toBe("1 KB");
    expect(fileSizeLabel(12_700)).toBe("12.4 KB");
    expect(fileSizeLabel(1024 * 1024)).toBe("1 MB");
    expect(fileSizeLabel(3.4 * 1024 * 1024)).toBe("3.4 MB");
  });
});

describe("agentActivity", () => {
  const agent = (patch: Partial<OmpAgentSnapshot>): OmpAgentSnapshot => ({
    ns: "omp.agent",
    agentId: "ReadmeScout-2",
    parentAgentId: "Main",
    logicalSessionId: "unknown",
    role: "child",
    runState: "running",
    kind: "sub",
    status: "running",
    ...patch,
  });
  test("a running tool shows OMP's hub Current line — tool and argument preview — with elapsed before the preview", () => {
    expect(agentActivity(agent({ currentTool: "bash", currentToolArgs: "for i in 1 2 3; do sleep 1; done", elapsedMs: 19_000 }))).toBe(
      "bash · 19s · for i in 1 2 3; do sleep 1; done",
    );
    expect(agentActivity(agent({ currentTool: "bash", elapsedMs: 19_000 }))).toBe("bash · 19s");
    expect(agentActivity(agent({ currentTool: "read", currentToolArgs: "README.md" }))).toBe("read · README.md");
  });
  test("no activity without a current tool or once the agent stops running", () => {
    expect(agentActivity(agent({ currentToolArgs: "README.md", elapsedMs: 1000 }))).toBeUndefined();
    expect(agentActivity(agent({ status: "parked", runState: "idle", currentTool: "bash", currentToolArgs: "ls" }))).toBeUndefined();
  });
});

describe("describeOutcome", () => {
  test("a lost answer race reads as information, not a rejection", () => {
    expect(describeOutcome("answer", result("rejected", "interaction-not-pending"))).toBe(
      "Already answered in the terminal",
    );
  });

  test("other refusals keep the Rejected prefix and OMP's detail", () => {
    expect(describeOutcome("prompt", result("rejected", "slash-command-unsupported"))).toBe(
      "Rejected: The phone can only send commands OMP lists for this session",
    );
    expect(describeOutcome("command-thinking", result("rejected", "command-failed", "model accepts off only"))).toBe(
      "Rejected: OMP could not do that — model accepts off only",
    );
  });

  test("an action against an ended OMP names the fix, not the raw code", () => {
    expect(describeOutcome("abort", result("rejected", "stale-generation"))).toBe(
      "Rejected: That session has ended — open the new one",
    );
  });

  test("a host command sent as a prompt has its own receipt wording", () => {
    expect(describeOutcome("command", result("accepted"))).toBe("Command accepted by OMP");
  });
});

test("rejected and unknown outcomes hold the status line longer; receipts do not", () => {
  expect(outcomeNeedsReading(result("rejected", "host-busy"))).toBe(true);
  expect(outcomeNeedsReading(result("unknown"))).toBe(true);
  expect(outcomeNeedsReading(result("accepted"))).toBe(false);
  expect(outcomeNeedsReading(result("sent"))).toBe(false);
});

test("a refused Send says why: the blocker first, else the previous send still in flight", () => {
  expect(refusedSendText("Offline — reconnecting to your Mac", true)).toBe("Not sent: Offline — reconnecting to your Mac");
  expect(refusedSendText(null, true)).toBe("Not sent: Still sending the previous message");
  expect(refusedSendText(null, false)).toBe("Not sent: OMP's session is not known yet");
});

describe("hostCommandPrompt", () => {
  const commands = [
    { name: "mapping-notice", source: "extension" },
    { name: "hello", source: "file" },
  ] as const;

  test("names a listed command, with or without arguments", () => {
    expect(hostCommandPrompt("/mapping-notice", commands)).toBe("mapping-notice");
    expect(hostCommandPrompt("  /hello phone\nmore", commands)).toBe("hello");
  });

  test("is null for unlisted commands, prefixes and plain prompts", () => {
    expect(hostCommandPrompt("/rename x", commands)).toBeNull();
    expect(hostCommandPrompt("/hell", commands)).toBeNull();
    expect(hostCommandPrompt("/Hello", commands)).toBeNull();
    expect(hostCommandPrompt("/", commands)).toBeNull();
    expect(hostCommandPrompt("say /hello", commands)).toBeNull();
  });
});

describe("old bridges", () => {
  test("an old bridge's reasons, or a missing capability, ask for an update with the reason as detail", () => {
    const old = { support: "unsupported" as const, reason: "TUI builtins are not reachable from the bridge" };
    expect(bridgeTooOld(old)).toBe(true);
    expect(unsupportedMessage(old, "fallback")).toBe(
      `${UPDATE_BRIDGE_TEXT}\n\nTUI builtins are not reachable from the bridge`,
    );
    expect(bridgeTooOld({ support: "unsupported", reason: "no host API" })).toBe(true);
    expect(bridgeTooOld({ support: "unsupported", reason: "omp.command is not advertised by this host" })).toBe(true);
  });

  test("a current bridge's own refusal is shown as is", () => {
    const current = { support: "unsupported" as const, reason: "no extension API on this bridge" };
    expect(bridgeTooOld(current)).toBe(false);
    expect(unsupportedMessage(current, "fallback")).toBe("no extension API on this bridge");
    expect(bridgeTooOld({ support: "supported" })).toBe(false);
  });
});

describe("modelSections", () => {
  const models: OmpHostModel[] = [
    { id: "amazon-bedrock/claude-x", label: "Claude X", provider: "amazon-bedrock" },
    { id: "ollama/llama3:8b", provider: "ollama" },
    { id: "amazon-bedrock/nova-pro", label: "Nova Pro", provider: "amazon-bedrock" },
    { id: "ollama/qwen3.8:27b", provider: "ollama" },
    { id: "ompm-synthetic/local", label: "Local", provider: "ompm-synthetic" },
    { id: "bare-model" },
  ];

  test("groups by provider in OMP's order, with the current model's group and the current model first", () => {
    const sections = modelSections(models, "ollama/qwen3.8:27b", "");
    expect(sections.map((section) => section.provider)).toEqual(["ollama", "amazon-bedrock", "ompm-synthetic", "Other"]);
    expect(sections[0]!.data.map((model) => model.id)).toEqual(["ollama/qwen3.8:27b", "ollama/llama3:8b"]);
    expect(sections[1]!.data.map((model) => model.id)).toEqual(["amazon-bedrock/claude-x", "amazon-bedrock/nova-pro"]);
  });

  test("keeps OMP's order when the current model is not listed", () => {
    expect(modelSections(models, "gone/model", "").map((section) => section.provider)).toEqual([
      "amazon-bedrock",
      "ollama",
      "ompm-synthetic",
      "Other",
    ]);
  });

  test("search matches every word against id, name and provider, case-insensitively", () => {
    expect(modelSections(models, undefined, "  BEDROCK  pro ").flatMap((section) => section.data.map((m) => m.id))).toEqual([
      "amazon-bedrock/nova-pro",
    ]);
    expect(modelSections(models, undefined, "qwen").flatMap((section) => section.data.map((m) => m.id))).toEqual([
      "ollama/qwen3.8:27b",
    ]);
    expect(modelSections(models, undefined, "nothing-like-this")).toEqual([]);
  });

  test("titles use OMP's name, else the id without its provider prefix", () => {
    expect(modelTitle(models[0]!)).toBe("Claude X");
    expect(modelTitle(models[3]!)).toBe("qwen3.8:27b");
    expect(modelTitle(models[5]!)).toBe("bare-model");
  });
});

describe("hostTitle", () => {
  const host = (logicalSessionId: string, sessionName?: string) =>
    ({
      ns: "omp.host",
      hostGeneration: "gen-1",
      cwd: "/Users/me/labs/cwd",
      logicalSessionId,
      runState: "idle",
      ...(sessionName ? { sessionName } : {}),
    }) as unknown as OmpHostSummary;
  const prompt = { kind: "user", id: "u1", partial: false, text: "Run the  demo\nplease" } as unknown as TranscriptEntry;
  const observed = (session: string, stale: boolean): ObservationState => ({
    ...emptyObservation(host(session)),
    stale,
    transcript: [prompt],
  });

  test("an unnamed session is titled by the last prompt observed in that session", () => {
    expect(hostTitle(host("s1"), observed("s1", true))).toBe("Run the demo please");
    expect(hostTitle(host("s1"), observed("s1", false))).toBe("Run the demo please");
  });

  test("after a terminal /new the retained view's prompt is not the new session's title", () => {
    expect(hostTitle(host("s2"), observed("s1", true))).toBe("cwd");
    expect(hostTitle(host("s2", "Renamed"), observed("s1", true))).toBe("Renamed");
  });

  test("a live view is the current session even before the host list catches up", () => {
    expect(hostTitle(host("s1"), observed("s2", false))).toBe("Run the demo please");
  });
});

describe("hostActivity", () => {
  const since = "2026-09-30T11:00:00.000Z";
  const host = (patch: Partial<OmpHostSummary>) =>
    ({ ns: "omp.host", hostGeneration: "gen-1", runState: "running", queued: [], ...patch }) as unknown as OmpHostSummary;
  const live = (summary: OmpHostSummary): ObservationState => ({ ...emptyObservation(summary), stale: false });

  test("a host the companion marks as not responding says so, above running and a pending prompt", () => {
    expect(hostActivity(host({ unresponsiveSince: since }), undefined, true)).toBe("unresponsive");
    expect(hostActivity(host({ unresponsiveSince: since, awaitingInput: true }), undefined, true)).toBe("unresponsive");
    expect(hostActivity(host({}), undefined, true)).toBe("working");
  });

  test("a live observation's pushed summary wins over the polled list; offline wins over both", () => {
    // The list still carries the mark, but the host beat again and the pushed summary dropped it.
    expect(hostActivity(host({ unresponsiveSince: since }), live(host({})), true)).toBe("working");
    expect(hostActivity(host({}), live(host({ unresponsiveSince: since })), true)).toBe("unresponsive");
    expect(hostActivity(host({ unresponsiveSince: since }), undefined, false)).toBe("offline");
  });
});

describe("a session working only through its subagents", () => {
  const host = (patch: Partial<OmpHostSummary>) =>
    ({ ns: "omp.host", hostGeneration: "gen-1", runState: "idle", queued: [], ...patch }) as unknown as OmpHostSummary;
  const sub = (agentId: string, patch: Partial<OmpAgentSnapshot> = {}): OmpAgentSnapshot => ({
    ns: "omp.agent",
    agentId,
    label: agentId,
    parentAgentId: "main",
    logicalSessionId: "unknown",
    role: "child",
    runState: "running",
    kind: "sub",
    status: "running",
    ...patch,
  });
  const observed = (summary: OmpHostSummary, agents: OmpAgentSnapshot[], stale = false): ObservationState => ({
    ...emptyObservation(summary),
    agents,
    stale,
  });

  test("Home says Working while the main agent is idle and a subagent runs; idle once none does", () => {
    expect(hostActivity(host({ agentsRunning: 1 }), undefined, true)).toBe("working");
    expect(hostActivity(host({ agentsRunning: 0 }), undefined, true)).toBe("idle");
    // An older bridge reports no count: the main run state alone.
    expect(hostActivity(host({}), undefined, true)).toBe("idle");
    // The live observation's pushed summary wins over the polled list, both ways.
    expect(hostActivity(host({ agentsRunning: 1 }), observed(host({ agentsRunning: 0 }), []), true)).toBe("idle");
    expect(hostActivity(host({ agentsRunning: 0 }), observed(host({ agentsRunning: 1 }), []), true)).toBe("working");
    // A pending prompt still wins.
    expect(hostActivity(host({ agentsRunning: 1, awaitingInput: true }), undefined, true)).toBe("needs-input");
  });

  test("the subagents are named from the live roster, timed by the longest run", () => {
    const agents = [
      sub("main", { kind: "main", role: "root", parentAgentId: null }),
      sub("SuiteTrials", { currentTool: "bash", elapsedMs: 420_000 }),
      sub("Probe", { elapsedMs: 3000 }),
      // Not on OMP's badge: an advisor, a parked subagent.
      sub("Advisor", { kind: "advisor" }),
      sub("Earlier", { status: "parked", runState: "idle" }),
    ];
    expect(subagentRun(host({ agentsRunning: 2 }), observed(host({ agentsRunning: 2 }), agents))).toEqual({
      label: "Running agents… SuiteTrials, Probe",
      elapsedMs: 420_000,
    });
    expect(subagentRun(host({ agentsRunning: 1 }), observed(host({ agentsRunning: 1 }), [sub("SuiteTrials")]))).toEqual({
      label: "Running agents… SuiteTrials",
    });
  });

  test("without a live roster only the count is known; none while the main agent runs or no subagent does", () => {
    const roster = [sub("SuiteTrials", { elapsedMs: 1000 })];
    expect(subagentRun(host({ agentsRunning: 1 }), undefined)).toEqual({ label: "Running 1 agent…" });
    // A retained stale view is not trusted for names.
    expect(subagentRun(host({ agentsRunning: 2 }), observed(host({ agentsRunning: 2 }), roster, true))).toEqual({ label: "Running 2 agents…" });
    expect(subagentRun(host({ runState: "running", agentsRunning: 1 }), undefined)).toBeUndefined();
    expect(subagentRun(host({ agentsRunning: 0 }), observed(host({ agentsRunning: 0 }), roster))).toBeUndefined();
  });
});

describe("Home organization presentation", () => {
  const opened = "2026-10-30T10:00:00.000Z";
  const updated = "2026-10-30T10:05:00.000Z";
  const host = (patch: Partial<OmpHostSummary> = {}) => ({
    ns: "omp.host",
    hostGeneration: "home-gen",
    logicalSessionId: "home-session",
    sessionName: "App 10",
    cwd: "/tmp/project",
    runState: "idle",
    startedAt: opened,
    queued: [],
    ...patch,
  }) as OmpHostSummary;

  test("neutral descriptor reuses displayed title and status, exact cwd, and genuine clocks", () => {
    expect(hostListDescriptor(host({ sessionUpdatedAt: updated, awaitingInput: true }), undefined, true)).toEqual({
      id: "home-gen", title: "App 10", projectKey: "/tmp/project", projectLabel: "project",
      activity: "needs-input", updatedAt: updated, openedAt: opened,
    });
    expect(hostListDescriptor(host({ agentsRunning: 1 }), undefined, true).activity).toBe("working");
    expect(hostListDescriptor(host({ awaitingInput: true }), undefined, false).activity).toBe("offline");
    expect(hostListDescriptor(host(), undefined, true).updatedAt).toBeUndefined();
  });

  test("a freshly pushed switched session owns project/mtime, not the lagging host poll", () => {
    const next = host({ logicalSessionId: "next-session", cwd: "/tmp/next-project", sessionUpdatedAt: updated });
    const observed = { ...emptyObservation(next), stale: false };
    expect(hostListDescriptor(host(), observed, true)).toMatchObject({
      projectKey: "/tmp/next-project", projectLabel: "next-project", updatedAt: updated,
    });
    expect(hostListDescriptor(host(), { ...observed, stale: true }, true).updatedAt).toBeUndefined();
  });

  test("recency discloses Updated versus Opened fallback", () => {
    const now = Date.parse("2026-10-30T10:10:00.000Z");
    expect(hostRecency(host({ sessionUpdatedAt: updated }), now)).toBe("Updated 5m ago");
    expect(hostRecency(host(), now)).toBe("Opened 10m ago");
  });

  test("recap is normalized plain historical text without fabricated empty content", () => {
    expect(sessionRecapText({ id: "1", text: "  Fix **layout**.\n Next:   retest 🙂 ", createdAt: updated })).toBe("Fix **layout**. Next: retest 🙂");
    expect(sessionRecapText(null)).toBeUndefined();
    expect(sessionRecapText(undefined)).toBeUndefined();
  });
});
describe("subagent transcript presentation and ancestry", () => {
  const root = { cwd: "/work", rootSessionFile: "/sessions/root.jsonl", rootLogicalSessionId: "root-session" };
  const agent = (agentId: string, parentAgentId: string | null, patch: Partial<OmpAgentSnapshot> = {}): OmpAgentSnapshot => ({
    ns: "omp.agent", agentId, parentAgentId, logicalSessionId: "child-session",
    role: "child", kind: "sub", runState: "running", label: agentId, ...patch,
  });
  const main = agent("main", null, { kind: "main", role: "root", logicalSessionId: root.rootLogicalSessionId });
  const descriptor = (agentPath: string[], availability: "ready" | "pending" | "unavailable" = "ready") => ({
    target: { root, agentPath }, agentId: agentPath.at(-1)!, parentAgentId: agentPath.at(-2) ?? "main",
    logicalSessionId: null, availability,
  });

  test("requires affirmative child transcript support from each current handshake", () => {
    const connected = (operations: Extract<ConnectionState, { kind: "connected" }>["operations"]): ConnectionState => ({
      kind: "connected", grants: { ompObserve: true, terminal: false }, operations,
    });
    const supported = connected([{ id: "omp.observe.subagent-transcript", support: "supported" }]);
    const missing = connected([{ id: "files.read", support: "supported" }]);
    const unsupported = connected([{ id: "omp.observe.subagent-transcript", support: "unsupported", reason: "old companion" }]);
    const unverified = connected([{ id: "omp.observe.subagent-transcript", support: "unverified" }]);
    const reconnecting: ConnectionState = { kind: "reconnecting", attempt: 1 };
    expect(subagentTranscriptAccess(supported)).toEqual({ supported: true, unsupported: false, message: null });
    for (const connection of [missing, unsupported]) {
      expect(subagentTranscriptAccess(connection)).toEqual({
        supported: false, unsupported: true,
        message: "Update the companion on your Mac to open subagent conversations",
      });
    }
    for (const connection of [reconnecting, unverified]) {
      expect(subagentTranscriptAccess(connection)).toEqual({ supported: false, unsupported: false, message: null });
    }
    expect([supported, reconnecting, missing, supported].map((connection) => subagentTranscriptAccess(connection).supported))
      .toEqual([true, false, false, true]);
  });

  test("captures the root tuple only for the displayed session and rejects a switched roster", () => {
    const host = { cwd: root.cwd, sessionFile: root.rootSessionFile, logicalSessionId: root.rootLogicalSessionId } as OmpHostSummary;
    expect(subagentTranscriptRoot(host, root.rootLogicalSessionId)).toEqual(root);
    expect(subagentTranscriptRoot(host, "another-session")).toBeNull();
    expect(rootOwnsRoster(root, host)).toBe(true);
    expect(rootOwnsRoster(root, { ...host, logicalSessionId: "new-root" })).toBe(false);
    expect(rootOwnsRoster(root, { ...host, sessionFile: "/sessions/other.jsonl" })).toBe(false);
  });

  test("joins full dotted ids and recursive saved descendants without inventing execution state", () => {
    const child = agent("design-2.OurRoster", "main");
    const nested = agent("implementation.final", child.agentId);
    const saved = descriptor([child.agentId, "saved.only"]);
    const descriptors = [descriptor([child.agentId], "pending"), descriptor([child.agentId, nested.agentId]), saved];
    const rows = agentTranscriptRows([main, child, nested], descriptors);
    expect(rosterAgentPath(nested, [main, child, nested])).toEqual([child.agentId, nested.agentId]);
    expect(rows.map((row) => row.descriptor?.target.agentPath ?? [])).toEqual([
      [], [child.agentId], [child.agentId, nested.agentId], [child.agentId, "saved.only"],
    ]);
    expect(rows[1]!.descriptor?.availability).toBe("pending");
    expect(rows[1]!.agent?.runState).toBe("running");
    expect(rows[3]!.agent).toBeNull();
    expect(agentTranscriptRows([main, child, nested], descriptors, [child.agentId]).map((row) => row.depth)).toEqual([1, 1]);
  });

  test("advisors never receive transcript navigation and parent cycles terminate", () => {
    const advisor = agent("advisor", "main", { kind: "advisor" });
    const cycle = [agent("one", "two"), agent("two", "one")];
    expect(rosterAgentPath(advisor, [main, advisor])).toBeNull();
    expect(rosterAgentPath(cycle[0]!, cycle)).toBeNull();
    expect(agentTranscriptRows([main, advisor], []).find((row) => row.agent === advisor)?.descriptor).toBeNull();
  });

  test("pending, incomplete, stale, unavailable and truncated views say what is known", () => {
    expect(subagentSourceNotice(null, false, null)).toContain("Loading");
    expect(subagentSourceNotice({ availability: "pending", truncatedBefore: 0 }, false, null)).toContain("first saved message");
    expect(subagentHistoryNotice(12)).toBe("12 earlier entries not loaded");
    expect(subagentHistoryNotice(0)).toBeNull();
    expect(subagentSourceNotice({ availability: "ready", truncatedBefore: 12 }, false, null)).toContain("Read-only");
    expect(subagentSourceNotice({ availability: "ready", truncatedBefore: 0 }, true, null)).toContain("Last saved view");
    expect(subagentSourceNotice(null, true, { state: "incomplete", code: "corrupt-source" })).toContain("Incomplete transcript");
    expect(subagentSourceNotice(null, false, { state: "unavailable", code: "source-too-large" })).toContain("source-too-large");
  });
});

test("persisted child rewrites retire disclosures even when message ids repeat", () => {
  const entry = (id: string, text: string) => ({ id, kind: "user", text, partial: false }) as TranscriptEntry;
  const first = entry("m0", "first");
  const second = entry("m1", "second");
  const third = entry("m2", "third");
  expect(isPersistedTranscriptAppend([], [first])).toBe(true);
  expect(isPersistedTranscriptAppend([first, second], [first, second, third])).toBe(true);
  expect(isPersistedTranscriptAppend([first, second], [second, third])).toBe(true);
  expect(isPersistedTranscriptAppend([first, second], [first, entry("m1", "rewritten")])).toBe(false);
  expect(isPersistedTranscriptAppend([first, second], [first])).toBe(false);
  expect(isPersistedTranscriptAppend([first], [])).toBe(false);
});

describe("subagent directory degradation and refresh identity", () => {
  const root = { cwd: "/work", rootSessionFile: "/sessions/root.jsonl", rootLogicalSessionId: "root" };
  const agent: OmpAgentSnapshot = {
    ns: "omp.agent", agentId: "child", parentAgentId: "main", logicalSessionId: "child-session",
    role: "child", kind: "sub", runState: "running", label: "Child", elapsedMs: 100,
  };
  const host = { cwd: root.cwd, logicalSessionId: root.rootLogicalSessionId } as OmpHostSummary;
  const observed = { host, agents: [agent], stale: false };

  test("missing saved-root metadata preserves the non-stale live roster", () => {
    expect(transcriptRoster(null, observed)).toBe(observed.agents);
    expect(transcriptRoster(null, { ...observed, stale: true })).toEqual([]);
    expect(transcriptRoster(null, undefined)).toEqual([]);
    expect(transcriptRoster(root, observed)).toEqual([]);
    const matching = { ...observed, host: { ...host, sessionFile: root.rootSessionFile } };
    expect(transcriptRoster(root, matching)).toBe(matching.agents);
    expect(transcriptRoster(root, { ...matching, host: { ...matching.host, logicalSessionId: "switched" } })).toEqual([]);
  });

  test("identical and activity-only roster replacements retain the directory request key", () => {
    const key = subagentDirectoryRosterKey([agent]);
    expect(subagentDirectoryRosterKey([{ ...agent }])).toBe(key);
    expect(subagentDirectoryRosterKey([{ ...agent, elapsedMs: 5000, currentTool: "bash", label: "Renamed", task: "New activity", runState: "idle", status: "parked" }])).toBe(key);
    const another = { ...agent, agentId: "another" };
    expect(subagentDirectoryRosterKey([agent, another])).toBe(subagentDirectoryRosterKey([another, agent]));
    expect(subagentDirectoryRosterKey([{ ...agent, parentAgentId: "different-parent" }])).not.toBe(key);
    expect(subagentDirectoryRosterKey([{ ...agent, logicalSessionId: "new-child-session" }])).not.toBe(key);
    expect(subagentDirectoryRosterKey([{ ...agent, kind: "advisor" }])).not.toBe(key);
    expect(subagentDirectoryRosterKey([])).not.toBe(key);
  });

  test("a source error supersedes a retained pending snapshot's waiting title", () => {
    const pending = { availability: "pending" as const };
    expect(subagentEmptyTitle(pending, null)).toBe("Waiting for saved messages");
    expect(subagentEmptyTitle(pending, { state: "unavailable" })).toBe("Saved conversation unavailable");
    expect(subagentEmptyTitle(pending, { state: "incomplete" })).toBe("Saved conversation incomplete");
    expect(subagentEmptyTitle(null, null)).toBe("Loading saved conversation");
    expect(subagentEmptyTitle({ availability: "ready" }, null)).toBe("No saved messages");
  });
});

test("persisting a tool result enriches the same call without resetting child disclosures", () => {
  const pending = {
    kind: "tool", id: "tool:call-1", partial: true,
    call: {
      toolCallId: "call-1", toolName: "bash", args: { command: "pwd" }, phase: "pending",
      view: "bash", command: "pwd", outputTail: "", outputTruncated: false,
    },
  } satisfies Extract<TranscriptEntry, { kind: "tool" }>;
  const completed = {
    ...pending, partial: false,
    call: { ...pending.call, phase: "success", outputTail: "/work", exitCode: 0, wallTimeMs: 12 },
  } satisfies Extract<TranscriptEntry, { kind: "tool" }>;
  const reply: TranscriptEntry = { kind: "assistant", id: "m2", partial: false, markdown: "Done." };
  expect(isPersistedTranscriptAppend([pending], [completed, reply])).toBe(true);
  expect(isPersistedTranscriptAppend([pending], [completed])).toBe(true);
  expect(isPersistedTranscriptAppend([pending], [{ ...completed, call: { ...completed.call, toolCallId: "another-call" } }])).toBe(false);
  expect(isPersistedTranscriptAppend([pending], [{ ...completed, call: { ...completed.call, args: { command: "ls" } } }])).toBe(false);
  expect(isPersistedTranscriptAppend([reply], [{ ...reply, markdown: "A rewritten branch." }])).toBe(false);
});

test("spokenTitle keeps short titles and caps long ones for the screen reader", () => {
  expect(spokenTitle("Fix the login flow")).toBe("Fix the login flow");
  const exact = "a".repeat(120);
  expect(spokenTitle(exact)).toBe(exact);

  const long = "word ".repeat(1000).trim();
  const spoken = spokenTitle(long);
  expect(spoken.endsWith("word…")).toBe(true);
  expect(spoken.length).toBeLessThanOrEqual(121);
  expect(long.startsWith(spoken.slice(0, -1))).toBe(true);

  // A word that would straddle the limit is dropped whole, not cut.
  expect(spokenTitle(`${"x".repeat(115)} abcdefghij`)).toBe(`${"x".repeat(115)}…`);
  // Ending exactly on a word keeps that word.
  expect(spokenTitle(`${"x".repeat(120)} more`)).toBe(`${"x".repeat(120)}…`);

  expect(spokenTitle("y".repeat(4900))).toBe(`${"y".repeat(120)}…`);
});
