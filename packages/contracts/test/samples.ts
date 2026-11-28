import type {
  AnyIpcMessage,
  AnyMessage,
  HostRegistration,
  IpcMessageType,
  CapabilitiesManifest,
  Cursor,
  FileReadResponse,
  MessageType,
  OmpAgentSnapshot,
  OmpConversationSnapshot,
  OmpHostSummary,
  OmpSessionRecap,
  PendingUiEntry,
  Scope,
  TerminalSummary,
} from "../src";

export const scope: Scope = { product: "omp", environment: "mac-studio", principal: "me" };
export const cursor: Cursor = {
  scope: "omp.observation",
  generation: "host-gen-1",
  position: "42",
  retention: "host-snapshot-plus-deltas",
};
export const credential = "q".repeat(43);

export const agent: OmpAgentSnapshot = {
  ns: "omp.agent",
  agentId: "main",
  parentAgentId: null,
  logicalSessionId: "sess-1",
  role: "root",
  runState: "idle",
};

export const capabilities: CapabilitiesManifest = {
  schema: "omp-mobile.capabilities",
  schemaVersion: 1,
  product: "omp",
  hostGeneration: "host-gen-1",
  protocol: { companion: 1 },
  operations: [
    { id: "omp.observe.conversation", support: "supported" },
    { id: "omp.prompt", support: "unsupported", reason: "D1 is read-only" },
    { id: "terminal.attach", support: "supported" },
  ],
  authRequirements: ["paired-device", "terminal-permission"],
  historyScope: "live-host-session",
  replay: { scope: "join-snapshot", retention: "in-memory-host" },
  disconnect: "host-continues",
  concurrentClients: "unverified",
  interactionRecovery: "unverified",
  submissionGuarantees: "none",
  rendererAvailable: true,
};

export const conversation: OmpConversationSnapshot = {
  ns: "omp.conversation",
  logicalSessionId: "sess-1",
  hostGeneration: "host-gen-1",
  title: "Fix the build",
  runState: "running",
  agents: [agent, { ...agent, agentId: "task-1", parentAgentId: "main", role: "child", runState: "running" }],
  transcript: [
    { id: "m1", kind: "user", text: "hello", partial: false },
    { id: "m2", kind: "assistant", markdown: "hi", partial: true },
  ],
  truncatedBefore: 0,
  pendingUi: [
    {
      id: "tool-call-9",
      kind: "tool-approval",
      title: "Allow bash?",
      detail: "rm -rf build",
      options: ["approve", { label: "deny", description: "keep files" }],
      answerable: false,
      backendExpiresAt: null,
    },
  ],
  queued: [{ id: "q1", kind: "steer", text: "also run lint" }],
};

export const hostSummary: OmpHostSummary = {
  ns: "omp.host",
  hostId: "host-1",
  hostGeneration: "host-gen-1",
  pid: 4242,
  ompVersion: "18.3.5",
  cwd: "/Users/me/project",
  startedAt: "2026-09-27T21:08:00.000Z",
  attached: true,
  logicalSessionId: "sess-1",
  runState: "idle",
  capabilities,
  tmux: { socketPath: "/private/tmp/tmux-501/default", sessionId: "$3", paneId: "%7" },
  sessionFile: "/Users/me/.omp/agent/sessions/--Users-me-project--/2026-09-27T21-08-00_abc.jsonl",
  blocked_since: null,
  queued: [],
  commands: [{ name: "review", description: "Review the diff", source: "extension" }],
  thinkingLevels: ["off", "low", "medium", "high"],
};

export const sessionRecap: OmpSessionRecap = {
  id: "9007199254740993",
  text: "The build is fixed. Next, review the changes.",
  createdAt: "2026-09-27T21:10:00.000Z",
};

export const enrichedHostSummary: OmpHostSummary = {
  ...hostSummary,
  latestRecap: sessionRecap,
  sessionUpdatedAt: "2026-09-27T21:09:00.000Z",
};

export const terminalSummary: TerminalSummary = {
  terminalId: "ompm-a",
  generation: "$3",
  name: "ompm-a",
  kind: "tmux-session",
  windows: 1,
  attachedClients: 0,
  created: "2026-09-27T21:08:00Z",
  status: "detached",
  owner: "companion",
};

