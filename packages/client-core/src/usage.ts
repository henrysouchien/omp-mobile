import type { UsageCapacity, UsageMeter } from "@omp-mobile/contracts";

/** Structural match for native-ui's display-only meter tone; no UI dependency. */
export type UsageMeterTone = "neutral" | "ok" | "warning" | "exhausted";

export interface UsageMeterPresentation {
  readonly label: string;
  readonly valueText: string;
  readonly detailText?: string;
  readonly resetText?: string;
  /** Remaining capacity, clamped only for drawing. Text retains overage. */
  readonly fillFraction?: number;
  readonly tone: UsageMeterTone;
  readonly accessibilityLabel: string;
}

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const fractionFormat = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const dollarFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function finite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

function formatAmount(value: number, unit: UsageMeter["amount"]["unit"]): string {
  if (unit === "usd") return dollarFormat.format(value);
  if (unit === "percent") return `${percentFormat.format(value)}%`;
  const suffix = unit === "unknown" ? "units (unit not reported)" : unit;
  return `${numberFormat.format(value)} ${suffix}`;
}

/** OMP's used-fraction precedence, followed by remaining-only reported amounts. */
function remainingFraction(amount: UsageMeter["amount"]): number | undefined {
  const usedFraction = finite(amount.usedFraction);
  if (usedFraction !== undefined) return finite(1 - usedFraction);
  const used = finite(amount.used);
  const limit = finite(amount.limit);
  if (used !== undefined && limit !== undefined && limit > 0) return finite(1 - used / limit);
  if (amount.unit === "percent" && used !== undefined) return finite(1 - used / 100);
  const remaining = finite(amount.remainingFraction);
  if (remaining !== undefined) return remaining;
  const left = finite(amount.remaining);
  if (left !== undefined && limit !== undefined && limit > 0) return finite(left / limit);
  if (amount.unit === "percent" && left !== undefined) return finite(left / 100);
  return undefined;
}

function compactDuration(milliseconds: number): string {
  const minutes = Math.max(1, Math.ceil(milliseconds / 60_000));
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  if (days > 0) return `${days}d${hours > 0 ? ` ${hours}h` : ""}`;
  const rest = minutes % 60;
  if (hours > 0) return `${hours}h${rest > 0 ? ` ${rest}m` : ""}`;
  return `${minutes}m`;
}

function absoluteTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** Pure native-ready row. Does not locally reset provider values when a reset time passes. */
export function presentUsageMeter(meter: UsageMeter, now: number): UsageMeterPresentation {
  const amount = meter.amount;
  const fraction = remainingFraction(amount);
  const used = finite(amount.used);
  const limit = finite(amount.limit);
  const remaining = finite(amount.remaining);
  const valueText = fraction !== undefined
    ? `${fractionFormat.format(fraction)} left`
    : remaining !== undefined
      ? `${formatAmount(remaining, amount.unit)} left`
      : "Remaining not reported";
  const details: string[] = [];
  if (used !== undefined && limit !== undefined) {
    details.push(`${formatAmount(used, amount.unit)} of ${formatAmount(limit, amount.unit)} used`);
  } else if (used !== undefined) {
    details.push(`${formatAmount(used, amount.unit)} used`);
  } else if (limit !== undefined) {
    details.push(`${formatAmount(limit, amount.unit)} limit`);
  }
  if (remaining !== undefined && fraction !== undefined) {
    details.push(`${formatAmount(remaining, amount.unit)} left`);
  }
  if (meter.window?.label && meter.window.label !== meter.label) details.push(meter.window.label);
  const exhausted = meter.status === "exhausted" || (fraction !== undefined && fraction <= 0)
    || (remaining !== undefined && remaining <= 0);
  const tone: UsageMeterTone = exhausted ? "exhausted" : meter.status === "unknown" ? "neutral" : meter.status;
  const statusText = tone === "exhausted" ? "Exhausted"
    : tone === "warning" ? "Low capacity"
      : tone === "ok" ? "Available" : "Status not reported";
  // Status is visible as well as spoken; color is only supplementary.
  details.push(statusText);
  details.push(...meter.notices);
  const detailText = details.join(" · ");
  const resetAt = meter.window?.resetsAt ? Date.parse(meter.window.resetsAt) : NaN;
  const verb = meter.window?.resetLabel?.trim() || "Resets";
  let resetText: string | undefined;
  let resetAbsolute: string | undefined;
  if (Number.isFinite(resetAt)) {
    resetAbsolute = `${verb}: ${absoluteTime(resetAt)}`;
    if (!Number.isFinite(now)) resetText = resetAbsolute;
    else if (resetAt <= now) {
      resetText = `${meter.window?.resetLabel?.trim() || "Reset"} time reached · refresh to check`;
    } else resetText = `${verb} in ${compactDuration(resetAt - now)}`;
  }
  return {
    label: meter.label,
    valueText,
    detailText,
    ...(resetText !== undefined ? { resetText } : {}),
    ...(fraction !== undefined ? { fillFraction: Math.max(0, Math.min(1, fraction)) } : {}),
    tone,
    accessibilityLabel: [meter.label, valueText, detailText, resetText, resetAbsolute].filter(Boolean).join(". "),
  };
}

/** Source age is distinct from the companion's cache/check timestamps. */
export function usageAgeText(timestamp: string | undefined, now: number, prefix = "Provider updated"): string {
  const at = timestamp === undefined ? NaN : Date.parse(timestamp);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return `${prefix}: time not reported`;
  if (at > now) return `${prefix}: Timestamp differs from this device`;
  const elapsed = now - at;
  if (elapsed < 60_000) return `${prefix} ${Math.floor(elapsed / 1_000)} s ago`;
  // Age rounds down so a still-current source is never described as older than it is.
  const minutes = Math.floor(elapsed / 60_000);
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor(minutes / 60);
  const age = days > 0 ? `${days}d${hours % 24 > 0 ? ` ${hours % 24}h` : ""}`
    : hours > 0 ? `${hours}h${minutes % 60 > 0 ? ` ${minutes % 60}m` : ""}` : `${minutes}m`;
  return `${prefix} ${age} ago`;
}

/** Provider-supplied aggregation: account-equivalents, never interchangeable account balances. */
export function usageCapacityText(capacity: UsageCapacity): string {
  return `${numberFormat.format(capacity.remainingAccountEquivalents)} of ${numberFormat.format(capacity.accountCount)} account-equivalents left`;
}
