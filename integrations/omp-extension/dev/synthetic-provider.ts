/**
 * Disposable-run helper extension (scripts/dev-omp.sh): registers provider `ompm-synthetic` with model
 * `local`, which answers locally without network or credentials.
 * The reply streams in several deltas so partial
 * transcript entries and running/idle transitions are observable.
 *
 * `OMPM_SYNTHETIC_START_DELAY_MS` (default 0) holds each prompt in `before_agent_start` for that long, before
 * `agent_start` and the first chunk: a real provider's pre-run work (usage preflight, key refresh) that leaves a
 * prompt submitted but not yet running.
 *
 * `OMPM_SYNTHETIC_SUBAGENT_HOLD_S` (default 0): a subagent offered `bash` first runs a `bash` loop that prints a tick
 * each second for that many seconds, so OMP's agent hub (and the phone roster) shows a running child with a current
 * tool and a moving elapsed time (roster QA).
 *
 * A prompt `tool: <shell command>` makes the model call OMP's `bash` tool with that command once, then reply
 * after the result: a long-running command shows tool output streaming.
 *
 * `OMPM_SYNTHETIC_SCRIPT=rich` (needs `OMPM_TOOLS` with bash,read,edit,grep,task): a prompt containing `demo`
 * plays a multi-turn run that OMP executes for real — thinking + Markdown (headings, bold, lists, table, links,
 * ts and bash fences) with `bash ls -la` and `read README.md`; then two `edit`s, appending a line to README.md and
 * rewriting the last line of notes/plan.md (seeded by dev-omp.sh; `write` creates it when absent) for a two-file
 * diff (replace mode, see dev-omp.sh); then `grep` and a `task` spawning a `sonic` subagent (which reads README.md
 * and `yield`s); then a closing summary. Subagent sessions use this provider too: any session offered the
 * `yield` tool reads README.md (when it can), then yields.
 *
 * `mapping demo @README.md` adds a real file mention, advisor notes, skill/collaboration prompts, launch/tangent
 * statuses, IRC variants, diagnostics, custom/handoff cards, an MCP-style workspace tool, and a blocking ask.
 * Include ask,mapping_fixture,mcp__demo__workspace in OMPM_TOOLS. Answer the ask in the disposable terminal
 * to drain the queued custom messages; then submit `/rename Demo Title` there to exercise live identity.
 * Other rich-mode QA paths: `/mapping-notice` emits a session warning; `/mapping-replay` seeds explicitly
 * labelled rare history variants via OMP session APIs; `mapping retry recover` and `mapping retry fail`
 * exercise real retry lifecycle events; `mapping todo` (enable todo) leaves an incomplete task for OMP's reminder.
 * `ask single` / `ask multi` (enable ask) make one real `ask` call for answer-lane QA: `single` is one question with
 * descriptions and a recommended option; `multi` is two questions (header, preview, recommended, one `multi: true`).
 * `reader files` (reader QA, enable read,write) names the reader fixture paths in
 * assistant text (backticked paths, `path:line`, a Markdown link, `local://plan.md`), then really `read`s
 * docs/PLAN.md and `write`s docs/scratch.md, then closes with one line naming both.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface ProviderModel {
  id: string;
  api: string;
  provider: string;
}

interface ProviderApi {
  registerProvider(name: string, config: unknown): void;
  on(event: "before_agent_start", handler: () => Promise<void>): void;
  registerTool(tool: unknown): void;
  sendMessage(message: Record<string, unknown>, options?: { triggerTurn?: boolean }): void;
  zod: { object(shape: Record<string, unknown>): unknown };
  registerCommand(name: string, options: {
    description: string;
    handler: (args: string, context: {
      agent: { id: string };
      newSession(options: { setup: (manager: { appendMessage(message: unknown): void }) => Promise<void> }): Promise<unknown>;
      sessionManager: { getSessionFile(): string | undefined };
      switchSession(path: string): Promise<unknown>;
    }) => Promise<void>;
  }): void;
  pi: { AgentRegistry: { global(): { get(id: string): { session?: { emitNotice(level: string, message: string, source: string): void } } | undefined } } };
}

type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

/** 4 deltas × 400 ms ≈ 1.6 s per reply: long enough to steer or queue a follow-up while a run streams. */
const CHUNK_DELAY_MS = 400;
/** Rich script pacing: fast enough for QA, slow enough to see streaming partials. */
const RICH_DELAY_MS = 120;
const SUBAGENT_DELAY_MS = 400;
const START_DELAY_MS = Number(process.env.OMPM_SYNTHETIC_START_DELAY_MS) || 0;
/** Seconds a subagent first spends in a ticking `bash` call, so the hub shows it running with a current tool. */
const SUBAGENT_HOLD_S = Math.floor(Number(process.env.OMPM_SYNTHETIC_SUBAGENT_HOLD_S) || 0);
const SCRIPT = process.env.OMPM_SYNTHETIC_SCRIPT ?? "";

