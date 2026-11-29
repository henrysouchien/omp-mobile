import { rmSync } from "node:fs";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { TerminalSummary } from "@omp-mobile/contracts";
import { TerminalError, TmuxAdapter } from "../src";
import { EarlyOutputBuffer } from "../src/tmux";

// Private server: never the user's default tmux server.
const socketName = `ompm-test-${process.pid}`;

// Every test here waits on tmux, a separate process. The full check runs seven suites at once, some starting a
// real OMP, and in one such run a tmux client had not attached after five seconds (whether it would have is not
// known; the same test passes alone). The waits stay polled and bounded; the bounds leave room for a loaded machine.
const PROCESS_WAIT_MS = 15_000;
setDefaultTimeout(30_000);

/** Every tmux argv any adapter in this suite spawned (run() and attach clients alike), checked by the option guard. */
const invocations: string[][] = [];

class GuardedAdapter extends TmuxAdapter {
  protected override argv(args: string[]): string[] {
    const argv = super.argv(args);
    invocations.push(argv);
    return argv;
  }
}

const SET_COMMANDS = ["set-option", "set", "set-window-option", "setw"];
/** tmux global flags that take a value. */
const GLOBAL_VALUE_FLAGS = ["-c", "-f", "-L", "-S", "-T"];

/** Splits a tmux argv into its global flags (flag → value) and its `;`-separated commands. */
function parseArgv(argv: string[]): { globals: Map<string, string>; commands: string[][] } {
  const globals = new Map<string, string>();
  let i = 1;
  for (; i < argv.length && argv[i]!.startsWith("-"); i++) {
    const flag = argv[i]!;
    globals.set(flag, GLOBAL_VALUE_FLAGS.includes(flag) ? argv[++i]! : "");
  }
  const commands: string[][] = [[]];
  for (const token of argv.slice(i)) {
    if (token === ";") commands.push([]);
    else commands.at(-1)!.push(token);
  }
  return { globals, commands };
}

/**
 * Why one tmux argv could touch state beyond the suite's own sessions: a server other than the private `-L` one, a
 * global (`-g`) option, or a set/unset without an explicit session (`$N`), session window (`$N:@M`) or pane (`%N`,
 * `=name:`) target.
 */
function optionViolations(argv: string[]): string[] {
  const { globals, commands } = parseArgv(argv);
  const problems: string[] = [];
  if (globals.get("-L") !== socketName && !globals.has("-S")) problems.push(`not on the private server: ${argv.join(" ")}`);
  for (const [name, ...rest] of commands) {
    if (!name || !SET_COMMANDS.includes(name)) continue;
    let flags = "";
    let target: string | undefined;
    for (let j = 0; j < rest.length && /^-[A-Za-z]+$/.test(rest[j]!); j++) {
      const letters = rest[j]!.slice(1);
      const t = letters.indexOf("t");
      flags += t === -1 ? letters : letters.slice(0, t);
      if (t !== -1) target = letters.slice(t + 1) || rest[++j];
    }
    const label = `${name} ${rest.join(" ")}`;
    if (flags.includes("g")) problems.push(`global option: ${label}`);
    if (target === undefined) problems.push(`no -t target: ${label}`);
    else if (flags.includes("p") ? !/^(%\d+|=[A-Za-z0-9_-]+:)$/.test(target) : !/^\$\d+(:@\d+)?$/.test(target)) {
      problems.push(`target is not a session id ($N), session window ($N:@M) or pane: ${label}`);
    }
  }
  return problems;
}

const tmux = new GuardedAdapter({ socketName, configFile: "/dev/null", env: { SHELL: "/bin/sh" } });

afterAll(async () => {
  // tmux 3.6 leaves the dead server's socket file behind; remove it too.
  const socketPath = (await tmux.run(["display-message", "-p", "#{socket_path}"])).stdout.trim();
  await tmux.run(["kill-server"]);
  if (socketPath) rmSync(socketPath, { force: true });
});

