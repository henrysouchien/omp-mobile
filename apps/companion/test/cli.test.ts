import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { commandUsage, parseCommand, USAGE } from "../src/cli-args";
import { ensureDirs, resolvePaths } from "../src/paths";
import { DeviceStore } from "../src/state/devices";

describe("parseCommand", () => {
  test("-h/--help anywhere prints that command's usage and runs nothing, even next to other options", () => {
    for (const argv of [
      ["uninstall-service", "--help"],
      ["uninstall-service", "--yes", "-h"],
      ["revoke", "dev_1", "--help"],
      ["install-extension", "--yes", "--help"],
      ["projects", "remove", "/tmp/x", "--help"],
      ["serve", "--bogus", "--help"],
    ]) {
      expect(parseCommand(argv)).toEqual({ kind: "help", text: commandUsage(argv[0] as never) });
    }
    expect(commandUsage("uninstall-service")).toStartWith("usage: omp-mobile-companion uninstall-service [--yes]");
  });

  test("no command, -h, --help and `help` print the full usage; `help <command>` that command's", () => {
    for (const argv of [[], ["-h"], ["--help"], ["help"]]) expect(parseCommand(argv)).toEqual({ kind: "help", text: USAGE });
    expect(parseCommand(["help", "revoke"])).toEqual({ kind: "help", text: commandUsage("revoke") });
    expect(parseCommand(["help", "nope"])).toMatchObject({ kind: "usage-error", message: "unknown command nope" });
  });

  test("unknown commands, options, extra or missing arguments and valueless options are usage errors", () => {
    const cases: [string[], string][] = [
      [["uninstal-service"], "unknown command uninstal-service"],
      [["uninstall-service", "--force"], "unknown option --force"],
      [["uninstall-service", "-y"], "unknown option -y"],
      [["uninstall-service", "now"], "unexpected argument now"],
      [["uninstall-service", "--yes=no"], "--yes takes no value"],
      [["install-service", "--sha", "HEAD", "--target", "x"], "unknown option --target"],
      [["install-service", "--yes"], "install-service needs --sha REV"],
      [["install-service", "--sha"], "--sha needs a value"],
      [["revoke"], "missing <deviceId>"],
      [["revoke", "dev_1", "dev_2"], "unexpected argument dev_2"],
      [["revoke", "dev_1", "--yes", "--yes"], "--yes given twice"],
      [["install-extension", "--target"], "--target needs a value"],
      [["install-extension", "--target", "--yes"], "--target needs a value"],
      [["serve", "--port"], "--port needs a value"],
      [["serve", "--history-db"], "--history-db needs a value"],
      [["devices", "--json"], "unknown option --json"],
      [["projects", "add"], "projects add needs <cwd>"],
      [["projects", "list", "/tmp/x"], "unexpected argument /tmp/x"],
      [["projects", "remove", "/tmp/x", "--name", "n"], "--name only applies to projects add"],
      [["projects", "delete", "/tmp/x"], "unknown projects action delete (list | add | remove)"],
    ];
    for (const [argv, message] of cases) {
      const parsed = parseCommand(argv);
      expect(parsed, argv.join(" ")).toMatchObject({ kind: "usage-error", message });
    }
    expect(parseCommand(["uninstal-service"])).toMatchObject({ text: USAGE });
    expect(parseCommand(["revoke"])).toMatchObject({ text: commandUsage("revoke") });
  });

  test("valid command lines: string options take `--x v` or `--x=v`, booleans take none", () => {
    expect(parseCommand(["serve", "--port", "0", "--tmux-socket=dev"])).toEqual({ kind: "run", command: "serve", positional: [], flags: { port: "0", "tmux-socket": "dev" } });
    expect(parseCommand(["serve", "--history-db=/tmp/history.db"])).toEqual({ kind: "run", command: "serve", positional: [], flags: { "history-db": "/tmp/history.db" } });
    expect(parseCommand(["revoke", "dev_1", "--yes"])).toEqual({ kind: "run", command: "revoke", positional: ["dev_1"], flags: { yes: true } });
    expect(parseCommand(["projects", "add", "/tmp/p", "--name", "P"])).toEqual({ kind: "run", command: "projects", positional: ["add", "/tmp/p"], flags: { name: "P" } });
    expect(parseCommand(["projects"])).toEqual({ kind: "run", command: "projects", positional: [], flags: {} });
    expect(parseCommand(["uninstall-service"])).toEqual({ kind: "run", command: "uninstall-service", positional: [], flags: {} });
  });
});

