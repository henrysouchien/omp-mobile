import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { UsageAmount, UsageResponse, type HttpErrorCode, type UsageAccount, type UsageMeter, type UsageSource } from "@omp-mobile/contracts";
import { z } from "zod";
import { resolveOmpProfile, type CompanionConfig } from "./config";

export const USAGE_TIMEOUT_MS = 30_000;
export const USAGE_CACHE_TTL_MS = 30_000;
export const USAGE_STDOUT_LIMIT = 4 * 1024 * 1024;
export const USAGE_STDERR_LIMIT = 64 * 1024;

/** Only fixed, privacy-safe messages/reasons cross the HTTP/log boundary. */
export class UsageError extends Error {
  constructor(readonly code: HttpErrorCode, readonly reason: string) {
    super(code === "usage-timeout" ? "Usage timed out on this Mac" : code === "usage-unavailable" ? "Usage is unavailable on this Mac" : "The companion could not read provider usage");
    this.name = "UsageError";
  }
}

export interface UsageProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}
export interface UsageCommandOptions {
  cwd: string;
  env: Record<string, string>;
}
/** Injectable argv-only spawn seam. The adapter, not the runner, owns deadlines, output bounds and reaping. */
export type UsageCommandRunner = (argv: readonly string[], options: UsageCommandOptions) => UsageProcess;

export const spawnUsageCommand: UsageCommandRunner = (argv, options) => {
  const child = Bun.spawn([...argv], { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => child.kill("SIGKILL") };
};

const Finite = z.number().finite();
const Epoch = Finite.refine((value) => Number.isFinite(new Date(value).getTime()));
const InputWindow = z.object({ id: z.string(), label: z.string(), durationMs: Finite.nonnegative().optional(), resetsAt: Epoch.optional(), resetLabel: z.string().optional() });
const InputScope = z.object({
  provider: z.string(), accountId: z.string().optional(), projectId: z.string().optional(), orgId: z.string().optional(),
  modelId: z.string().optional(), tier: z.string().optional(), windowId: z.string().optional(), shared: z.boolean().optional(), sharedGroup: z.string().optional(),
});
const InputLimit = z.object({ id: z.string(), label: z.string(), scope: InputScope, window: InputWindow.optional(), amount: UsageAmount.strip(), status: z.enum(["ok", "warning", "exhausted", "unknown"]).optional(), notes: z.array(z.string()).optional() });
const InputReport = z.object({ provider: z.string().min(1), fetchedAt: Epoch, limits: z.array(InputLimit), metadata: z.unknown().optional(), notes: z.array(z.string()).optional() });
const InputAccount = z.object({
  provider: z.string().min(1), type: z.enum(["api_key", "oauth"]), email: z.string().optional(), accountId: z.string().optional(),
  projectId: z.string().optional(), orgId: z.string().optional(), orgName: z.string().optional(), enterpriseUrl: z.string().optional(),
});
const InputCapacity = z.object({ window: z.string(), durationMs: Finite.nonnegative().optional(), meter: z.string().optional(), accounts: Finite.int().nonnegative(), usedAccounts: Finite, remainingAccounts: Finite });
// Additive upstream boundary; explicitly projected into the strict product-neutral contract below.
const InputSnapshot = z.object({
  generatedAt: Epoch,
  reports: z.array(InputReport),
  accountsWithoutUsage: z.array(InputAccount),
  disabledCredentials: z.array(InputAccount),
  capacity: z.record(z.string().min(1), z.array(InputCapacity)),
});
type InputReport = z.infer<typeof InputReport>;
type InputLimit = z.infer<typeof InputLimit>;

const identityKeys = ["email", "accountId", "projectId", "orgId", "orgName", "enterpriseUrl"] as const;
const privateKey = /email|account.?id|org.?id|org.?name|project.?id|enterprise|credential|token|secret|endpoint|base.?url/i;
const unsafeText = /[\u0000-\u001f\u007f-\u009f]|\b[^\s@]+@[^\s@]+\.[^\s@]+|(?:https?:\/\/|www\.)/i;
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const iso = (value: number): string => new Date(value).toISOString();

/** Collect even identities in unknown optional metadata; none are forwarded as incidental labels or notes. */
function privateStrings(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) privateStrings(item, found);
  else for (const [key, item] of Object.entries(record(value))) {
    if (privateKey.test(key) && (typeof item === "string" || typeof item === "number")) {
      if (String(item)) found.add(String(item).toLowerCase());
    }
    if (item !== null && typeof item === "object") privateStrings(item, found);
  }
  return found;
}

