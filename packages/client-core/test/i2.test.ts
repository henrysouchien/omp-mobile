import { describe, expect, test } from "bun:test";
import type { OmpQueueChanged, QueuedPrompt, SavedSessionSummary } from "@omp-mobile/contracts";
import { ClientError, hostTerminalFor } from "../src";
import {
  append,
  connected,
  conversation,
  eventMsg,
  GEN,
  host,
  scope,
  snapshotMsg,
  terminalSummary,
} from "./fakes";

const tmux = { socketPath: "/private/tmp/tmux-501/default", sessionId: "$3", paneId: "%7" };
/** The host's own tmux session: the companion marks `owner: "omp"` only on the host's tmux server. */
const ompTerminal = { ...terminalSummary, owner: "omp" as const };
const ompTerminals = { status: 200, body: { terminals: [ompTerminal] } };
const steer: QueuedPrompt = { id: "q1", kind: "steer", text: "also check lint" };
const followUp: QueuedPrompt = { id: "q2", kind: "followUp", text: "then commit" };

function queueChanged(queued: QueuedPrompt[], logicalSessionId = "sess-1"): OmpQueueChanged {
  return { ns: "omp.observation", kind: "queue-changed", logicalSessionId, hostGeneration: GEN, queued };
}

const saved: SavedSessionSummary = {
  sessionFile: "/Users/me/.omp/agent/sessions/--tmp-project--/2026-09-27_abc.jsonl",
  id: "abc",
  title: "fix the build",
  firstMessage: "the build is red",
  timestamp: "2026-09-27T20:00:00.000Z",
  cwd: "/tmp/project",
  turns: 4,
  live: false,
};

describe("queued prompts", () => {
  test("snapshot seeds the queue; queue-changed replaces it in cursor order, ignoring duplicates", async () => {
    const h = await connected();
    await h.client.refreshHosts();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({ queued: [steer] })]));
    expect(h.client.store.getState().observations[GEN]?.queued).toEqual([steer]);

    h.ws.receive(eventMsg(6, queueChanged([steer, followUp])));
    h.ws.receive(eventMsg(7, queueChanged([followUp])));
    h.ws.receive(eventMsg(6, queueChanged([steer, followUp]))); // replayed older delta
    const obs = h.client.store.getState().observations[GEN];
    expect(obs?.queued).toEqual([followUp]);
    expect(obs?.host?.queued).toEqual([followUp]);
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);
  });

  test("a snapshot without a queue clears the previous one", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({ queued: [steer] })]));
    h.ws.receive(snapshotMsg(9, [conversation()]));
    expect(h.client.store.getState().observations[GEN]?.queued).toEqual([]);
  });

  test("queue-changed for another logical session drops the view and resnapshots", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({ queued: [steer] })]));
    h.ws.receive(eventMsg(6, queueChanged([followUp], "sess-2")));
    expect(h.client.store.getState().observations[GEN]).toMatchObject({
      logicalSessionId: "sess-2",
      completeness: "incomplete",
      transcript: [],
      queued: [],
    });
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(2);
  });
});

describe("prompt modes", () => {
  test("an explicit mode is forwarded on the wire", async () => {
    const h = await connected();
    void h.client.omp.prompt(GEN, "sess-1", "after this, commit", "followUp");
    void h.client.omp.prompt(GEN, "sess-1", "stop and fix", "steer");
    expect(h.ws.sentOf("omp.prompt").map((m) => m.mode)).toEqual(["followUp", "steer"]);
  });

  test("an invalid mode is rejected locally and nothing is sent", async () => {
    const h = await connected();
    const result = await h.client.omp.prompt(GEN, "sess-1", "hi", "later" as "steer");
    expect(result).toMatchObject({ outcome: "rejected", code: "client.invalid-message" });
    expect(h.ws.sentOf("omp.prompt")).toHaveLength(0);
    expect(h.client.store.getState().pendingRequests).toEqual({});
  });
});