export const textFile: FileReadResponse = {
  path: "docs/README.md",
  absolutePath: "/Users/me/project/docs/README.md",
  root: "/Users/me/project",
  size: 18,
  modifiedAt: "2026-09-27T21:08:00.000Z",
  revision: "3f2a9c01d4e5b6a7",
  content: { kind: "text", text: "# Title\n\nHello.\n\n", truncated: false },
};

export const binaryFile: FileReadResponse = {
  path: "/Users/me/Pictures/logo.png",
  absolutePath: "/Users/me/Pictures/logo.png",
  root: null,
  size: 2048,
  modifiedAt: "2026-09-27T21:08:00.000Z",
  revision: "9b1c2d3e4f5a6b7c",
  content: { kind: "binary" },
};

/** One valid sample per wire message type; the mapped type keeps the list exhaustive over `MessageType`. */
export const validSamples: { [K in MessageType]: Extract<AnyMessage, { t: K }> } = {
  "connection.hello": {
    t: "connection.hello",
    schemaVersion: 1,
    scope,
    authSessionId: "dev-1",
    deviceCredential: credential,
    want: ["omp.observe", "terminal"],
  },
  "omp.subscribe": { t: "omp.subscribe", clientOperationId: "op-2", scope, hostGeneration: "host-gen-1" },
  "omp.unsubscribe": { t: "omp.unsubscribe", clientOperationId: "op-2b", hostGeneration: "host-gen-1" },
  "omp.subagent-transcript.subscribe": {
    t: "omp.subagent-transcript.subscribe", clientOperationId: "child-op", scope, observationId: "child-view",
    target: {
      root: { cwd: "/tmp/project", rootSessionFile: "/tmp/sessions/root.jsonl", rootLogicalSessionId: "sess-1" },
      agentPath: ["design-2", "design-2.OurRoster"],
    },
  },
  "omp.subagent-transcript.unsubscribe": {
    t: "omp.subagent-transcript.unsubscribe", clientOperationId: "child-stop", observationId: "child-view",
  },
  "omp.prompt": {
    t: "omp.prompt",
    clientOperationId: "op-3",
    scope,
    hostGeneration: "host-gen-1",
    logicalSessionId: "sess-1",
    text: "run the tests",
    mode: "steer",
  },
  "omp.abort": {
    t: "omp.abort",
    clientOperationId: "op-4",
    scope,
    hostGeneration: "host-gen-1",
    logicalSessionId: "sess-1",
  },
  "omp.answer": {
    t: "omp.answer",
    clientOperationId: "op-4c",
    scope,
    hostGeneration: "host-gen-1",
    logicalSessionId: "sess-1",
    interactionId: "ask:call-7",
    answer: {
      kind: "select",
      answers: [
        { questionId: "db", selected: ["Postgres"] },
        { questionId: "notes", selected: [], customInput: "keep SQLite for tests", note: "ask me again later" },
      ],
    },
  },
  "omp.command": {
    t: "omp.command",
    clientOperationId: "op-4d",
    scope,
    hostGeneration: "host-gen-1",
    logicalSessionId: "sess-1",
    command: { op: "thinking", level: "high" },
  },
  "omp.session.new": { t: "omp.session.new", clientOperationId: "op-4a", scope, hostGeneration: "host-gen-1" },
  "omp.session.switch": {
    t: "omp.session.switch",
    clientOperationId: "op-4b",
    scope,
    hostGeneration: "host-gen-1",
    sessionFile: "/Users/me/.omp/agent/sessions/--Users-me-project--/2026-09-26T10-00-00_def.jsonl",
  },
  "terminal.create": { t: "terminal.create", clientOperationId: "op-5", scope, name: "scratch" },
  "terminal.attach": {
    t: "terminal.attach",
    clientOperationId: "op-6",
    scope,
    terminalId: "ompm-a",
    expectedGeneration: "$3",
    readOnly: false,
    grid: { cols: 80, rows: 24 },
  },
  "terminal.input": {
    t: "terminal.input",
    clientOperationId: "op-7",
    terminalId: "ompm-a",
    generation: "$3",
    bytes: Buffer.from("ls -la\r").toString("base64"),
  },
  "terminal.resize": {
    t: "terminal.resize",
    clientOperationId: "op-8",
    terminalId: "ompm-a",
    generation: "$3",
    grid: { cols: 60, rows: 30 },
    role: "viewer-fit",
  },
  "terminal.detach": { t: "terminal.detach", clientOperationId: "op-9", terminalId: "ompm-a", generation: "$3" },
  "terminal.terminate": {
    t: "terminal.terminate",
    clientOperationId: "op-10",
    terminalId: "ompm-a",
    generation: "$3",
    confirm: true,
  },
  "connection.ready": {
    t: "connection.ready",
    scope,
    attachmentId: "att-1",
    host: { available: true, hostId: "host-1", generation: "host-gen-1" },
    capabilities,
    grants: { ompObserve: true, terminal: false },
  },
  "connection.error": { t: "connection.error", code: "revoked", detail: "device revoked on the Mac" },
  "connection.ping": { t: "connection.ping", id: "beat-1", intervalMs: 15_000 },
  "connection.pong": { t: "connection.pong", id: "beat-1" },
  "app.event": {
    t: "app.event",
    schemaVersion: 1,
    scope,
    attachmentId: "att-1",
    cursor,
    completeness: "live-partial",
    body: {
      ns: "omp.observation",
      kind: "transcript-append",
      logicalSessionId: "sess-1",
      hostGeneration: "host-gen-1",
      entry: { id: "m3", kind: "assistant", markdown: "done", partial: false },
    },
  },
  "app.snapshot": {
    t: "app.snapshot",
    schemaVersion: 1,
    scope,
    attachmentId: "att-1",
    cursor,
    completeness: "settled-snapshot",
    bodies: [conversation, hostSummary],
  },
  "app.resync-required": { t: "app.resync-required", scope, cursor, reason: "generation-changed" },
  "request.result": {
    t: "request.result",
    clientOperationId: "op-3",
    targetGeneration: "host-gen-1",
    outcome: "rejected",
    code: "capability-unsupported",
  },
  "terminal.output": {
    t: "terminal.output",
    terminalId: "ompm-a",
    generation: "$3",
    seq: 0,
    bytes: Buffer.from("\x1b[?1049h\x1b[H").toString("base64"),
    altScreen: true,
  },
  "terminal.status": {
    t: "terminal.status",
    terminalId: "ompm-a",
    generation: "$3",
    status: "exited",
    grid: { cols: 80, rows: 24 },
    owner: "companion",
    managedController: "phone",
    independentLocalInputPossible: true,
    exit: { code: 0, signal: null },
  },
  "terminal.stale": {
    t: "terminal.stale",
    clientOperationId: "op-7",
    terminalId: "ompm-a",
    generation: "$2",
    currentGeneration: "$3",
    outcome: "rejected",
  },
};

