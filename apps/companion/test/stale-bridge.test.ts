import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bridgeBuild,
  buildOf,
  installedBridge,
  liveStaleHosts,
  probeHello,
  remedy,
  staleHost,
  staleReport,
  type InstalledBridge,
} from "../src/stale-bridge";

const installed: InstalledBridge = { build: "aaaaaaaa", mtimeMs: Date.parse("2026-11-04T17:03:00.000Z") };

describe("staleHost", () => {
  test("compares the hash in bridgeVersion with the installed file's", () => {
    const base = { pid: 10, startedAt: "2026-11-04T10:00:00.000Z" };
    expect(staleHost({ ...base, bridgeVersion: "0.1.0+aaaaaaaa" }, installed)).toBeNull();
    expect(staleHost({ ...base, bridgeVersion: "0.1.0+bbbbbbbb", runState: "idle" }, installed)).toEqual({
      pid: 10,
      running: "bbbbbbbb",
      runState: "idle",
      basis: "build",
    });
  });

  test("without a hash, a host started before the install's mtime is stale and one started after is not", () => {
    expect(staleHost({ pid: 11, startedAt: "2026-11-04T10:00:00.000Z", bridgeVersion: "0.1.0" }, installed)).toEqual({
      pid: 11,
      running: null,
      runState: null,
      basis: "start-time",
    });
    expect(staleHost({ pid: 12, startedAt: "2026-11-04T18:00:00.000Z" }, installed)).toBeNull();
  });

  test("buildOf reads the suffix and is null for a version-only bridge", () => {
    expect(buildOf("0.1.0+0123abcd")).toBe("0123abcd");
    expect(buildOf("0.1.0")).toBeNull();
    expect(buildOf(undefined)).toBeNull();
  });
});

describe("report", () => {
  test("every stale host is listed with its pid, state and bridge, and how to restart it; this module never does", () => {
    expect(remedy({ pid: 7, running: "bbbbbbbb", runState: "idle", basis: "build" })).toBe(
      "  7  idle, on bridge bbbbbbbb: restart it once it is idle to load the installed bridge (`omp --continue` resumes the previous session)",
    );
    expect(remedy({ pid: 8, running: null, runState: "running", basis: "start-time" })).toBe(
      "  8  running, on a bridge older than the install: restart it once it is idle to load the installed bridge (`omp --continue` resumes the previous session)",
    );
    expect(staleReport(installed, [])).toContain("No live OMP host is on a bridge older");
    expect(staleReport(installed, [{ pid: 7, running: "bbbbbbbb", runState: "idle", basis: "build" }])).toContain(
      "1 live OMP host(s) still run a bridge older than the installed aaaaaaaa",
    );
  });
});

describe("liveStaleHosts", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function hostsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "stale-bridge-"));
    dirs.push(dir);
    return dir;
  }

  function register(dir: string, pid: number, startedAt = "2026-11-04T10:00:00.000Z"): void {
    writeFileSync(
      join(dir, `${pid}-abcd1234.json`),
      JSON.stringify({
        hostId: "h",
        hostGeneration: `${pid}-abcd1234`,
        pid,
        socketPath: join(dir, `${pid}.sock`),
        ompVersion: "18.16.0",
        cwd: "/tmp",
        startedAt,
      }),
    );
  }

  test("lists live registered hosts on another build, skips current, dead and unreadable registrations", async () => {
    const dir = hostsDir();
    register(dir, process.pid); // answers with an older build
    register(dir, 2 ** 22 + 1); // no such process
    writeFileSync(join(dir, "junk.json"), "{");
    const stale = await liveStaleHosts(dir, installed, async () => ({ bridgeVersion: "0.1.0+bbbbbbbb", runState: "running" }));
    expect(stale).toEqual([{ pid: process.pid, running: "bbbbbbbb", runState: "running", basis: "build" }]);
    expect(await liveStaleHosts(dir, installed, async () => ({ bridgeVersion: "0.1.0+aaaaaaaa" }))).toEqual([]);
  });

  test("a host that does not answer falls back to start time against the install mtime", async () => {
    const dir = hostsDir();
    register(dir, process.pid, "2026-11-04T10:00:00.000Z");
    expect(await liveStaleHosts(dir, installed, async () => null)).toEqual([
      { pid: process.pid, running: null, runState: null, basis: "start-time" },
    ]);
  });
});

describe("probeHello and the installed file", () => {
  test("reads bridgeVersion and runState from a real hello.ok, and null when nothing answers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stale-bridge-sock-"));
    const socketPath = join(dir, "h.sock");
    const server = Bun.listen({
      unix: socketPath,
      socket: {
        data(socket, chunk) {
          expect(JSON.parse(new TextDecoder().decode(chunk))).toEqual({ t: "ipc.hello", protocol: 1 });
          socket.write(`${JSON.stringify({ t: "ipc.hello.ok", host: { runState: "idle" }, bridgeVersion: "0.1.0+cccccccc" })}\n`);
        },
      },
    });
    try {
      expect(await probeHello(socketPath)).toEqual({ bridgeVersion: "0.1.0+cccccccc", runState: "idle" });
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await probeHello(join(dir, "missing.sock"))).toBeNull();
  });

  test("bridgeBuild is the first 8 hex of the file's sha256 and installedBridge carries its mtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "stale-bridge-file-"));
    try {
      const file = join(dir, "omp-mobile-bridge.js");
      writeFileSync(file, "abc");
      utimesSync(file, 1_700_000_000, 1_700_000_000);
      expect(bridgeBuild(file)).toBe("ba7816bf");
      expect(installedBridge(file)).toEqual({ build: "ba7816bf", mtimeMs: 1_700_000_000_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