describe("session new/switch", () => {
  test("accepted newSession clears the view, resubscribes, and the fresh snapshot settles it", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({ queued: [steer] })]));

    const pending = h.client.omp.newSession(GEN);
    const frame = h.ws.sentOf("omp.session.new")[0];
    expect(frame).toMatchObject({ scope, hostGeneration: GEN });
    const id = frame?.clientOperationId ?? "";
    expect(h.client.store.getState().pendingRequests[id]).toMatchObject({ kind: "session-new", targetGeneration: GEN });

    h.ws.receive({ t: "request.result", clientOperationId: "someone-else", targetGeneration: GEN, outcome: "accepted" });
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);
    h.ws.receive({ t: "request.result", clientOperationId: id, targetGeneration: GEN, outcome: "accepted" });
    expect(await pending).toMatchObject({ clientOperationId: id, outcome: "accepted" });
    expect(h.client.store.getState().pendingRequests).toEqual({});

    let obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ completeness: "incomplete", transcript: [], queued: [], runState: "unknown" });
    expect(h.ws.sentOf("omp.unsubscribe")).toHaveLength(1);
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(2);

    // Old-subscription stragglers are not applied before the new snapshot.
    h.ws.receive(eventMsg(6, append("old", "from sess-1")));
    expect(h.client.store.getState().observations[GEN]?.transcript).toEqual([]);
    h.ws.receive(snapshotMsg(1, [conversation({ logicalSessionId: "sess-2", transcript: [], runState: "idle" })]));
    obs = h.client.store.getState().observations[GEN];
    expect(obs).toMatchObject({ completeness: "settled-snapshot", logicalSessionId: "sess-2", stale: false, runState: "idle" });
  });

  test("rejected switchSession leaves the view untouched and does not resubscribe", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5));
    const pending = h.client.omp.switchSession(GEN, saved.sessionFile);
    const frame = h.ws.sentOf("omp.session.switch")[0];
    expect(frame).toMatchObject({ scope, hostGeneration: GEN, sessionFile: saved.sessionFile });
    h.ws.receive({
      t: "request.result",
      clientOperationId: frame?.clientOperationId ?? "",
      targetGeneration: GEN,
      outcome: "rejected",
      code: "cwd-mismatch",
    });
    expect(await pending).toMatchObject({ outcome: "rejected", code: "cwd-mismatch" });
    expect(h.client.store.getState().observations[GEN]).toMatchObject({ completeness: "settled-snapshot" });
    expect(h.client.store.getState().observations[GEN]?.transcript.map((e) => e.id)).toEqual(["m1", "m2"]);
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(1);
  });

  test("accepted switchSession on an unobserved host just resolves", async () => {
    const h = await connected();
    const pending = h.client.omp.switchSession(GEN, saved.sessionFile);
    const id = h.ws.sentOf("omp.session.switch")[0]?.clientOperationId ?? "";
    h.ws.receive({ t: "request.result", clientOperationId: id, targetGeneration: GEN, outcome: "accepted" });
    expect(await pending).toMatchObject({ outcome: "accepted" });
    expect(h.ws.sentOf("omp.subscribe")).toHaveLength(0);
    expect(h.client.store.getState().observations).toEqual({});
  });

  test("a relative session file is rejected locally", async () => {
    const h = await connected();
    expect(await h.client.omp.switchSession(GEN, "sessions/abc.jsonl")).toMatchObject({
      outcome: "rejected",
      code: "client.invalid-message",
    });
    expect(h.ws.sentOf("omp.session.switch")).toHaveLength(0);
  });
});

describe("projects and saved sessions", () => {
  test("refreshProjects stores the list; a failure keeps it and records the error", async () => {
    const h = await connected();
    const projects = [{ name: "project", cwd: "/tmp/project", liveHosts: 1 }];
    h.fetch.route("GET /v1/projects", { status: 200, body: { projects } });
    await h.client.refreshProjects();
    expect(h.client.store.getState().projects).toEqual({ items: projects, loadedAt: 0 });

    h.fetch.route("GET /v1/projects", () => null);
    await h.client.refreshProjects();
    const state = h.client.store.getState().projects;
    expect(state.items).toEqual(projects);
    expect(state.error).toStartWith("client.network");
  });

  test("listSavedSessions passes the cwd as an encoded query and validates the response", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/projects/sessions", { status: 200, body: { sessions: [saved] } });
    expect(await h.client.listSavedSessions("/tmp/my project&x")).toEqual([saved]);
    const call = h.fetch.calls.at(-1);
    expect(new URL(call?.url ?? "").searchParams.get("cwd")).toBe("/tmp/my project&x");
    expect(call?.headers.authorization).toStartWith("Bearer ");

    // A row the app cannot use is left out; the rest of the list is shown.
    h.fetch.route("GET /v1/projects/sessions", { status: 200, body: { sessions: [{ ...saved, sessionFile: "rel.jsonl" }, saved] } });
    expect(await h.client.listSavedSessions("/tmp/project")).toEqual([saved]);
    h.fetch.route("GET /v1/projects/sessions", { status: 200, body: { sessions: "none" } });
    await expect(h.client.listSavedSessions("/tmp/project")).rejects.toMatchObject({ code: "protocol-mismatch" });
  });
});