function messagesOf(context: unknown): unknown[] {
  if (typeof context !== "object" || context === null || !("messages" in context) || !Array.isArray(context.messages)) return [];
  return context.messages;
}

function roleOf(message: unknown): unknown {
  return typeof message === "object" && message !== null && "role" in message ? message.role : undefined;
}

/** Typed text of a user message: OMP may add hidden notice blocks (e.g. <system-reminder>) before it. */
function userText(message: unknown): string {
  if (typeof message !== "object" || message === null || !("content" in message)) return "";
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts = content.flatMap((block: unknown) =>
    typeof block === "object" && block !== null && "text" in block && typeof block.text === "string" ? [block.text] : [],
  );
  return texts.at(-1) ?? "";
}

function lastUserText(context: unknown): string {
  const messages = messagesOf(context);
  for (let i = messages.length - 1; i >= 0; i--) if (roleOf(messages[i]) === "user") return userText(messages[i]);
  return "";
}

function lastRole(context: unknown): unknown {
  return roleOf(messagesOf(context).at(-1));
}

function toolNames(context: unknown): Set<string> {
  if (typeof context !== "object" || context === null || !("tools" in context) || !Array.isArray(context.tools)) return new Set();
  return new Set(
    context.tools.flatMap((tool: unknown) =>
      typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string" ? [tool.name] : [],
    ),
  );
}

function isSubagent(context: unknown): boolean {
  if (toolNames(context).has("yield")) return true;
  if (typeof context !== "object" || context === null || !("systemPrompt" in context)) return false;
  const prompt = context.systemPrompt;
  const text = typeof prompt === "string" ? prompt : Array.isArray(prompt) ? prompt.join("\n") : "";
  return text.includes("Worker agent: delegated tasks.");
}

/** Assistant turns since the newest user prompt matching `pattern` (default `demo`); undefined when it does not match. */
function demoStep(context: unknown, pattern = /\bdemo\b/i): number | undefined {
  const messages = messagesOf(context);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (roleOf(messages[i]) !== "user") continue;
    if (!pattern.test(stripNotices(userText(messages[i])))) return undefined;
    return messages.slice(i + 1).filter((m) => roleOf(m) === "assistant").length;
  }
  return undefined;
}

function stripNotices(text: string): string {
  return text.replace(/<(system-[a-z]+)>[\s\S]*?<\/\1>/g, "");
}

/** Splits `text` into ~`size`-character deltas on whitespace. */
function chunks(text: string, size: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const cut = rest.lastIndexOf(" ", size);
    const at = cut > size / 2 ? cut + 1 : size;
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest) out.push(rest);
  return out;
}

let callSeq = 0;
function call(name: string, args: Record<string, unknown>): Block {
  callSeq += 1;
  return { type: "toolCall", id: `rich-${Date.now().toString(36)}-${callSeq}`, name, arguments: args };
}

