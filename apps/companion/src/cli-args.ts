import { DEFAULT_HOSTNAME, DEFAULT_PORT } from "./server";
import { SERVICE_LABEL } from "./service";

export type Flags = Record<string, string | true>;

interface CommandSpec {
  /** The command's line(s) in the usage text, starting with its synopsis. */
  help: string;
  flags: Record<string, "string" | "boolean">;
  /** Positional argument names; a `?` suffix marks an optional one. */
  positionals: readonly string[];
  /** Extra cross-argument rule; returns the usage error, if any. `packaged`: running as a compiled binary. */
  check?(positional: readonly string[], flags: Flags, packaged: boolean): string | null;
}

const COMMANDS = {
  serve: {
    help: `serve [--port ${DEFAULT_PORT}] [--host ${DEFAULT_HOSTNAME}] [--tmux-socket NAME] [--allow-origin URL] [--history-db PATH]
                              Run the HTTP + WebSocket service (loopback only). --allow-origin stores URL's origin in
                              the config as an extra accepted WebSocket Origin (for proxies that rewrite Host).
                              --history-db selects OMP's read-only history DB (default ~/.omp/agent/history.db).`,
    flags: { port: "string", host: "string", "tmux-socket": "string", "allow-origin": "string", "history-db": "string" },
    positionals: [],
  },
  pair: {
    help: `pair [--base-url URL] [--qr]
                              Print a one-time pairing code (5 minutes, single use) and an ompmobile://pair
                              deep link for it (base URL default http://${DEFAULT_HOSTNAME}:${DEFAULT_PORT}); --qr also
                              draws the link as a QR code for the iPhone camera. Works while serve runs.`,
    flags: { "base-url": "string", qr: "boolean" },
    positionals: [],
  },
  "tailscale-serve": {
    help: `tailscale-serve [--port ${DEFAULT_PORT}]
                              Publish the companion on your tailnet at https://<this Mac's MagicDNS name> with
                              Tailscale Serve and print the URL for pair --base-url. Exit 2: enable HTTPS/MagicDNS first.`,
    flags: { port: "string" },
    positionals: [],
  },
  devices: {
    help: `devices                     List paired devices as JSON.`,
    flags: {},
    positionals: [],
  },
  revoke: {
    help: `revoke <deviceId> [--yes]   Revoke a device (asks first unless --yes); a running server closes its sockets within
                              a second.`,
    flags: { yes: "boolean" },
    positionals: ["deviceId"],
  },
  "install-extension": {
    help: `install-extension [--yes] [--target PATH]
                              Copy the built OMP extension bridge into ~/.omp/agent/extensions/ (or PATH; asks first
                              unless --yes), then list the live OMP hosts still on an older bridge.`,
    flags: { yes: "boolean", target: "string" },
    positionals: [],
  },
  status: {
    help: `status [--tmux-socket NAME] Print live OMP hosts and tmux terminals as JSON.`,
    flags: { "tmux-socket": "string" },
    positionals: [],
  },
  projects: {
    help: `projects list               Print configured projects as JSON.
  projects add <cwd> [--name NAME]
                              Allow the phone to list sessions and launch OMP in <cwd> (stored as its realpath).
  projects remove <cwd>       Remove a project.`,
    flags: { name: "string" },
    positionals: ["action?", "cwd?"],
    check([action, cwd], flags) {
      if (action !== undefined && action !== "list" && action !== "add" && action !== "remove") {
        return `unknown projects action ${action} (list | add | remove)`;
      }
      if ((action === "add" || action === "remove") && cwd === undefined) return `projects ${action} needs <cwd>`;
      if ((action === undefined || action === "list") && cwd !== undefined) return `unexpected argument ${cwd}`;
      if (flags.name !== undefined && action !== "add") return "--name only applies to projects add";
      return null;
    },
  },
  "install-service": {
    help: `install-service [--sha REV [--repo DIR]] [--yes]
                              Install and start the LaunchAgent ${SERVICE_LABEL} (runs serve at login, restarts on
                              exit). A released binary installs itself and takes no --sha. From a checkout, --sha REV
                              is required: that commit is exported from git's objects into a scratch dir and bundled
                              into ~/.omp-mobile/companion/releases/<sha>/companion.js, so a restart never reads a
                              checkout (--repo defaults to this one). Replaces the one macOS-user LaunchAgent, so it
                              asks first unless --yes.`,
    flags: { sha: "string", repo: "string", yes: "boolean" },
    positionals: [],
    check: (_positional, flags, packaged) => {
      if (packaged) return flags.sha !== undefined || flags.repo !== undefined ? "this binary installs itself: --sha and --repo build from a checkout" : null;
      return typeof flags.sha === "string" ? null : "install-service needs --sha REV";
    },
  },
  version: {
    help: `version                     Print this companion's version.`,
    flags: {},
    positionals: [],
  },
  "uninstall-service": {
    help: `uninstall-service [--yes]   Stop and remove the LaunchAgent (asks first unless --yes).`,
    flags: { yes: "boolean" },
    positionals: [],
  },
} satisfies Record<string, CommandSpec>;