function displayText(value: unknown, fallback: string, secrets: ReadonlySet<string>): string {
  const text = string(value)?.trim();
  if (!text || text.length > 512 || unsafeText.test(text)) return fallback;
  const lower = text.toLowerCase();
  if ([...secrets].some((secret) => lower.includes(secret))) return fallback;
  return text;
}

function notices(values: readonly string[] | undefined, secrets: ReadonlySet<string>): string[] {
  return [...new Set((values ?? []).map((value) => {
    const safe = displayText(value, "", secrets);
    if (safe) return safe;
    if (/observed.*spend|spend.*observed/i.test(value)) return "Observed spend only; remaining capacity may not be complete";
    if (/carried.forward|last.good|cached.*(?:usage|report)|previously.fetched/i.test(value)) return "Provider returned previously fetched usage";
    if (/idle.*window|window.*idle/i.test(value)) return "Provider reports an idle quota window";
    if (/no standalone|no.*quota.*endpoint|does not.*(?:quota|capacity)/i.test(value)) return "This provider does not report remaining capacity";
    return "Provider supplied an additional usage caveat";
  }))].slice(0, 64);
}

function identity(fields: Record<string, unknown>, limits: readonly InputLimit[] = []): (readonly [string, string[]])[] {
  return identityKeys.flatMap((key) => {
    const values = new Set<string>();
    const add = (value: unknown) => {
      const text = string(value);
      if (text) values.add(key === "email" ? text.toLowerCase() : text);
    };
    add(fields[key]);
    for (const limit of limits) add(record(limit.scope)[key]);
    return values.size ? [[key, [...values].sort()] as const] : [];
  });
}

/** Match OMP usage-cli.ts reportAccountLabel, excluding private project/enterprise fallbacks and org qualifiers. */
function reportLabel(report: InputReport, index: number): string {
  const meta = record(report.metadata);
  for (const key of ["email", "accountId"] as const) {
    const value = string(meta[key]);
    if (value) return accountLabel(value, `account ${index + 1}`);
  }
  // OMP would prefer projectId here; the mobile wire intentionally never publishes a project identifier.
  if (string(meta.projectId)) return `account ${index + 1}`;
  for (const limit of report.limits) {
    if (limit.scope.accountId) return accountLabel(limit.scope.accountId, `account ${index + 1}`);
    if (limit.scope.projectId) return `account ${index + 1}`;
  }
  return `account ${index + 1}`;
}

function accountLabel(value: string, fallback: string): string {
  // Email/account names are the sole intentional identity exception. Do not truncate or mutate valid labels.
  return value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]|https?:\/\/|www\./i.test(value) ? value : fallback;
}

function usedFraction(amount: UsageMeter["amount"]): number | undefined {
  if (amount.usedFraction !== undefined) return amount.usedFraction;
  if (amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) return amount.used / amount.limit;
  if (amount.unit === "percent" && amount.used !== undefined) return amount.used / 100;
  if (amount.remainingFraction !== undefined) return Math.max(0, 1 - amount.remainingFraction);
  return undefined;
}

const providerLabels: Readonly<Record<string, string>> = {
  anthropic: "Anthropic", "openai-codex": "OpenAI Codex", "google-antigravity": "Google Antigravity", cursor: "Cursor",
  "xai-oauth": "xAI", "ollama-cloud": "Ollama Cloud", "muse-code": "Muse Code", "kimi-code": "Kimi Code",
};

