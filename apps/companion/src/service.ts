import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SERVICE_LABEL = "dev.omp.mobile.companion";

export interface LaunchAgentSpec {
  label: string;
  /** What runs, before the `serve` argument: a released binary, or Bun and a bundle. */
  program: readonly string[];
  /** `$OMP_MOBILE_HOME` for the service. */
  ompMobileHome: string;
  /** PATH for the service (launchd starts agents with a minimal one). */
  path: string;
  stdoutPath: string;
  stderrPath: string;
}

const xml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** PATH with bun and Homebrew first, so `omp`, `bun` and `tmux` resolve under launchd. */
export function servicePath(home = homedir()): string {
  return [join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

export function launchAgentPlistPath(label = SERVICE_LABEL, home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** The LaunchAgent plist: `<program…> serve`, started at login and restarted whenever it exits. */
export function renderLaunchAgentPlist(spec: LaunchAgentSpec): string {
  const args = [...spec.program, "serve"].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(spec.path)}</string>
    <key>OMP_MOBILE_HOME</key>
    <string>${xml(spec.ompMobileHome)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xml(spec.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.stderrPath)}</string>
</dict>
</plist>
`;
}

function launchctl(args: string[]): { code: number; output: string } {
  const res = Bun.spawnSync(["launchctl", ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: res.exitCode, output: `${res.stdout.toString()}${res.stderr.toString()}`.trim() };
}

const domain = () => `gui/${process.getuid!()}`;

/** Writes the plist and (re)loads it with `launchctl bootstrap`. Returns human-readable steps. */
export function installService(spec: LaunchAgentSpec, plistPath = launchAgentPlistPath(spec.label)): string[] {
  const steps: string[] = [];
  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(spec.stdoutPath), { recursive: true, mode: 0o700 });
  const booted = launchctl(["bootout", `${domain()}/${spec.label}`]);
  if (booted.code === 0) {
    steps.push(`Stopped the running ${spec.label} (launchctl bootout ${domain()}/${spec.label}).`);
    // bootout returns before launchd has removed the job; a bootstrap in that window fails with EIO (5).
    for (let i = 0; i < 50 && launchctl(["print", `${domain()}/${spec.label}`]).code === 0; i++) Bun.sleepSync(100);
  }
  writeFileSync(plistPath, renderLaunchAgentPlist(spec), { mode: 0o644 });
  steps.push(`Wrote ${plistPath}.`);
  const res = launchctl(["bootstrap", domain(), plistPath]);
  if (res.code !== 0) throw new Error(`launchctl bootstrap ${domain()} ${plistPath} failed (${res.code}): ${res.output}`);
  steps.push(`Loaded it: launchctl bootstrap ${domain()} ${plistPath} (starts now and at every login; restarts if it exits).`);
  steps.push(`Logs: ${spec.stdoutPath} and ${spec.stderrPath}.`);
  return steps;
}

/** Unloads the agent (if loaded) and deletes its plist. */
export function uninstallService(label = SERVICE_LABEL, plistPath = launchAgentPlistPath(label)): string[] {
  const steps: string[] = [];
  const res = launchctl(["bootout", `${domain()}/${label}`]);
  steps.push(res.code === 0 ? `Unloaded ${label} (launchctl bootout ${domain()}/${label}).` : `${label} was not loaded.`);
  if (existsSync(plistPath)) {
    unlinkSync(plistPath);
    steps.push(`Deleted ${plistPath}.`);
  } else {
    steps.push(`No plist at ${plistPath}.`);
  }
  return steps;
}