/** A provider stream that emits `blocks` in order, text and thinking in deltas `delayMs` apart. */
function streamBlocks(base: Record<string, unknown>, blocks: Block[], delayMs: number) {
  const stopReason = blocks.some((b) => b.type === "toolCall") ? "toolUse" : "stop";
  const final = { ...base, stopReason, content: blocks };
  return {
    async *[Symbol.asyncIterator]() {
      const content: Block[] = [];
      const snapshot = () => ({ ...base, content: content.map((b) => ({ ...b })) });
      yield { type: "start", partial: snapshot() };
      for (const block of blocks) {
        const contentIndex = content.length;
        if (block.type === "toolCall") {
          content.push(block);
          yield { type: "toolcall_start", contentIndex, partial: snapshot() };
          await Bun.sleep(delayMs);
          yield { type: "toolcall_end", contentIndex, toolCall: block, partial: snapshot() };
          continue;
        }
        const kind = block.type;
        const full = kind === "text" ? block.text : block.thinking;
        const current: Block = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
        content.push(current);
        yield { type: `${kind}_start`, contentIndex, partial: snapshot() };
        let sofar = "";
        for (const delta of chunks(full, kind === "text" ? 48 : 36)) {
          await Bun.sleep(delayMs);
          sofar += delta;
          if (current.type === "text") current.text = sofar;
          else if (current.type === "thinking") current.thinking = sofar;
          yield { type: `${kind}_delta`, contentIndex, delta, partial: snapshot() };
        }
        yield { type: `${kind}_end`, contentIndex, content: full, partial: snapshot() };
      }
      yield { type: "done", reason: stopReason, message: final };
    },
    result: async () => final,
  };
}

const DEMO_THINKING = [
  "The user wants a tour of the workspace. I should look before touching anything: list the directory and read the README.",
  "",
  "```ts",
  "// scratch: not shown when thinking is prose-only",
  "const plan = ['ls', 'read', 'edit', 'grep', 'task'];",
  "```",
  "",
  "Then append one line to the README so there is a real diff, search for it, and hand a summary to a **sonic** subagent.",
].join("\n");

const DEMO_MARKDOWN = [
  "## Workspace demo",
  "",
  "I'll walk through this workspace with **real tools** so every card type shows up. The plan:",
  "",
  "1. List the directory with `ls -la`",
  "2. Read `README.md`",
  "3. Append a line to it (a *real* diff)",
  "4. Search for the new line and delegate a summary",
  "",
  "- Nested lists work too",
  "  - like this one, with `inline code`",
  "",
  "| Step | Tool | Why |",
  "| --- | --- | --- |",
  "| 1 | `bash` | see what is here |",
  "| 2 | `read` | learn the context |",
  "| 3 | `edit` | produce a diff |",
  "",
  "> Everything runs locally; see [OMP](https://github.com/can1357/oh-my-pi) and [the protocol docs](docs/PROTOCOL.md).",
  "",
  "A TypeScript sketch of what the phone receives:",
  "",
  "```ts",
  "type Entry = { kind: \"tool\"; call: { view: \"bash\"; command: string } };",
  "const entry: Entry = { kind: \"tool\", call: { view: \"bash\", command: \"ls -la\" } };",
  "```",
  "",
  "And the shell equivalent:",
  "",
  "```bash",
  "ls -la && head -n 5 README.md",
  "```",
].join("\n");

const DEMO_SUMMARY = [
  "### Done",
  "",
  "- Listed the workspace and read **README.md**",
  "- Appended a line to `README.md` and noted the run in [the plan](notes/plan.md) (two files: see the diff above)",
  "- Found it again with `grep` and had a `sonic` subagent summarize the README",
  "",
  "~~Nothing else changed.~~ That's the whole tour.",
].join("\n");

const READER_TEXT = [
  "## Reader fixtures",
  "",
  "- Plan `docs/PLAN.md` and the [notes](docs/notes.md); readme `README.md`",
  "- Source at a line: `src/app.ts:12`",
  "- Large log `big.log`, binary `img.png`, empty `empty.txt`",
  "- Secrets `.env`, `link-to-ssh/config`, `~/.omp-mobile/devices.json`",
  "- Outside home `/etc/hosts`, missing `missing/nope.ts`",
  "- Plan artifact `local://plan.md`",
].join("\n");

/** Turn `step` of the `reader files` run. */
function readerTurn(step: number): Block[] {
  if (step === 0) return [
    { type: "text", text: READER_TEXT },
    call("read", { i: "Reading the plan", path: "docs/PLAN.md" }),
    call("write", { i: "Writing a scratch note", path: "docs/scratch.md", content: "# Scratch\n\nWritten by the reader fixture.\n" }),
  ];
  return [{ type: "text", text: "Read `docs/PLAN.md` and wrote `docs/scratch.md`." }];
}

