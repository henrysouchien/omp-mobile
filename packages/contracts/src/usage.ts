import { z } from "zod";
import { IsoTimestamp, rejectDuplicateKeys } from "./identity";

const UsageId = z.string().min(1).max(128);
const DisplayText = z.string().min(1).max(512);
const Notices = z.array(DisplayText).max(64);
const Finite = z.number().finite();

export const UsageAmount = z.strictObject({
  unit: z.enum(["percent", "tokens", "requests", "credits", "usd", "minutes", "bytes", "unknown"]),
  used: Finite.optional(),
  limit: Finite.optional(),
  remaining: Finite.optional(),
  usedFraction: Finite.optional(),
  remainingFraction: Finite.optional(),
});
export type UsageAmount = z.infer<typeof UsageAmount>;

export const UsageWindow = z.strictObject({
  label: DisplayText,
  durationMs: Finite.nonnegative().optional(),
  resetsAt: IsoTimestamp.optional(),
  resetLabel: DisplayText.optional(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;

export const UsageMeter = z.strictObject({
  id: UsageId,
  label: DisplayText,
  window: UsageWindow.optional(),
  amount: UsageAmount,
  status: z.enum(["ok", "warning", "exhausted", "unknown"]),
  sharedGroup: UsageId.optional(),
  notices: Notices,
});
export type UsageMeter = z.infer<typeof UsageMeter>;

export const UsageAccount = z.strictObject({
  id: UsageId,
  /** OMP's text-mode base account label; the paired owner's email/account name is intentional. */
  label: DisplayText,
  plan: DisplayText.optional(),
  fetchedAt: IsoTimestamp.optional(),
  availability: z.enum(["available", "unavailable", "disabled"]),
  notices: Notices,
  meters: z.array(UsageMeter),
}).superRefine((account, ctx) => {
  rejectDuplicateKeys(account.meters, (meter) => meter.id, ctx, ["meters"], "meter id");
});
export type UsageAccount = z.infer<typeof UsageAccount>;

export const UsageCapacity = z.strictObject({
  id: UsageId,
  label: DisplayText,
  windowLabel: DisplayText,
  durationMs: Finite.nonnegative().optional(),
  accountCount: Finite.int().nonnegative(),
  usedAccountEquivalents: Finite,
  remainingAccountEquivalents: Finite,
});
export type UsageCapacity = z.infer<typeof UsageCapacity>;

export const UsageSource = z.strictObject({
  id: UsageId,
  label: DisplayText,
  capacity: z.array(UsageCapacity),
  accounts: z.array(UsageAccount),
}).superRefine((source, ctx) => {
  rejectDuplicateKeys(source.accounts, (account) => account.id, ctx, ["accounts"], "account id");
  rejectDuplicateKeys(source.capacity, (capacity) => capacity.id, ctx, ["capacity"], "capacity id");
});
export type UsageSource = z.infer<typeof UsageSource>;

/** Screen-local current capacity; companion cache times are distinct from provider fetchedAt. */
export const UsageResponse = z.strictObject({
  generatedAt: IsoTimestamp,
  cachedAt: IsoTimestamp,
  cacheExpiresAt: IsoTimestamp,
  sources: z.array(UsageSource),
}).superRefine((response, ctx) => {
  rejectDuplicateKeys(response.sources, (source) => source.id, ctx, ["sources"], "source id");
});
export type UsageResponse = z.infer<typeof UsageResponse>;