export type CommandName = keyof typeof COMMANDS;

const ENVIRONMENT = "Environment: OMP_MOBILE_HOME (default ~/.omp-mobile); OMP_MOBILE_HISTORY_DB (serve history DB, overridden by --history-db). Config: $OMP_MOBILE_HOME/companion/config.json.";

export const USAGE = `omp-mobile-companion <command> [options]   (omp-mobile-companion <command> --help for one command)

Commands:
${Object.values(COMMANDS)
  .map((spec) => `  ${spec.help}`)
  .join("\n")}

${ENVIRONMENT}`;

export function commandUsage(command: CommandName): string {
  return `usage: omp-mobile-companion ${COMMANDS[command].help}\n\n${ENVIRONMENT}`;
}

export type ParsedCommand =
  /** Print `text` to stdout and exit 0. */
  | { kind: "help"; text: string }
  /** Print `message` and `text` to stderr and exit 2, without doing anything else. */
  | { kind: "usage-error"; message: string; text: string }
  | { kind: "run"; command: CommandName; positional: string[]; flags: Flags };

const isCommand = (name: string): name is CommandName => Object.hasOwn(COMMANDS, name);
const isHelp = (arg: string) => arg === "-h" || arg === "--help";

/**
 * Validates a whole command line before any command runs: `-h`/`--help` anywhere prints that command's usage, and an
 * unknown command, option or argument, a missing value or a missing argument is a usage error.
 */
export function parseCommand(argv: readonly string[], packaged = false): ParsedCommand {
  const [command, ...args] = argv;
  if (command === undefined || isHelp(command)) return { kind: "help", text: USAGE };
  if (command === "help") {
    const [topic, ...extra] = args;
    if (topic === undefined) return { kind: "help", text: USAGE };
    if (!isCommand(topic) || extra.length > 0) return { kind: "usage-error", message: `unknown command ${[topic, ...extra].join(" ")}`, text: USAGE };
    return { kind: "help", text: commandUsage(topic) };
  }
  if (!isCommand(command)) return { kind: "usage-error", message: `unknown command ${command}`, text: USAGE };
  const text = commandUsage(command);
  if (args.some(isHelp)) return { kind: "help", text };

  const spec: CommandSpec = COMMANDS[command];
  const error = (message: string): ParsedCommand => ({ kind: "usage-error", message, text });
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    if (!arg.startsWith("--")) return error(`unknown option ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const kind = Object.hasOwn(spec.flags, name) ? spec.flags[name] : undefined;
    if (!kind) return error(`unknown option --${name}`);
    if (name in flags) return error(`--${name} given twice`);
    if (kind === "boolean") {
      if (inline !== undefined) return error(`--${name} takes no value`);
      flags[name] = true;
      continue;
    }
    const value = inline ?? (args[i + 1]?.startsWith("-") ? undefined : args[++i]);
    if (!value) return error(`--${name} needs a value`);
    flags[name] = value;
  }
  const required = spec.positionals.filter((p) => !p.endsWith("?"));
  if (positional.length < required.length) return error(`missing <${required[positional.length]}>`);
  if (positional.length > spec.positionals.length) return error(`unexpected argument ${positional[spec.positionals.length]}`);
  const invalid = spec.check?.(positional, flags, packaged);
  if (invalid) return error(invalid);
  return { kind: "run", command, positional, flags };
}