/** Turn `step` of the rich demo (0-based assistant turns since the demo prompt). */
function demoTurn(step: number, cwd: string, mapping = false): Block[] {
  switch (step) {
    case 0:
      return [
        { type: "thinking", thinking: DEMO_THINKING },
        { type: "text", text: DEMO_MARKDOWN },
        call("bash", { i: "Listing the workspace", command: "ls -la" }),
        call("read", { i: "Reading the README", path: "README.md" }),
      ];
    case 1: {
      const lastLine = (path: string) =>
        readFileSync(join(cwd, path), "utf8").split("\n").filter((line) => line.trim() !== "").at(-1) ?? "";
      const stamp = new Date().toISOString();
      const plan = "notes/plan.md";
      const readmeLast = lastLine("README.md");
      const planLast = existsSync(join(cwd, plan)) ? lastLine(plan) : undefined;
      return [
        { type: "thinking", thinking: "The README is short. I'll append a dated line after its last line, and note the run in the plan." },
        { type: "text", text: "Appending a line to `README.md` and noting the run in `notes/plan.md`:" },
        call("edit", { i: "Appending a demo line", path: "README.md", old_string: readmeLast, new_string: `${readmeLast}\n\nAppended by the OMP Mobile rich demo at ${stamp}.` }),
        // Rewrites the plan's last line and adds one: a second file whose diff has a deletion too.
        planLast === undefined
          ? call("write", { i: "Starting a plan", path: plan, content: `# Plan\n\n- [x] Rich demo ran at ${stamp}\n` })
          : call("edit", { i: "Updating the plan", path: plan, old_string: planLast, new_string: `${planLast} (seen)\n- [x] Rich demo ran at ${stamp}` }),
      ];
    }
    case 2:
      return [
        { type: "text", text: "Now searching for the new line and delegating a **one-line summary** to a subagent." },
        call("grep", { i: "Finding the workspace title", pattern: "OMP Mobile", path: "." }),
        call("task", {
          i: "Delegating a README summary",
          context: "Workspace is a disposable scratch directory.",
          tasks: [
            {
              agent: "sonic",
              name: "ReadmeScout",
              task: "Read README.md in the current directory and summarize it in one line.",
              solutionSpace: "one fix: a single summary sentence",
            },
          ],
        }),
      ];
    case 3:
      return mapping ? [call("mapping_fixture", {})] : [{ type: "text", text: DEMO_SUMMARY }];
    case 4:
      if (mapping) return [
        { type: "text", text: "Checking the mapping fixture through the MCP-style tool." },
        call("mcp__demo__workspace", {}),
        { type: "text", text: "This sentence follows the MCP call in the same assistant message." },
        call("ask", { questions: [{
          id: "mapping-check", question: "Does the mapping review look correct?", header: "Review",
          options: [{ label: "Continue", description: "Finish the disposable mapping demo" }, { label: "Inspect", description: "Keep reviewing the cards" }],
        }] }),
      ];
      return [{ type: "text", text: "The **ReadmeScout** subagent reported back; its summary is in the task card above." }];
    case 5:
      return [{ type: "text", text: DEMO_SUMMARY }];
    default:
      // The background subagent's result arrives as a follow-up turn.
      return [{ type: "text", text: "The **ReadmeScout** subagent reported back; its summary is in the task card above." }];
  }
}

/** A delegated worker reads README.md once, then finishes with a one-line summary. */
function subagentTurn(context: unknown): Block[] {
  const tools = toolNames(context);
  const messages = messagesOf(context);
  const didRead = messages.some(
    (m) => roleOf(m) === "toolResult" && typeof m === "object" && m !== null && "toolName" in m && m.toolName === "read",
  );
  const didHold = messages.some(
    (m) => roleOf(m) === "toolResult" && typeof m === "object" && m !== null && "toolName" in m && m.toolName === "bash",
  );
  if (SUBAGENT_HOLD_S > 0 && tools.has("bash") && !didHold) {
    return [call("bash", { i: "Holding the tool", command: `for i in $(seq ${SUBAGENT_HOLD_S}); do echo tick $i; sleep 1; done` })];
  }
  if (tools.has("read") && !didRead) {
    return [
      { type: "thinking", thinking: "Start by reading the README." },
      { type: "text", text: "Reading `README.md`…" },
      call("read", { i: "Reading the README", path: "README.md" }),
    ];
  }
  return [
    { type: "text", text: "The README describes a disposable OMP Mobile scratch workspace." },
    ...(tools.has("yield") ? [call("yield", { data: "README: disposable OMP Mobile scratch workspace (one appended demo line)." })] : []),
  ];
}