/** No raw JSON, metadata, credential IDs or error strings escape this allowlisted projection. */
export function projectUsageSnapshot(raw: unknown, cachedAt: number): UsageResponse {
  const parsed = InputSnapshot.safeParse(raw);
  if (!parsed.success) throw new UsageError("internal", "invalid-output");
  const snapshot = parsed.data;
  const secrets = privateStrings(raw);
  for (const row of record(raw).disabledCredentials as unknown[]) {
    const credentialId = record(row).id;
    if (typeof credentialId === "number" || typeof credentialId === "string") secrets.add(String(credentialId).toLowerCase());
  }
  const sources = new Map<string, UsageSource>();
  const accounts = new Map<string, UsageAccount>();
  const meterMaps = new Map<UsageAccount, Map<string, UsageMeter>>();
  const source = (provider: string): UsageSource => {
    let current = sources.get(provider);
    if (!current) {
      const safeProvider = displayText(provider, "", secrets);
      current = { id: safeProvider && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(safeProvider) ? safeProvider : `source_${hash(provider)}`, label: Object.hasOwn(providerLabels, provider) ? providerLabels[provider]! : displayText(provider, "Provider", secrets), capacity: [], accounts: [] };
      sources.set(provider, current);
    }
    return current;
  };
  let unidentified = 0;
  const account = (provider: string, fields: Record<string, unknown>, limits: readonly InputLimit[], label: string, availability: UsageAccount["availability"]): UsageAccount => {
    const tuple = identity(fields, limits);
    const key = hash([provider, tuple.length ? tuple : ["snapshot", snapshot.generatedAt, unidentified++]]);
    const mapKey = `${provider}:${key}`;
    let current = accounts.get(mapKey);
    if (!current) {
      current = { id: key, label, availability, notices: [], meters: [] };
      accounts.set(mapKey, current);
      source(provider).accounts.push(current);
      meterMaps.set(current, new Map());
    }
    return current;
  };
  const providerIndexes = new Map<string, number>();
  for (const report of snapshot.reports) {
    const index = providerIndexes.get(report.provider) ?? 0;
    providerIndexes.set(report.provider, index + 1);
    const meta = record(report.metadata);
    const current = account(report.provider, meta, report.limits, reportLabel(report, index), "available");
    current.availability = "available";
    // If upstream includes multiple records for one identity, keep the oldest observation visible, not false freshness.
    const fetchedAt = iso(report.fetchedAt);
    if (!current.fetchedAt || fetchedAt < current.fetchedAt) current.fetchedAt = fetchedAt;
    const plan = displayText(meta.planType ?? meta.tier, "", secrets);
    if (plan) current.plan = plan;
    current.notices.push(...notices(report.notes, secrets));
    if (report.limits.length === 0) current.notices.push("This provider does not report remaining capacity");
    const meters = meterMaps.get(current)!;
    for (const limit of report.limits) {
      const windowKey = limit.window?.id ?? limit.scope.windowId ?? null;
      const key = limit.scope.sharedGroup
        ? hash([current.id, "shared", limit.scope.sharedGroup, windowKey, limit.amount.unit])
        : hash([current.id, limit.id, limit.scope.modelId, limit.scope.tier, windowKey]);
      const fraction = usedFraction(limit.amount);
      const status = limit.status && limit.status !== "unknown" ? limit.status : fraction === undefined ? "unknown" : fraction >= 1 ? "exhausted" : fraction >= 0.8 ? "warning" : "ok";
      const meter: UsageMeter = {
        id: key, label: displayText(limit.label, "Usage limit", secrets), amount: { ...limit.amount }, status,
        notices: notices(limit.notes, secrets),
        ...(limit.scope.sharedGroup ? { sharedGroup: hash([current.id, limit.scope.sharedGroup]) } : {}),
        ...(limit.window ? { window: {
          label: displayText(limit.window.label, "Quota window", secrets),
          ...(limit.window.durationMs === undefined ? {} : { durationMs: limit.window.durationMs }),
          ...(limit.window.resetsAt === undefined ? {} : { resetsAt: iso(limit.window.resetsAt) }),
          ...(limit.window.resetLabel === undefined ? {} : { resetLabel: displayText(limit.window.resetLabel, "resets", secrets) }),
        } } : {}),
      };
      const previous = meters.get(key);
      if (previous) {
        // Routing copies of one shared quota are never summed. Retain the binding observation if they differ.
        const combinedNotices = [...new Set([...previous.notices, ...meter.notices])].slice(0, 64);
        if ((fraction ?? -Infinity) > (usedFraction(previous.amount) ?? -Infinity)) meters.set(key, { ...meter, notices: combinedNotices });
        else previous.notices = combinedNotices;
      } else meters.set(key, meter);
    }
    current.meters = [...meters.values()];
  }
  for (const [rows, availability] of [[snapshot.accountsWithoutUsage, "unavailable"], [snapshot.disabledCredentials, "disabled"]] as const) {
    for (const row of rows) {
      const fallback = row.type === "api_key" ? "API key" : "OAuth account";
      const label = accountLabel(row.email ?? row.accountId ?? fallback, fallback);
      const current = account(row.provider, row, [], label, availability);
      if (current.availability === "available") continue;
      if (availability === "disabled") current.availability = "disabled";
      current.notices.push(availability === "disabled" ? "This account is disabled in OMP. Check its sign-in on this Mac" : "Usage is unavailable for this account. Check OMP on this Mac");
    }
  }
  for (const [provider, capacities] of Object.entries(snapshot.capacity)) {
    const current = source(provider);
    capacities.forEach((capacity, index) => {
      const windowLabel = displayText(capacity.window, "Quota window", secrets);
      const meter = displayText(capacity.meter, "", secrets);
      current.capacity.push({
        id: hash([provider, capacity.window, capacity.durationMs, capacity.meter, index]),
        label: meter ? `${windowLabel} · ${meter}`.slice(0, 512) : windowLabel,
        windowLabel, ...(capacity.durationMs === undefined ? {} : { durationMs: capacity.durationMs }),
        accountCount: capacity.accounts, usedAccountEquivalents: capacity.usedAccounts, remainingAccountEquivalents: capacity.remainingAccounts,
      });
    });
  }
  for (const current of accounts.values()) current.notices = [...new Set(current.notices)].slice(0, 64);
  const projected = UsageResponse.safeParse({ generatedAt: iso(snapshot.generatedAt), cachedAt: iso(cachedAt), cacheExpiresAt: iso(cachedAt + USAGE_CACHE_TTL_MS), sources: [...sources.values()] });
  if (!projected.success) throw new UsageError("internal", "invalid-output");
  return projected.data;
}

