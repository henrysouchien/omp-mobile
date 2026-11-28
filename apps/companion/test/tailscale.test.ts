import { describe, expect, test } from "bun:test";
import { ENABLE_HTTPS_STEP, ENABLE_MAGICDNS_STEP, tailscaleServe, type CommandRunner } from "../src/tailscale";

type Reply = { exitCode: number; stdout?: string; stderr?: string };

/** Answers by subcommand (`status`, `cert`, `serve`) and records every argv. */
function fakeTailscale(replies: Record<string, Reply>) {
  const calls: string[][] = [];
  const run: CommandRunner = async (argv) => {
    calls.push(argv);
    const reply = replies[argv[1]!];
    if (!reply) throw new Error(`unexpected command ${argv.join(" ")}`);
    return { exitCode: reply.exitCode, stdout: reply.stdout ?? "", stderr: reply.stderr ?? "" };
  };
  return { run, calls };
}

const status = (overrides: Record<string, unknown> = {}): Reply => ({
  exitCode: 0,
  stdout: JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: "mac.tailnet.ts.net." },
    CertDomains: ["mac.tailnet.ts.net"],
    CurrentTailnet: { MagicDNSEnabled: true },
    ...overrides,
  }),
});

async function runHelper(replies: Record<string, Reply>, port = 47831) {
  const fake = fakeTailscale(replies);
  const lines: string[] = [];
  const result = await tailscaleServe({ port, run: fake.run, out: (line) => lines.push(line) });
  return { result, lines, calls: fake.calls.map((argv) => argv.slice(1).join(" ")) };
}

describe("tailscale-serve", () => {
  test("running + HTTPS enabled: checks the cert without writing files, serves the loopback port, prints the https URL", async () => {
    const { result, lines, calls } = await runHelper({ status: status(), cert: { exitCode: 0, stdout: "-----BEGIN CERTIFICATE-----" }, serve: { exitCode: 0 } }, 50000);
    expect(result).toEqual({ exitCode: 0, url: "https://mac.tailnet.ts.net" });
    expect(calls).toEqual([
      "status --json",
      "cert --cert-file - --key-file - mac.tailnet.ts.net",
      "serve --bg --https=443 http://127.0.0.1:50000",
    ]);
    expect(lines.join("\n")).toContain("pair --base-url https://mac.tailnet.ts.net --qr");
    expect(lines.join("\n")).not.toContain("BEGIN CERTIFICATE");
  });

  test("HTTPS not enabled (no cert domain): prints the admin-console step, exits 2, never serves", async () => {
    const { result, lines, calls } = await runHelper({ status: status({ CertDomains: null }) });
    expect(result.exitCode).toBe(2);
    expect(lines).toContain(ENABLE_HTTPS_STEP);
    expect(calls).toEqual(["status --json"]);
  });

  test("cert refused by the control plane: admin-console step, exit 2; other cert failures exit 1", async () => {
    const refused = await runHelper({
      status: status(),
      cert: { exitCode: 1, stderr: "500 Internal Server Error: your Tailscale account does not support getting TLS certs\n" },
    });
    expect(refused.result.exitCode).toBe(2);
    expect(refused.lines).toContain(ENABLE_HTTPS_STEP);
    expect(refused.calls).not.toContain("serve --bg --https=443 http://127.0.0.1:47831");

    const denied = await runHelper({ status: status(), cert: { exitCode: 1, stderr: "Access denied: cert access denied\n" } });
    expect(denied.result.exitCode).toBe(1);
    expect(denied.lines).not.toContain(ENABLE_HTTPS_STEP);
  });

  test("stopped, missing, or nameless Tailscale stops before cert/serve", async () => {
    const stopped = await runHelper({ status: status({ BackendState: "Stopped" }) });
    expect(stopped.result.exitCode).toBe(1);
    expect(stopped.lines.join("\n")).toContain("Tailscale is Stopped");

    const missing = await runHelper({});
    expect(missing.result.exitCode).toBe(1);
    expect(missing.lines.join("\n")).toContain("Install Tailscale");

    const noMagicDns = await runHelper({ status: status({ CurrentTailnet: { MagicDNSEnabled: false } }) });
    expect(noMagicDns.result.exitCode).toBe(2);
    expect(noMagicDns.lines).toContain(ENABLE_MAGICDNS_STEP);

    for (const outcome of [stopped, missing, noMagicDns]) expect(outcome.calls.filter((c) => !c.startsWith("status"))).toEqual([]);
  });

  test("a failing `tailscale serve` exits 1 with its error and no URL", async () => {
    const { result, lines } = await runHelper({ status: status(), cert: { exitCode: 0 }, serve: { exitCode: 1, stderr: "serve config denied" } });
    expect(result).toEqual({ exitCode: 1 });
    expect(lines.join("\n")).toContain("serve config denied");
  });
});