// The real CLI in a subprocess with a temp HOME and a fake `launchctl` first on PATH, so nothing here can reach the
// user's LaunchAgent even if a guard regresses.
describe("cli.ts destructive commands", () => {
  const CLI = resolve(import.meta.dir, "../src/cli.ts");
  let root: string;
  let calls: string;
  let plist: string;
  let env: Record<string, string>;

  beforeAll(() => {
    root = mkdtempSync("/tmp/ompm-cli-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    calls = join(root, "launchctl-calls");
    writeFileSync(join(bin, "launchctl"), `#!/bin/sh\necho "$*" >> ${calls}\n`);
    chmodSync(join(bin, "launchctl"), 0o755);
    plist = join(root, "Library/LaunchAgents/dev.omp.mobile.companion.plist");
    mkdirSync(join(root, "Library/LaunchAgents"), { recursive: true });
    env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, OMP_MOBILE_HOME: join(root, "home") };
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = (...args: string[]) => {
    const res = Bun.spawnSync([process.execPath, CLI, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
  };

  test("uninstall-service changes nothing on --help, an unknown option or an unanswered prompt; --yes uninstalls", () => {
    writeFileSync(plist, "<plist/>");
    const help = run("uninstall-service", "--help");
    expect(help).toMatchObject({ code: 0, err: "" });
    expect(help.out).toStartWith("usage: omp-mobile-companion uninstall-service");
    const unknown = run("uninstall-service", "--force");
    expect(unknown.code).toBe(2);
    expect(unknown.err).toStartWith("unknown option --force\n\nusage: omp-mobile-companion uninstall-service");
    const unanswered = run("uninstall-service");
    expect(unanswered.code).toBe(1);
    expect(unanswered.out).toContain("Cancelled; nothing was changed.");
    expect(existsSync(calls)).toBe(false);
    expect(existsSync(plist)).toBe(true);

    expect(run("uninstall-service", "--yes").code).toBe(0);
    expect(readFileSync(calls, "utf8")).toBe(`bootout gui/${process.getuid!()}/dev.omp.mobile.companion\n`);
    expect(existsSync(plist)).toBe(false);
  });

  test("revoke asks first, and a revocation is logged to companion.log as device.revoked via cli", () => {
    const paths = resolvePaths(env.OMP_MOBILE_HOME);
    ensureDirs(paths);
    const store = new DeviceStore(paths);
    const { code } = store.createPairing();
    const redeemed = store.redeemPairing(code, "Test iPhone");
    if (!redeemed.ok) throw new Error(redeemed.reason);
    const { deviceId } = redeemed.device;

    expect(run("revoke", deviceId, "--bogus").code).toBe(2);
    expect(run("revoke", deviceId)).toMatchObject({ code: 1 });
    expect(store.get(deviceId)?.revokedAt).toBeUndefined();
    expect(existsSync(paths.logFile)).toBe(false);

    expect(run("revoke", deviceId, "--yes")).toMatchObject({ code: 0, out: expect.stringContaining(`Revoked ${deviceId}.`) });
    expect(store.get(deviceId)?.revokedAt).toBeString();
    const lines = readFileSync(paths.logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([expect.objectContaining({ level: "info", event: "device.revoked", deviceId, via: "cli" })]);

    expect(run("revoke", deviceId, "--yes")).toMatchObject({ code: 0, out: `${deviceId} was already revoked.\n` });
    expect(readFileSync(paths.logFile, "utf8").trim().split("\n")).toHaveLength(1);
  });
});