export interface UsageAdapterOptions {
  config(): CompanionConfig;
  runner?: UsageCommandRunner;
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  now?: () => number;
  /** Test-only shorter deadline; the server always uses the 30-second production default. */
  timeoutMs?: number;
}

/** One instance per companion, independent of host/session/tmux lifecycles. */
export class UsageAdapter {
  private cache: { key: string; expiresAt: number; value: UsageResponse } | null = null;
  private inFlight: { key: string; promise: Promise<UsageResponse> } | null = null;
  private cancelActive: (() => void) | null = null;
  private disposed = false;
  constructor(private readonly options: UsageAdapterOptions) {}

  async read(): Promise<UsageResponse> {
    if (this.disposed) throw new UsageError("usage-unavailable", "disposed");
    let launch: CompanionConfig["launch"];
    try { launch = this.options.config().launch; } catch { throw new UsageError("usage-unavailable", "configuration-unavailable"); }
    const inherited = this.options.env ?? process.env;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...inherited, ...launch.env })) if (value !== undefined) env[key] = value;
    const profile = resolveOmpProfile(env, launch.extraArgs);
    if (profile !== undefined) env.OMP_PROFILE = profile;
    const cwd = this.options.cwd ?? homedir();
    // Explicit development-only QA input; never enabled by default or accepted from a phone request.
    const fixture = inherited.NODE_ENV !== "production" ? inherited.OMP_MOBILE_USAGE_FIXTURE : undefined;
    const key = hash([launch.ompPath, cwd, Object.entries(env).sort(([a], [b]) => a.localeCompare(b)), fixture]);
    if (this.inFlight) {
      if (this.inFlight.key === key) return this.inFlight.promise;
      this.cancelActive?.();
      await this.inFlight.promise.catch(() => undefined);
      return this.read();
    }
    const now = this.options.now ?? Date.now;
    if (this.cache?.key === key && now() < this.cache.expiresAt) return this.cache.value;
    this.cache = null;
    const promise = this.acquire([launch.ompPath, "usage", "--json"], { cwd, env }, fixture).then((stdout) => {
      let raw: unknown;
      try { raw = JSON.parse(stdout); } catch { throw new UsageError("internal", "invalid-output"); }
      if (this.disposed) throw new UsageError("usage-unavailable", "disposed");
      const value = projectUsageSnapshot(raw, now());
      this.cache = { key, expiresAt: Date.parse(value.cacheExpiresAt), value };
      return value;
    }).catch((error: unknown) => {
      throw error instanceof UsageError ? error : new UsageError("internal", "invalid-output");
    }).finally(() => { if (this.inFlight?.promise === promise) this.inFlight = null; });
    this.inFlight = { key, promise };
    return promise;
  }

  private async acquire(argv: readonly string[], options: UsageCommandOptions, fixture?: string): Promise<string> {
    let child: UsageProcess;
    try {
      child = fixture ? {
        stdout: Bun.file(fixture).stream(), stderr: new ReadableStream({ start(controller) { controller.close(); } }),
        exited: Promise.resolve(0), kill() {},
      } : (this.options.runner ?? spawnUsageCommand)(argv, options);
    } catch { throw new UsageError("usage-unavailable", "executable-unavailable"); }
    const stdout = child.stdout.getReader();
    const stderr = child.stderr.getReader();
    const stopped = Promise.withResolvers<never>();
    let failure: UsageError | null = null;
    const stop = (error: UsageError) => {
      if (failure) return;
      failure = error;
      try { child.kill(); } catch { /* Already exited. */ }
      void stdout.cancel().catch(() => undefined);
      void stderr.cancel().catch(() => undefined);
      stopped.reject(error);
    };
    this.cancelActive = () => stop(new UsageError("usage-unavailable", this.disposed ? "disposed" : "configuration-changed"));
    const timer = setTimeout(() => stop(new UsageError("usage-timeout", "timeout")), this.options.timeoutMs ?? USAGE_TIMEOUT_MS);
    const drain = async (reader: typeof stdout, limit: number, keep: boolean): Promise<Uint8Array[]> => {
      let count = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) return chunks;
        count += value.byteLength;
        if (count > limit) {
          const error = new UsageError("internal", "output-limit");
          stop(error);
          throw error;
        }
        if (keep) chunks.push(value);
      }
    };
    try {
      const [chunks, , code] = await Promise.race([
        Promise.all([drain(stdout, USAGE_STDOUT_LIMIT, true), drain(stderr, USAGE_STDERR_LIMIT, false), child.exited]),
        stopped.promise,
      ]);
      if (failure) throw failure;
      if (code !== 0) throw new UsageError("usage-unavailable", "command-failed");
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        throw new UsageError("internal", "invalid-output");
      }
    } catch (error) {
      const safe = error instanceof UsageError ? error : new UsageError(fixture ? "internal" : "usage-unavailable", fixture ? "invalid-output" : "command-failed");
      stop(safe);
      throw safe;
    } finally {
      clearTimeout(timer);
      this.cancelActive = null;
      // SIGKILL plus exited reaps only this read subprocess; never a live OMP host.
      await child.exited.catch(() => undefined);
      stdout.releaseLock();
      stderr.releaseLock();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cache = null;
    this.cancelActive?.();
    await this.inFlight?.promise.catch(() => undefined);
  }
}
