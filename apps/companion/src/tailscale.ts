/** Runs a command to completion; injected so the decision logic is testable without a tailnet. */
export type CommandRunner = (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export const bunCommandRunner: CommandRunner = async (argv) => {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
};

export const ENABLE_HTTPS_STEP =
  "Enable HTTPS certificates for your tailnet: https://login.tailscale.com/admin/dns → HTTPS Certificates → Enable HTTPS.";
export const ENABLE_MAGICDNS_STEP = "Enable MagicDNS for your tailnet: https://login.tailscale.com/admin/dns → MagicDNS → Enable MagicDNS.";

export interface TailscaleServeResult {
  /** 0 served; 1 Tailscale missing/stopped or a command failed; 2 the tailnet needs an admin-console change. */
  exitCode: 0 | 1 | 2;
  /** `https://<magicdns-name>` once serving. */
  url?: string;
}

interface StatusJson {
  BackendState?: string;
  Self?: { DNSName?: string };
  CertDomains?: string[] | null;
  CurrentTailnet?: { MagicDNSEnabled?: boolean } | null;
}

/**
 * `tailscale-serve`: exposes the loopback companion on the tailnet at `https://<magicdns-name>` via Tailscale Serve
 * (the companion itself never binds beyond 127.0.0.1). Checks, in order: Tailscale running, MagicDNS name, HTTPS
 * certificates (status `CertDomains`, then a real `tailscale cert` whose PEM output is discarded), then serves.
 */
export async function tailscaleServe(opts: { port: number; run: CommandRunner; out: (line: string) => void; tailscale?: string }): Promise<TailscaleServeResult> {
  const { run, out } = opts;
  const bin = opts.tailscale ?? "tailscale";
  const exec = async (args: string[]) => {
    try {
      return await run([bin, ...args]);
    } catch (error) {
      return { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
  };

  const status = await exec(["status", "--json"]);
  let parsed: StatusJson;
  try {
    parsed = JSON.parse(status.stdout) as StatusJson;
  } catch {
    out(`Could not read \`${bin} status --json\` (exit ${status.exitCode}): ${status.stderr.trim() || "no output"}`);
    out("Install Tailscale (https://tailscale.com/download/mac) and sign in, then retry.");
    return { exitCode: 1 };
  }
  if (parsed.BackendState !== "Running") {
    out(`Tailscale is ${parsed.BackendState ?? "not running"}; start it and sign in (\`${bin} up\` or the menu-bar app), then retry.`);
    return { exitCode: 1 };
  }
  const name = parsed.Self?.DNSName?.replace(/\.$/, "") ?? "";
  if (!name || parsed.CurrentTailnet?.MagicDNSEnabled === false) {
    out("This Mac has no MagicDNS name.");
    out(ENABLE_MAGICDNS_STEP);
    return { exitCode: 2 };
  }
  out(`Tailscale is running; this Mac is ${name}.`);

  if (!(parsed.CertDomains ?? []).includes(name)) {
    out(`HTTPS certificates are not enabled for this tailnet (no certificate domain for ${name}).`);
    out(ENABLE_HTTPS_STEP);
    return { exitCode: 2 };
  }
  // "-" sends the PEMs to our stdout, which is discarded: nothing is written to disk.
  const cert = await exec(["cert", "--cert-file", "-", "--key-file", "-", name]);
  if (cert.exitCode !== 0) {
    const detail = cert.stderr.trim() || `exit ${cert.exitCode}`;
    if (/support getting TLS certs|HTTPS|not enabled/i.test(detail)) {
      out(`Tailscale could not issue a certificate for ${name}: ${detail}`);
      out(ENABLE_HTTPS_STEP);
      return { exitCode: 2 };
    }
    out(`\`${bin} cert ${name}\` failed: ${detail}`);
    return { exitCode: 1 };
  }
  out(`HTTPS certificate for ${name} is available.`);

  const target = `http://127.0.0.1:${opts.port}`;
  const serve = await exec(["serve", "--bg", "--https=443", target]);
  if (serve.exitCode !== 0) {
    out(`\`${bin} serve --bg --https=443 ${target}\` failed: ${serve.stderr.trim() || serve.stdout.trim() || `exit ${serve.exitCode}`}`);
    return { exitCode: 1 };
  }
  const url = `https://${name}`;
  out(`Serving ${target} on the tailnet at ${url} (Tailscale Serve, tailnet only; stop with \`${bin} serve --https=443 off\`).`);
  out(`Pair the phone with: omp-mobile-companion pair --base-url ${url} --qr`);
  return { exitCode: 0, url };
}