/** Visible, typed OMP messages delivered through the real extension API, never injected into the phone. */
function mappingMessages(): Record<string, unknown>[] {
  const notes = [
    { note: "Keep session titles authoritative across Home and Conversation.", severity: "blocker", advisor: "Identity" },
    { note: "Do not display model-facing XML in the transcript.", severity: "concern", advisor: "Presentation" },
    { note: "Use the same mobile card grammar for live and replayed content.", severity: "nit" },
    { note: "Check the fourth note by expanding this card.", severity: "concern", advisor: "Review" },
  ];
  return [
    { customType: "advisor", attribution: "agent", details: { notes }, content: notes.map((n) => `<advisory severity="${n.severity}">${n.note}</advisory>`).join("\n") },
    { customType: "skill-prompt", attribution: "user", details: { name: "mapping-review", path: "/tmp/mapping/SKILL.md", args: "phone", prompt: "/skill:mapping-review phone", lineCount: 3 }, content: "# Mapping review\n\nCheck the typed cards on the phone." },
    { customType: "collab-prompt", attribution: "user", details: { from: "Design" }, content: "Please verify the **mobile mapping** cards." },
    { customType: "launch-completion", details: { daemons: [{ name: "mapping-preview", state: "completed", exitCode: 0, startedAt: 1000, exitedAt: 2500 }, { name: "mapping-check", state: "failed", exitCode: 2, startedAt: 1000, exitedAt: 3000 }] }, content: "<system-notice>Supervised process lifecycle metadata</system-notice>" },
    { customType: "background-tan-dispatch", details: { jobId: "mapping-tangent", work: "Review the mobile identity mapping", sessionFile: "/tmp/mapping/tangent.jsonl" }, content: "<system-notice>A tangent was dispatched. Continue your work.</system-notice>" },
    ...["incoming", "autoreply", "relay", "workpool"].map((kind) => ({ customType: `irc:${kind}`, details: { from: "Design", to: "QA", message: "The layout is ready for review.\nPlease check the severity rails.\nThis third line is expandable.", body: "The layout is ready for review.\nPlease check the severity rails.\nThis third line is expandable.", pool: "mapping", mode: "review" }, content: "<system-notice>IRC transport envelope</system-notice>" })),
    { customType: "lsp-late-diagnostic", details: { files: [{ path: "src/demo.ts", summary: "1 warning", errored: false, messages: ["Line 7: unused local variable"] }] }, content: "<system-notice>Late diagnostics transport</system-notice>" },
    { customType: "live-delegation", content: "Check the **session title** without reopening the conversation." },
    { customType: "mapping-extension", content: "**Extension card**\n\nThis is ordinary operator-facing Markdown." },
    { customType: "handoff", content: "<handoff-context>\n## Mapping handoff\nPreserve the live title and typed cards.\n</handoff-context>" },
    { customType: "mapping-hidden", display: false, content: "<system-notice>This hidden message must never appear.</system-notice>" },
  ].map((message) => ({ display: true, ...message }));
}

/** `ask single` / `ask multi` arguments: the shapes OMP's native ask dialog supports (answer-lane QA). */
const ASK_SHAPES: Record<string, Record<string, unknown>> = {
  single: { questions: [{
    id: "db", header: "Database", question: "Which database should the demo use?", recommended: 0,
    options: [{ label: "SQLite", description: "Single file, zero setup" }, { label: "Postgres", description: "Server, needs replicas" }, { label: "DuckDB", description: "Analytics" }],
  }] },
  multi: { questions: [
    { id: "deploy", header: "Deploy", question: "Where to deploy?", recommended: 1,
      options: [{ label: "Fly", preview: "fly deploy --remote-only" }, { label: "Render", description: "Managed" }] },
    { id: "checks", header: "Checks", question: "Which checks?", multi: true,
      options: [{ label: "lint" }, { label: "test" }, { label: "typecheck" }] },
  ] },
};