// Real tmux/PTY integration: output and window sizes come from another process with no completion event to await,
// so the condition is polled (short interval, bounded) instead of sleeping a guessed duration.
async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = PROCESS_WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Records every tmux command; can shrink the pre-hand-off buffer, force it to overflow, or make client lookups miss. */
class ProbedAdapter extends GuardedAdapter {
  readonly commands: string[][] = [];
  /** Lookups miss, as if tmux had released the client's tty (possibly to another client). */
  clientGone = false;
  protected override readonly earlyOutputLimit: number;
  private overflowed = false;

  constructor(earlyOutputLimit: number, private readonly overflowBeforeHandOff = false) {
    super({ socketName, configFile: "/dev/null" });
    this.earlyOutputLimit = earlyOutputLimit;
  }

  override async run(args: string[]) {
    this.commands.push(args);
    return super.run(args);
  }

  protected override async findClient(pid: number) {
    if (this.clientGone) return null;
    const client = await super.findClient(pid);
    if (client && this.overflowBeforeHandOff && !this.overflowed) {
      this.overflowed = true;
      // Hold the hand-off until tmux has written this client several times the buffer limit.
      const probe = ["display-message", "-p", "-c", client.tty, "#{client_written}"];
      await waitFor(
        async () => Number((await super.run(probe)).stdout.trim()) > 4 * this.earlyOutputLimit,
        "early output to overflow the buffer",
      );
    }
    return client;
  }
}

describe("EarlyOutputBuffer", () => {
  const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

  test("keeps every chunk, copied and in order, while within the limit (inclusive)", () => {
    const buffer = new EarlyOutputBuffer(8);
    const first = bytes(4, 1);
    buffer.push(first);
    buffer.push(bytes(4, 2));
    first.fill(9);
    expect(buffer.dropped).toBe(false);
    expect(buffer.take()).toEqual([bytes(4, 1), bytes(4, 2)]);
    expect(buffer.size).toBe(0);
  });

  test("drops the oldest chunks past the limit and remembers that it dropped", () => {
    const buffer = new EarlyOutputBuffer(8);
    buffer.push(bytes(4, 1));
    buffer.push(bytes(4, 2));
    buffer.push(bytes(3, 3));
    expect(buffer.dropped).toBe(true);
    expect(buffer.size).toBe(7);
    expect(buffer.take()).toEqual([bytes(4, 2), bytes(3, 3)]);
  });

  test("a single chunk larger than the limit is dropped entirely", () => {
    const buffer = new EarlyOutputBuffer(8);
    buffer.push(bytes(9, 1));
    expect(buffer.dropped).toBe(true);
    expect(buffer.take()).toEqual([]);
  });
});