describe("launch", () => {
  const launchedHost = host({ hostGeneration: "5151-abcdef02", pid: 5151, tmux });
  const launchResponse = {
    host: launchedHost,
    terminal: { terminalId: "$3", generation: terminalSummary.generation, name: "omp-project" },
  };

  test("launch posts the request, then refreshes hosts and terminals before resolving", async () => {
    const h = await connected();
    h.fetch.route("POST /v1/hosts/launch", { status: 200, body: launchResponse });
    h.fetch.route("GET /v1/terminals", ompTerminals);
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [host(), launchedHost] } });
    const result = await h.client.launch({ projectCwd: "/tmp/project", mode: "continue" });
    expect(result).toEqual(launchResponse);
    expect(h.fetch.calls.find((c) => c.path === "/v1/hosts/launch")?.body).toEqual({ projectCwd: "/tmp/project", mode: "continue" });
    const state = h.client.store.getState();
    expect(state.hosts.items.map((x) => x.hostGeneration)).toEqual([GEN, "5151-abcdef02"]);
    expect(state.terminals.items).toEqual([ompTerminal]);
    expect(state.pendingRequests).toEqual({});
    expect(h.fetch.count("GET /v1/projects")).toBe(0);
    expect(h.client.hostTerminalFor("5151-abcdef02")).toEqual({ terminalId: "$3", generation: terminalSummary.generation });
  });

  test("launch refreshes projects too once they were loaded", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/projects", { status: 200, body: { projects: [] } });
    await h.client.refreshProjects();
    h.fetch.route("POST /v1/hosts/launch", { status: 200, body: launchResponse });
    await h.client.launch({ projectCwd: "/tmp/project", mode: "fresh" });
    expect(h.fetch.count("GET /v1/projects")).toBe(2);
  });

  test("a companion error is thrown with its code, detail and status; nothing is refreshed", async () => {
    const h = await connected();
    h.fetch.route("POST /v1/hosts/launch", {
      status: 409,
      body: { error: { code: "extension-not-installed", detail: "install the bridge extension first" } },
    });
    const error = await h.client.launch({ projectCwd: "/tmp/project", mode: "fresh" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({ code: "extension-not-installed", message: "install the bridge extension first", status: 409 });
    expect(h.fetch.count("GET /v1/hosts")).toBe(0);
    expect(h.client.store.getState().pendingRequests).toEqual({});
  });

  test("an invalid launch request is refused before any network call", async () => {
    const h = await connected();
    const calls = h.fetch.calls.length;
    await expect(h.client.launch({ projectCwd: "/tmp/project", mode: "resume" })).rejects.toMatchObject({ code: "invalid-request" });
    await expect(
      h.client.launch({ projectCwd: "/tmp/project", mode: "fresh", sessionFile: saved.sessionFile }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect(h.fetch.calls.length).toBe(calls);
  });
});

describe("hostTerminalFor", () => {
  test("matches the host's tmux session id against the listed terminals", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [host({ tmux })] } });
    h.fetch.route("GET /v1/terminals", ompTerminals);
    await h.client.refreshHosts();
    expect(h.client.hostTerminalFor(GEN)).toBeNull(); // terminals not listed yet
    await h.client.refreshTerminals();
    expect(h.client.hostTerminalFor(GEN)).toEqual({ terminalId: "$3", generation: terminalSummary.generation });
    expect(h.client.hostTerminalFor("9999-00000000")).toBeNull();
  });

  test("null when the host is not in tmux or its session is not listed", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/terminals", ompTerminals);
    await h.client.refreshTerminals();
    await h.client.refreshHosts(); // fake host has tmux: null
    expect(h.client.hostTerminalFor(GEN)).toBeNull();
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [host({ tmux: { ...tmux, sessionId: "$9" } })] } });
    await h.client.refreshHosts();
    expect(h.client.hostTerminalFor(GEN)).toBeNull();
  });

  test("a same-numbered session on another tmux server (owner not omp) never maps", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/hosts", { status: 200, body: { hosts: [host({ tmux })] } });
    await h.client.refreshHosts();
    await h.client.refreshTerminals(); // default fixture: `$3`, owner "external"
    expect(h.client.store.getState().terminals.items[0]).toMatchObject({ terminalId: "$3", owner: "external" });
    expect(h.client.hostTerminalFor(GEN)).toBeNull();
  });

  test("the observed host (kept current by omp.host events) wins over the listed one", async () => {
    const h = await connected();
    h.fetch.route("GET /v1/terminals", ompTerminals);
    await h.client.refreshHosts();
    await h.client.refreshTerminals();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [host({ tmux }), conversation()]));
    const state = h.client.store.getState();
    expect(state.hosts.items[0]?.tmux).toBeNull();
    expect(hostTerminalFor(state, GEN)).toEqual({ terminalId: "$3", generation: terminalSummary.generation });
  });
});

describe("session title", () => {
  test("a live rename on the host tick retitles the observed session; an unnamed tick keeps the title", async () => {
    const h = await connected();
    h.client.observe(GEN);
    h.ws.receive(snapshotMsg(5, [conversation({ title: "fix the build" })]));
    h.ws.receive(eventMsg(6, host({ sessionName: "ship the release" })));
    expect(h.client.store.getState().observations[GEN]?.title).toBe("ship the release");
    h.ws.receive(eventMsg(7, host()));
    expect(h.client.store.getState().observations[GEN]?.title).toBe("ship the release");
  });
});