export default function syntheticProvider(api: ProviderApi): void {
  let retryPrompt = "";
  let retryAttempts = 0;
  if (START_DELAY_MS > 0) api.on("before_agent_start", () => Bun.sleep(START_DELAY_MS));
  if (SCRIPT === "rich") {
    api.registerCommand("mapping-notice", {
      description: "Emit a real session warning from the disposable mapping fixture.",
      async handler(_args, ctx) {
        api.pi.AgentRegistry.global().get(ctx.agent.id)?.session?.emitNotice("warning", "Mapping QA: operator attention is required.", "mapping-fixture");
      },
    });
    api.registerCommand("mapping-replay", {
      description: "Start an OMP session seeded with rare replay-only mapping message variants.",
      async handler(_args, ctx) {
        await ctx.newSession({ async setup(manager) {
          const base = { role: "assistant", api: "ompm-synthetic-api", provider: "ompm-synthetic", model: "local", stopReason: "stop",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
          const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=" };
          const messages: Record<string, unknown>[] = [
            { role: "user", content: "Mapping replay fixtures: these are seeded OMP history, not live tool executions." },
            { role: "user", synthetic: true, content: "Synthetic continuation\n\nReview the pending work before continuing." },
            { role: "developer", content: [{ type: "text", text: "<system-reminder>Review the pending work before continuing.</system-reminder>" }] },
            { ...base, content: [image] },
            { ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: "mapping-image", name: "read", arguments: { path: "pixel.png" } }] },
            { role: "toolResult", toolCallId: "mapping-image", toolName: "read", content: [image], isError: false },
            { role: "hookMessage", customType: "lint-hook", content: "The **mapping fixture** passed its hook check.", display: true },
            { ...base, content: [], stopReason: "error", errorMessage: "Mapping fixture: provider unavailable" },
            { ...base, content: [], stopReason: "error", errorMessage: "overloaded", retryRecovery: { status: "recovered", note: "Recovered after one retry" } },
            { ...base, content: [], stopReason: "aborted", errorMessage: "Interrupted by user" },
            { ...base, content: [], stopReason: "aborted", errorMessage: "__omp.silent_abort__" },
            ...["ast_grep", "ast_edit", "lsp", "github", "goal", "debug", "wait"].flatMap((name) => [
              { ...base, stopReason: "toolUse", content: [{ type: "toolCall", id: `mapping-${name}`, name, arguments: { query: "mapping replay fixture" } }] },
              { role: "toolResult", toolCallId: `mapping-${name}`, toolName: name, content: [{ type: "text", text: `${name}: seeded replay result; no live operation was performed.` }], isError: false, ...(name === "wait" ? { details: { op: "wait", jobs: [] } } : {}) },
            ]),
            { ...base, content: [{ type: "text", text: "Replay fixture complete. No live tool operations were performed by this command." }] },
          ];
          for (const message of messages) manager.appendMessage({ ...message, timestamp: Date.now() });
        } });
        // newSession setup persists entries; resume hydrates AgentSession's message state from those entries.
        const file = ctx.sessionManager.getSessionFile();
        if (file) await ctx.switchSession(file);
      },
    });
    api.registerTool({
      name: "mapping_fixture", label: "Mapping fixture", description: "Deliver typed demo messages for mobile mapping QA.",
      parameters: api.zod.object({}),
      async execute() {
        for (const message of mappingMessages()) api.sendMessage(message, { triggerTurn: false });
        return { content: [{ type: "text", text: "Delivered mapping review cards through OMP." }] };
      },
    });
    api.registerTool({
      name: "mcp__demo__workspace", label: "demo/workspace", description: "Read the disposable workspace README.",
      parameters: api.zod.object({}),
      async execute() {
        return { content: [{ type: "text", text: readFileSync(join(process.cwd(), "README.md"), "utf8") }] };
      },
    });
  }
  api.registerProvider("ompm-synthetic", {
    baseUrl: "http://invalid.invalid",
    apiKey: "synthetic-not-a-secret",
    api: "ompm-synthetic-api",
    models: [
      {
        id: "local",
        name: "OMP Mobile synthetic local model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 256,
      },
    ],
    streamSimple(model: ProviderModel, context: unknown) {
      // Steered prompts carry an inline `<system-notice>` (and OMP may add `<system-reminder>`s): echo the typed text.
      const typed = stripNotices(lastUserText(context));
      const prompt = typed.replace(/\s+/g, " ").trim().slice(0, 200);
      const command = /^tool: (.+)$/.exec(typed.trim())?.[1];
      const base = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      if (SCRIPT === "rich") {
        if (/^mapping retry (fail|recover)\b/i.test(typed.trim())) {
          if (retryPrompt !== typed.trim()) { retryPrompt = typed.trim(); retryAttempts = 0; }
          retryAttempts++;
          if (/^mapping retry fail\b/i.test(typed.trim()) || retryAttempts === 1) {
            const failure = { ...base, content: [], stopReason: "error", errorMessage: "529 overloaded: disposable mapping retry fixture" };
            return {
              async *[Symbol.asyncIterator]() { yield { type: "error", reason: "error", error: failure }; },
              result: async () => failure,
            };
          }
        }
        const askShape = /^ask (single|multi)\b/i.exec(typed.trim())?.[1]?.toLowerCase();
        if (askShape && lastRole(context) === "user" && toolNames(context).has("ask")) {
          return streamBlocks(base, [{ type: "text", text: `Asking a ${askShape} question.` }, call("ask", ASK_SHAPES[askShape]!)], RICH_DELAY_MS);
        }
        if (/^mapping todo\b/i.test(typed.trim()) && lastRole(context) === "user") {
          return streamBlocks(base, [call("todo", { op: "init", items: ["Review mapping fixture"] })], RICH_DELAY_MS);
        }
        // Subagents run slower so the parent's task card shows them running before they finish.
        if (isSubagent(context)) return streamBlocks(base, subagentTurn(context), SUBAGENT_DELAY_MS);
        const readerStep = toolNames(context).size > 0 ? demoStep(context, /\breader files\b/i) : undefined;
        if (readerStep !== undefined) return streamBlocks(base, readerTurn(readerStep), RICH_DELAY_MS);
        // Tool-less requests (e.g. OMP's `/compact` summarizer) get the plain echo even when they quote the demo.
        const step = toolNames(context).size > 0 ? demoStep(context) : undefined;
        if (step !== undefined) return streamBlocks(base, demoTurn(step, process.cwd(), /\bmapping\b/i.test(typed)), RICH_DELAY_MS);
      }
      if (command && lastRole(context) === "user") {
        const toolCall = { type: "toolCall", id: `synthetic-${Date.now()}`, name: "bash", arguments: { command } };
        const call = { ...base, stopReason: "toolUse", content: [toolCall] };
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: { ...base, content: [] } };
            yield { type: "toolcall_start", contentIndex: 0, partial: call };
            yield { type: "toolcall_end", contentIndex: 0, toolCall, partial: call };
            yield { type: "done", reason: "toolUse", message: call };
          },
          result: async () => call,
        };
      }
      const chunks = ["Synthetic ", "local ", "reply ", `to: ${prompt || "(empty)"}`];
      const text = chunks.join("");
      const final = { ...base, content: [{ type: "text", text }] };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...base, content: [] } };
          yield { type: "text_start", contentIndex: 0, partial: { ...base, content: [{ type: "text", text: "" }] } };
          let sofar = "";
          for (const delta of chunks) {
            await Bun.sleep(CHUNK_DELAY_MS);
            sofar += delta;
            yield { type: "text_delta", contentIndex: 0, delta, partial: { ...base, content: [{ type: "text", text: sofar }] } };
          }
          yield { type: "text_end", contentIndex: 0, content: text, partial: final };
          yield { type: "done", reason: "stop", message: final };
        },
        result: async () => final,
      };
    },
  });
}
