import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { writeJsonAtomic } from "./state/devices";

/** A directory the phone may list sessions for and launch OMP in. `cwd` is stored canonical (realpath). */
export interface ProjectConfig {
  name: string;
  cwd: string;
}

export interface LaunchConfig {
  /** OMP executable (resolved on the companion's PATH when not absolute). */
  ompPath: string;
  /** Appended after the mode flags, e.g. `["--trusted-extension", "/path/bridge.js"]`. */
  extraArgs: string[];
  /** Set in the launched tmux session (`new-session -e`). `OMP_MOBILE_HOME` is always set to the companion's home. */
  env: Record<string, string>;
  /** `tmux -L <name>` for launched sessions; null = the server the companion lists terminals from (default server). */
  tmuxSocket: string | null;
  /**
   * Refuse to launch unless the bridge is installed in the launched OMP's agent dir (resolved from `env` and a
   * `--profile` in `extraArgs`; default `~/.omp/agent/extensions/`), or `extraArgs` has `--trusted-extension`.
   */
  extensionCheck: boolean;
}

/** `$OMP_MOBILE_HOME/companion/config.json`. */
export interface CompanionConfig {
  projects: ProjectConfig[];
  launch: LaunchConfig;
  /** OMP sessions root; null = OMP's default (`~/.omp/agent/sessions`, or `$XDG_DATA_HOME/omp/sessions` when that exists). */
  sessionsDir: string | null;
  /**
   * WebSocket `Origin`s accepted besides the socket's own (`Host`), e.g. `https://mac.tailnet.ts.net` when a proxy in
   * front of the companion rewrites `Host`. Stored normalized (`URL.origin`). Set with `serve --allow-origin`.
   */
  allowedOrigins: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a valid environment variable name");

/** Missing keys take their defaults so a hand-written minimal file works; unknown keys are rejected. */
export const CompanionConfigSchema = z.strictObject({
  projects: z
    .array(z.strictObject({ name: z.string().trim().min(1), cwd: z.string().startsWith("/") }))
    .default([])
    .superRefine((projects, ctx) => {
      const seen = new Set<string>();
      projects.forEach((p, i) => {
        if (seen.has(p.cwd)) ctx.addIssue({ code: "custom", message: "duplicates another project's cwd", path: [i, "cwd"] });
        seen.add(p.cwd);
      });
    }),
  launch: z
    .strictObject({
      ompPath: z.string().min(1).default("omp"),
      extraArgs: z.array(z.string()).default([]),
      env: z.record(EnvName, z.string()).default({}),
      tmuxSocket: z.string().regex(/^[A-Za-z0-9_.-]+$/, "must be a tmux socket name").nullable().default(null),
      extensionCheck: z.boolean().default(true),
    })
    .prefault({}),
  sessionsDir: z.string().startsWith("/").nullable().default(null),
  allowedOrigins: z
    .array(z.string().refine((value) => normalizeOrigin(value) === value, "must be a normalized http(s) origin, e.g. https://mac.tailnet.ts.net"))
    .default([]),
});

/** Shared launch/usage precedence. Only an explicit profile is extracted; session flags stay launch-only. */
export function resolveOmpProfile(env: Readonly<Record<string, string | undefined>>, extraArgs: readonly string[]): string | undefined {
  let argProfile: string | undefined;
  extraArgs.forEach((arg, i) => {
    if (arg === "--profile") argProfile = extraArgs[i + 1];
    else if (arg.startsWith("--profile=")) argProfile = arg.slice("--profile=".length);
  });
  return (argProfile ?? env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
}

/** `scheme://host[:port]` of an http(s) URL; null for anything else. */
export function normalizeOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** Adds an extra accepted WebSocket Origin; returns the config unchanged when it is already allowed. */
export function addAllowedOrigin(config: CompanionConfig, url: string): { config: CompanionConfig; origin: string } {
  const origin = normalizeOrigin(url);
  if (!origin) throw new ConfigError(`${url} is not an http(s) URL`);
  if (config.allowedOrigins.includes(origin)) return { config, origin };
  return { config: { ...config, allowedOrigins: [...config.allowedOrigins, origin] }, origin };
}

export function defaultConfig(): CompanionConfig {
  return CompanionConfigSchema.parse({});
}

/** realpath of an existing path, else the resolved path (OMP's `resolveEquivalentPath`). */
export function realpathOrResolved(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * A directory as OMP reports it (`cwd` of hosts and session headers): the realpath, with macOS's `/private` prefix
 * dropped when the short alias is the same directory (`/private/tmp/x` → `/tmp/x`, OMP's `standardizeMacOSPath`).
 * Project cwds are stored in this form and every cwd comparison goes through it.
 */
export function canonicalPath(path: string): string {
  const real = realpathOrResolved(path);
  if (process.platform !== "darwin" || !real.startsWith("/private/")) return real;
  const alias = real.slice("/private".length);
  try {
    return realpathSync(alias) === real ? alias : real;
  } catch {
    return real;
  }
}

/** Reads the config; a missing file is the default config. Throws `ConfigError` on unreadable or invalid JSON. */
export function loadConfig(file: string): CompanionConfig {
  if (!existsSync(file)) return defaultConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ConfigError(`${file}: not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  const parsed = CompanionConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigError(`${file}: ${issues}`);
  }
  return parsed.data;
}

/** Loads the config, writing the defaults first when the file does not exist yet. */
export function ensureConfig(file: string): CompanionConfig {
  if (!existsSync(file)) saveConfig(file, defaultConfig());
  return loadConfig(file);
}

export function saveConfig(file: string, config: CompanionConfig): void {
  writeJsonAtomic(file, config);
}

/** The configured project whose cwd is `cwd` (compared canonically), if any. */
export function findProject(config: CompanionConfig, cwd: string): ProjectConfig | null {
  const canonical = canonicalPath(cwd);
  return config.projects.find((p) => p.cwd === cwd || canonicalPath(p.cwd) === canonical) ?? null;
}

/** Adds an existing directory as a project (stored as its realpath). */
export function addProject(config: CompanionConfig, cwd: string, name?: string): { config: CompanionConfig; project: ProjectConfig } {
  const canonical = canonicalPath(cwd);
  let isDir = false;
  try {
    isDir = statSync(canonical).isDirectory();
  } catch {
    // Reported below.
  }
  if (!isDir) throw new ConfigError(`${cwd} is not an existing directory`);
  if (findProject(config, canonical)) throw new ConfigError(`${canonical} is already a project`);
  const projectName = (name ?? basename(canonical)).trim() || canonical;
  const project = { name: projectName, cwd: canonical };
  return { config: { ...config, projects: [...config.projects, project] }, project };
}

/** Removes the project for `cwd` (canonical or as stored); `removed` is null when none matched. */
export function removeProject(config: CompanionConfig, cwd: string): { config: CompanionConfig; removed: ProjectConfig | null } {
  const removed = findProject(config, cwd);
  if (!removed) return { config, removed: null };
  return { config: { ...config, projects: config.projects.filter((p) => p !== removed) }, removed };
}