describe("TmuxAdapter", () => {
  test("list is empty when the server is not running", async () => {
    expect(await tmux.list()).toEqual([]);
  });

  test("create returns a companion-owned summary that list reports with owner derived from the name", async () => {
    const created = await tmux.create({ name: "alpha" });
    expect(TerminalSummary.parse(created)).toEqual(created);
    expect(created.name).toBe("ompm-alpha");
    expect(created.owner).toBe("companion");
    expect(created.terminalId).toMatch(/^\$\d+$/);
    expect(created.generation).toBe(`${created.terminalId}-${Date.parse(created.created) / 1000}`);

    await tmux.run(["new-session", "-d", "-s", "user-work", "-x", "80", "-y", "24"]);
    const listed = await tmux.list();
    expect(listed.find((t) => t.terminalId === created.terminalId)).toEqual(created);
    expect(listed.find((t) => t.name === "user-work")?.owner).toBe("external");
    await expect(tmux.create({ name: "alpha" })).rejects.toMatchObject({ code: "invalid-request" });
  });

  test("attach streams output, accepts input, detaches without killing the session", async () => {
    const created = await tmux.create({ name: "attach" });
    const chunks: Uint8Array[] = [];
    const exits: unknown[] = [];
    const attachment = await tmux.attach(created.terminalId, {
      cols: 90,
      rows: 30,
      expectedGeneration: created.generation,
      onData: (b) => chunks.push(b),
      onExit: (e) => exits.push(e),
    });
    expect(attachment.generation).toBe(created.generation);
    expect(attachment.clientTty).toMatch(/^\/dev\/tty/);
    const text = () => new TextDecoder().decode(Buffer.concat(chunks));

    attachment.write(new TextEncoder().encode("printf 'out-%s\\n' marker\r"));
    await waitFor(() => text().includes("out-marker"), "command output");

    expect((await tmux.get(created.terminalId))?.attachedClients).toBe(1);
    await attachment.detach();
    expect(exits).toEqual([expect.objectContaining({ requested: true })]);
    expect(attachment.closed).toBe(true);
    expect(() => attachment.write(new Uint8Array([0x61]))).toThrow(TerminalError);
    const after = await tmux.get(created.terminalId);
    expect(after?.generation).toBe(created.generation);
    expect(after?.attachedClients).toBe(0);
  });

  describe("window size", () => {
    const windowSize = async (terminalId: string) =>
      (await tmux.run(["display-message", "-p", "-t", terminalId, "#{window_width}x#{window_height}"])).stdout.trim();
    const windowSizeOption = async (terminalId: string) =>
      (await tmux.run(["show-options", "-wqv", "-t", terminalId, "window-size"])).stdout.trim();
    /** A plain (size-affecting) client standing in for the Mac's terminal window; the status line takes one row. */
    async function desktopClient(terminalId: string, cols: number, rows: number) {
      const desktop = Bun.spawn(["tmux", "-L", socketName, "attach-session", "-t", terminalId], {
        env: { ...process.env, TMUX: undefined, TERM: "xterm-256color" },
        terminal: { cols, rows: rows + 1 },
      });
      // A client that exited will never attach: say so at once, with its exit code. Either way a client that did
      // not get as far as the test is not left running.
      const attached = async (check: () => Promise<boolean>) => {
        if (desktop.exitCode !== null) throw new Error(`the desktop tmux client exited with ${desktop.exitCode}`);
        return check();
      };
      try {
        await waitFor(() => attached(async () => (await tmux.get(terminalId))?.attachedClients === 1), "desktop client");
        await waitFor(() => attached(async () => (await windowSize(terminalId)) === `${cols}x${rows}`), "desktop-sized window");
      } catch (cause) {
        desktop.kill();
        await desktop.exited;
        throw cause;
      }
      return {
        async close() {
          desktop.kill();
          await desktop.exited;
        },
      };
    }

    test("the controlling phone fits the window while a desktop client is attached; its detach restores the desktop size", async () => {
      const created = await tmux.create({ name: "fit" });
      const desktop = await desktopClient(created.terminalId, 100, 30);

      const phone = await tmux.attach(created.terminalId, { cols: 50, rows: 20, onData() {}, onExit() {} });
      // The phone's PTY never takes part in tmux's own sizing, in either role.
      expect(await tmux.clientFlags(phone.clientPid)).toContain("ignore-size");
      await phone.resize(46, 38, "active-controller");
      expect(phone.role).toBe("active-controller");
      expect(await windowSize(created.terminalId)).toBe("46x37");
      expect(await windowSizeOption(created.terminalId)).toBe("manual");
      // Resizes (keyboard up, text size) follow; the Mac client cannot take the window back meanwhile.
      await phone.resize(46, 20, "active-controller");
      expect(await windowSize(created.terminalId)).toBe("46x19");

      await phone.detach();
      expect(await windowSize(created.terminalId)).toBe("100x30");
      expect(await windowSizeOption(created.terminalId)).toBe("");
      await desktop.close();
    });

    test("Follow Mac size (viewer-fit) hands the window back to the desktop client and never resizes it", async () => {
      const created = await tmux.create({ name: "follow-mac" });
      const desktop = await desktopClient(created.terminalId, 100, 30);
      const phone = await tmux.attach(created.terminalId, { cols: 50, rows: 20, onData() {}, onExit() {} });
      await phone.resize(40, 15, "viewer-fit");
      expect(phone.viewerGrid).toEqual({ cols: 40, rows: 15 });
      expect(phone.grid).toEqual({ cols: 50, rows: 20 });
      expect(await windowSize(created.terminalId)).toBe("100x30");

      await phone.resize(70, 23, "active-controller");
      expect(phone.grid).toEqual({ cols: 70, rows: 23 });
      expect(await windowSize(created.terminalId)).toBe("70x22");
      await phone.resize(60, 20, "viewer-fit");
      expect(phone.role).toBe("viewer-fit");
      expect(await windowSize(created.terminalId)).toBe("100x30");
      expect(await windowSizeOption(created.terminalId)).toBe("");
      await phone.detach();
      expect(await windowSize(created.terminalId)).toBe("100x30");
      await desktop.close();
    });

    test("with two controlling phones only the last detach restores the desktop size", async () => {
      const created = await tmux.create({ name: "two-phones" });
      const desktop = await desktopClient(created.terminalId, 100, 30);
      const first = await tmux.attach(created.terminalId, { cols: 50, rows: 20, onData() {}, onExit() {} });
      const second = await tmux.attach(created.terminalId, { cols: 50, rows: 20, onData() {}, onExit() {} });
      await first.resize(46, 38, "active-controller");
      await second.resize(40, 30, "active-controller");
      expect(await windowSize(created.terminalId)).toBe("40x29");

      // A client exit without a requested detach lets go too.
      await tmux.run(["detach-client", "-t", first.clientTty]);
      await first.exited;
      expect(await windowSize(created.terminalId)).toBe("40x29");
      expect(await windowSizeOption(created.terminalId)).toBe("manual");
      await second.detach();
      expect(await windowSize(created.terminalId)).toBe("100x30");
      expect(await windowSizeOption(created.terminalId)).toBe("");
      await desktop.close();
    });

    test("without a desktop client the window keeps the phone's size, and a session-level window-size comes back", async () => {
      const created = await tmux.create({ name: "fit-alone", cols: 80, rows: 24 });
      await tmux.run(["set-option", "-w", "-t", created.terminalId, "window-size", "smallest"]);
      const phone = await tmux.attach(created.terminalId, { cols: 50, rows: 20, onData() {}, onExit() {} });
      await phone.resize(45, 38, "active-controller");
      expect(await windowSize(created.terminalId)).toBe("45x37");
      await phone.detach();
      expect(await windowSize(created.terminalId)).toBe("45x37");
      expect(await windowSizeOption(created.terminalId)).toBe("smallest");
    });

    test("read-only attachments never resize the window", async () => {
      const created = await tmux.create({ name: "fit-ro" });
      const desktop = await desktopClient(created.terminalId, 100, 30);
      const viewer = await tmux.attach(created.terminalId, { cols: 50, rows: 20, readOnly: true, onData() {}, onExit() {} });
      await viewer.resize(46, 38, "active-controller");
      expect(viewer.role).toBe("viewer-fit");
      expect(viewer.viewerGrid).toEqual({ cols: 46, rows: 38 });
      expect(await windowSize(created.terminalId)).toBe("100x30");
      expect(await windowSizeOption(created.terminalId)).toBe("");
      await viewer.detach();
      expect(await windowSize(created.terminalId)).toBe("100x30");
      await desktop.close();
    });
  });

  test("read-only attachments refuse input", async () => {
    const created = await tmux.create({ name: "ro" });
    const attachment = await tmux.attach(created.terminalId, { cols: 80, rows: 24, readOnly: true, onData() {}, onExit() {} });
    expect(() => attachment.write(new Uint8Array([0x61]))).toThrow(TerminalError);
    expect(await tmux.clientFlags(attachment.clientPid)).toContain("read-only");
    await attachment.detach();
  });

  test("generation fencing: attach and terminate reject a stale generation; a recreated name gets a new generation", async () => {
    const first = await tmux.create({ name: "fence" });
    await expect(
      tmux.attach(first.terminalId, { cols: 80, rows: 24, expectedGeneration: "$999-1", onData() {}, onExit() {} }),
    ).rejects.toMatchObject({ code: "stale-generation", currentGeneration: first.generation });
    await expect(tmux.terminate(first.terminalId, "$999-1")).rejects.toMatchObject({
      code: "stale-generation",
      currentGeneration: first.generation,
    });

    await tmux.terminate(first.terminalId, first.generation);
    expect(await tmux.get(first.terminalId)).toBeNull();
    await expect(tmux.terminate(first.terminalId, first.generation)).rejects.toMatchObject({
      code: "not-found",
      currentGeneration: null,
    });

    const second = await tmux.create({ name: "fence" });
    expect(second.terminalId).not.toBe(first.terminalId);
    expect(second.generation).not.toBe(first.generation);
  });

  test("terminating an attached session ends the attachment", async () => {
    const created = await tmux.create({ name: "kill" });
    const attachment = await tmux.attach(created.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    await tmux.terminate(created.terminalId, created.generation);
    const exit = await attachment.exited;
    expect(exit.requested).toBe(false);
    expect(attachment.closed).toBe(true);
  });

  test("owner overrides apply per session id; other sessions keep the name-derived owner", async () => {
    const mine = await tmux.create({ name: "owned" });
    await tmux.run(["new-session", "-d", "-s", "user-owned", "-x", "80", "-y", "24"]);
    const listed = await tmux.list(new Map([[mine.terminalId, "omp"]]));
    expect(listed.find((t) => t.terminalId === mine.terminalId)?.owner).toBe("omp");
    expect(listed.find((t) => t.name === "user-owned")?.owner).toBe("external");
    expect((await tmux.get(mine.terminalId, new Map([[mine.terminalId, "omp"]])))?.owner).toBe("omp");
    expect(await tmux.socketPath()).toMatch(new RegExp(`/${socketName}$`));
  });

  test("command sessions: exact name, env via -e, exec'd pid, dead pane kept for capture until killed", async () => {
    const session = await tmux.createCommandSession({
      name: "omp-cmd-1",
      cwd: "/",
      command: `printf 'cwd=%s greeting=%s\\n' "$PWD" "$GREETING"; exec sleep 30`,
      env: { GREETING: "hi there" },
    });
    expect(session.summary.name).toBe("omp-cmd-1");
    expect(session.summary.owner).toBe("external");
    expect(session.paneId).toMatch(/^%\d+$/);
    await waitFor(async () => (await tmux.capturePane(session.paneId)).includes("cwd=/ greeting=hi there"), "command output");
    // `exec` replaced the shell: the pane's process is sleep itself.
    const comm = Bun.spawnSync(["ps", "-o", "comm=", "-p", String(session.panePid)]).stdout.toString().trim();
    expect(comm).toMatch(/sleep$/);
    expect(await tmux.paneState(session.paneId)).toEqual({ dead: false, exitStatus: null });
    await expect(tmux.createCommandSession({ name: "omp-cmd-1", cwd: "/", command: "true" })).rejects.toMatchObject({ code: "invalid-request" });
    await expect(tmux.createCommandSession({ name: "bad.name", cwd: "/", command: "true" })).rejects.toMatchObject({ code: "invalid-request" });
    await tmux.killSession(session.summary.terminalId);
    expect(await tmux.paneState(session.paneId)).toBeNull();

    const failing = await tmux.createCommandSession({ name: "omp-cmd-2", cwd: "/", command: "echo boom; exit 3", remainOnExit: true });
    await waitFor(async () => (await tmux.paneState(failing.paneId))?.dead === true, "pane to die");
    expect(await tmux.paneState(failing.paneId)).toEqual({ dead: true, exitStatus: 3 });
    expect(await tmux.capturePane(failing.paneId)).toContain("boom");
    await tmux.killSession(failing.summary.terminalId);
    expect(await tmux.get(failing.summary.terminalId)).toBeNull();

    const closing = await tmux.createCommandSession({ name: "omp-cmd-3", cwd: "/", command: "exec sleep 0.2" });
    await waitFor(async () => (await tmux.get(closing.summary.terminalId)) === null, "session to close when the command exits");
  });

  test("an attach whose client lookup throws ends its tmux attach process instead of leaking a client", async () => {
    const created = await tmux.create({ name: "lookup-fails" });
    let attachPid = 0;
    class FailingLookup extends GuardedAdapter {
      protected override async findClient(pid: number): Promise<never> {
        attachPid = pid;
        // Throw only once tmux has registered the client, so a leaked client would be observable.
        await waitFor(async () => (await super.findClient(pid)) !== null, "attach client to register");
        throw new Error("list-clients exploded");
      }
    }
    const failing = new FailingLookup({ socketName, configFile: "/dev/null" });
    const attach = failing.attach(created.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    await expect(attach).rejects.toThrow("list-clients exploded");
    await waitFor(async () => (await tmux.get(created.terminalId))?.attachedClients === 0, "attach client to go away");
    await waitFor(() => !isAlive(attachPid), "attach process to exit");
  });

  test("early output is replayed within the buffer limit and repainted with a redraw once it overflowed", async () => {
    const quiet = await tmux.create({ name: "early-quiet" });
    const replayer = new ProbedAdapter(256 * 1024);
    const replayed: Uint8Array[] = [];
    const calm = await replayer.attach(quiet.terminalId, { cols: 80, rows: 24, onData: (b) => replayed.push(b), onExit() {} });
    await waitFor(() => replayed.length > 0, "initial paint");
    expect(replayer.commands).not.toContainEqual(["refresh-client", "-t", calm.clientTty]);
    await calm.detach();

    const spew = await tmux.createCommandSession({ name: "early-spew", cwd: "/", command: "exec yes 0123456789abcdefghijklmnopqrstuvwxyz" });
    const overflowing = new ProbedAdapter(1024, true);
    const received: Uint8Array[] = [];
    const busy = await overflowing.attach(spew.summary.terminalId, { cols: 80, rows: 24, onData: (b) => received.push(b), onExit() {} });
    expect(overflowing.commands).toContainEqual(["refresh-client", "-t", busy.clientTty]);
    await waitFor(() => received.length > 0, "live output after the redraw");
    await busy.detach();
    await tmux.killSession(spew.summary.terminalId);
  });

  test("control commands skip a client whose tty no longer matches and detach ends the process itself", async () => {
    const created = await tmux.create({ name: "gone-client" });
    const probed = new ProbedAdapter(256 * 1024);
    const attachment = await probed.attach(created.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    probed.clientGone = true;
    probed.commands.length = 0;
    await attachment.resize(100, 30, "active-controller");
    await attachment.resize(100, 30, "viewer-fit");
    await attachment.redraw();
    await attachment.detach();
    expect(probed.commands.filter(([command]) => command === "refresh-client" || command === "detach-client")).toEqual([]);
    expect(attachment.closed).toBe(true);
    expect((await attachment.exited).requested).toBe(true);
    await waitFor(async () => (await tmux.get(created.terminalId))?.attachedClients === 0, "client to go away");
  });

  test("writable attachments turn tmux mouse on for their session only; the last detach restores the prior value", async () => {
    // tmux 3.8 turned `mouse` on by default; this test is about a server where it starts off. Set by the test itself,
    // not through the adapter, which must never set a global option.
    Bun.spawnSync(["tmux", "-L", socketName, "set-option", "-g", "mouse", "off"]);
    const mouse = async (target: string) => ({
      local: (await tmux.run(["show-options", "-qv", "-t", target, "mouse"])).stdout.trim(),
      effective: (await tmux.run(["display-message", "-p", "-t", target, "#{mouse}"])).stdout.trim(),
    });
    const inherited = await tmux.create({ name: "mouse-inherited" });
    const other = await tmux.create({ name: "mouse-other" });
    expect(await mouse(inherited.terminalId)).toEqual({ local: "", effective: "0" });

    const first = await tmux.attach(inherited.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    expect(await mouse(inherited.terminalId)).toEqual({ local: "on", effective: "1" });
    expect(await mouse(other.terminalId)).toEqual({ local: "", effective: "0" });
    const second = await tmux.attach(inherited.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    await first.detach();
    expect((await mouse(inherited.terminalId)).effective).toBe("1");
    await second.detach();
    expect(await mouse(inherited.terminalId)).toEqual({ local: "", effective: "0" });

    // A session-level `off` comes back as `off`, also when the client exits without a requested detach.
    await tmux.run(["set-option", "-t", other.terminalId, "mouse", "off"]);
    const exited: unknown[] = [];
    const killed = await tmux.attach(other.terminalId, { cols: 80, rows: 24, onData() {}, onExit: (e) => exited.push(e) });
    expect((await mouse(other.terminalId)).effective).toBe("1");
    await tmux.run(["detach-client", "-t", killed.clientTty]);
    await killed.exited;
    expect(exited).toEqual([expect.objectContaining({ requested: false })]);
    expect(await mouse(other.terminalId)).toEqual({ local: "off", effective: "0" });

    // Read-only viewers get no mouse events from tmux and leave the option alone; a session already on stays on.
    const viewer = await tmux.attach(other.terminalId, { cols: 80, rows: 24, readOnly: true, onData() {}, onExit() {} });
    expect((await mouse(other.terminalId)).effective).toBe("0");
    await viewer.detach();
    await tmux.run(["set-option", "-t", other.terminalId, "mouse", "on"]);
    const onAlready = await tmux.attach(other.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    await onAlready.detach();
    expect(await mouse(other.terminalId)).toEqual({ local: "on", effective: "1" });
  });

  test("a restore value left by an earlier companion is honoured on the next last detach", async () => {
    const created = await tmux.create({ name: "mouse-restart" });
    // What a companion that stopped while a phone was attached leaves behind.
    await tmux.run(["set-option", "-t", created.terminalId, "@ompm-mouse-restore", "default", ";", "set-option", "-t", created.terminalId, "mouse", "on"]);
    const fresh = new GuardedAdapter({ socketName, configFile: "/dev/null" });
    const attachment = await fresh.attach(created.terminalId, { cols: 80, rows: 24, onData() {}, onExit() {} });
    await attachment.detach();
    expect((await tmux.run(["show-options", "-qv", "-t", created.terminalId, "mouse"])).stdout.trim()).toBe("");
    expect((await tmux.run(["show-options", "-qv", "-t", created.terminalId, "@ompm-mouse-restore"])).stdout.trim()).toBe("");
  });

  // Runs last: covers every attach/resize/detach/terminate/mouse flow above. The companion may only change
  // session-scoped options; a global `mouse` once leaked into a user's own tmux server.
  test("no tmux invocation leaves the private server or sets a global / untargeted option", () => {
    for (const bad of [
      ["tmux", "set-option", "-t", "$1", "mouse", "on"],
      ["tmux", "-L", socketName, "set-option", "-g", "mouse", "on"],
      ["tmux", "-L", socketName, "set", "-gq", "mouse", "on"],
      ["tmux", "-L", socketName, "set-option", "-u", "mouse"],
      ["tmux", "-L", socketName, "list-sessions", ";", "set", "mouse", "on"],
      ["tmux", "-L", socketName, "set-option", "-t", "ompm-alpha", "mouse", "on"],
    ]) {
      expect(optionViolations(bad)).not.toEqual([]);
    }

    const commands = invocations.flatMap((argv) => parseArgv(argv).commands);
    const names = commands.map(([name]) => name);
    for (const flow of ["attach-session", "refresh-client", "detach-client", "kill-session"]) expect(names).toContain(flow);
    // Both directions of the mouse hold ran: turned on, and restored with an unset.
    expect(commands).toContainEqual(["set-option", "-t", expect.stringMatching(/^\$\d+$/), "mouse", "on"]);
    expect(commands).toContainEqual(["set-option", "-u", "-t", expect.stringMatching(/^\$\d+$/), "mouse"]);
    expect(invocations.flatMap(optionViolations)).toEqual([]);
  });
});