export const registration: HostRegistration = {
  hostId: "my-mac",
  hostGeneration: "4242-a1b2c3d4",
  pid: 4242,
  socketPath: "/Users/me/.omp-mobile/hosts/4242-a1b2c3d4.sock",
  ompVersion: "18.3.5",
  cwd: "/Users/me/project",
  startedAt: "2026-09-27T21:08:00.000Z",
};

export const pendingEntry: PendingUiEntry = {
  id: "select-1",
  kind: "select",
  title: "Pick a model",
  options: ["fast", "smart"],
  answerable: false,
  backendExpiresAt: null,
};

/** An answerable `ask` entry: every question carried whole. */
export const askEntry: PendingUiEntry = {
  id: "ask:call-7",
  kind: "select",
  title: "Which database?",
  questions: [
    {
      id: "db",
      question: "Which database?",
      header: "Storage",
      options: [{ label: "Postgres", description: "server", preview: "docker compose up db" }, "SQLite"],
      recommended: 0,
      allowCustom: true,
    },
    { id: "notes", question: "Anything else?", options: ["No"], multi: true, allowCustom: true },
  ],
  answerable: true,
  backendExpiresAt: null,
};

/** One valid sample per extension-bridge frame type. */
export const validIpcSamples: { [K in IpcMessageType]: Extract<AnyIpcMessage, { t: K }> } = {
  "ipc.hello": { t: "ipc.hello", protocol: 1 },
  "ipc.raw.snapshot": { t: "ipc.raw.snapshot" },
  "ipc.subscribe": { t: "ipc.subscribe" },
  "ipc.prompt": { t: "ipc.prompt", clientOperationId: "op-1", logicalSessionId: "sess-1", text: "hi", mode: "followUp" },
  "ipc.abort": { t: "ipc.abort", clientOperationId: "op-2", logicalSessionId: "sess-1" },
  "ipc.answer": {
    t: "ipc.answer",
    clientOperationId: "op-2c",
    logicalSessionId: "sess-1",
    interactionId: "ask:call-7",
    answer: { kind: "cancel" },
  },
  "ipc.command": {
    t: "ipc.command",
    clientOperationId: "op-2d",
    logicalSessionId: "sess-1",
    command: { op: "compact", instructions: "keep the test plan" },
  },
  "ipc.retire": {
    t: "ipc.retire",
    clientOperationId: "op-retire",
    logicalSessionId: "sess-1",
    messageId: "message-1",
  },
  "ipc.retire.ok": {
    t: "ipc.retire.ok",
    clientOperationId: "op-retire",
    retired: 1,
    remaining: 2,
    delivered_hint: false,
  },
  "ipc.replace": {
    t: "ipc.replace", clientOperationId: "op-replace", logicalSessionId: "sess-1",
    messageId: "message-1", text: "[msg message-2]\nreplacement",
  },
  "ipc.replace.ok": {
    t: "ipc.replace.ok", clientOperationId: "op-replace",
    replaced: 1, remaining: 2, delivered_hint: false,
  },
  "ipc.drain": { t: "ipc.drain", clientOperationId: "op-drain", logicalSessionId: "sess-1" },
  "ipc.queue.clear": {
    t: "ipc.queue.clear", clientOperationId: "op-clear", logicalSessionId: "sess-1", ids: ["q-one"],
  },
  "ipc.queue.clear.ok": {
    t: "ipc.queue.clear.ok", clientOperationId: "op-clear", runState: "running",
    removed: [{ id: "q-one", kind: "followUp", text: "next" }], remaining: [],
  },
  "ipc.session.new": { t: "ipc.session.new", clientOperationId: "op-2a" },
  "ipc.session.switch": {
    t: "ipc.session.switch",
    clientOperationId: "op-2b",
    sessionFile: "/Users/me/.omp/agent/sessions/--Users-me-project--/2026-09-26T10-00-00_def.jsonl",
  },
  "ipc.hello.ok": { t: "ipc.hello.ok", protocol: 1, host: hostSummary, bridgeVersion: "0.1.0+0123abcd", rawProtocol: 1 },
  "ipc.raw.snapshot.ok": {
    t: "ipc.raw.snapshot.ok",
    seq: 12,
    logicalSessionId: "sess-1",
    runState: "idle",
    start: 0,
    messages: [
      { role: "user", content: "hi", timestamp: 1790000000000 },
      { role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" },
    ],
    streamMessage: null,
    tools: [],
    bus: [],
    approvals: [],
    agents: [],
    blocked_since: null,
    queued: [],
    commands: [{ name: "review", source: "extension" }],
    models: [],
    thinkingLevels: [],
  },
  "ipc.raw.event": {
    t: "ipc.raw.event",
    seq: 13,
    body: { kind: "session", event: { type: "message_end", message: { role: "user", content: "next" } }, index: 2 },
  },
  "ipc.host": { t: "ipc.host", host: { ...hostSummary, model: "claude", runState: "running" } },
  "ipc.result": {
    t: "ipc.result",
    clientOperationId: "op-1",
    outcome: "rejected",
    code: "command-failed",
    detail: "model not found: gpt-9",
  },
  "ipc.error": { t: "ipc.error", code: "invalid-message", detail: "t: Invalid discriminator value" },
};
