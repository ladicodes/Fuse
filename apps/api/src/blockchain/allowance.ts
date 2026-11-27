import { type PolicyReasonCode, U64_MAX } from "@fuse/shared";

/**
 * Off-chain mirror of the program's spend rules (programs/fuse/src/policy.rs). Used for
 * read-only allowance display and courtesy prechecks; the program remains authoritative and
 * re-evaluates everything at execution time. Parity is tested against the real program.
 */
export const SECONDS_PER_DAY = 86_400n;

export interface PolicyCounters {
  status: "active" | "paused" | "revoked";
  operations: number;
  maxPerPayment: bigint;
  dailyLimit: bigint;
  lifetimeLimit: bigint;
  validFrom: bigint;
  validUntil: bigint;
  recipientMode: "allowlist" | "unrestricted";
  allowlist: string[];
  dayIndex: bigint;
  spentInDay: bigint;
  lifetimeSpent: bigint;
}

/** Fixed UTC day index (floor division, also correct for negative timestamps). */
export function utcDayIndex(unixTimestamp: bigint): bigint {
  const q = unixTimestamp / SECONDS_PER_DAY;
  return unixTimestamp < 0n && unixTimestamp % SECONDS_PER_DAY !== 0n ? q - 1n : q;
}

const saturatingSub = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);
const min = (...values: bigint[]): bigint => values.reduce((m, v) => (v < m ? v : m));

export interface Allowance {
  /** Cluster time used for the computation (Clock sysvar), never the server clock. */
  asOfUnixTimestamp: bigint;
  dayIndex: bigint;
  spentToday: bigint;
  remainingDaily: bigint;
  remainingLifetime: bigint;
  /** Largest single amount payable right now if a recipient is allowed (0 when blocked). */
  maxPayableNow: bigint;
  /** Start of the next fixed UTC window (unix seconds). */
  dailyWindowResetsAt: bigint;
  /** Why no payment is currently possible, if any. */
  blockedReason: PolicyReasonCode | null;
}

export function computeAllowance(policy: PolicyCounters, vaultStatus: "active" | "paused", now: bigint): Allowance {
  const today = utcDayIndex(now);
  // Same rule as on-chain: only a LATER day resets the window; an earlier one never reopens it.
  const spentToday = today > policy.dayIndex ? 0n : policy.spentInDay;
  const remainingDaily = saturatingSub(policy.dailyLimit, spentToday);
  const remainingLifetime = saturatingSub(policy.lifetimeLimit, policy.lifetimeSpent);
  let blockedReason: PolicyReasonCode | null = null;
  if (vaultStatus !== "active") blockedReason = "VAULT_PAUSED";
  else if (policy.status === "paused") blockedReason = "AGENT_PAUSED";
  else if (policy.status === "revoked") blockedReason = "AGENT_REVOKED";
  else if ((policy.operations & 1) === 0) blockedReason = "UNSUPPORTED_OPERATION";
  else if (now < policy.validFrom) blockedReason = "AUTHORIZATION_NOT_YET_VALID";
  else if (now >= policy.validUntil) blockedReason = "AUTHORIZATION_EXPIRED";
  else if (remainingLifetime === 0n) blockedReason = "EXCEEDS_LIFETIME_LIMIT";
  else if (remainingDaily === 0n) blockedReason = "EXCEEDS_DAILY_LIMIT";
  const maxPayableNow = blockedReason === null ? min(policy.maxPerPayment, remainingDaily, remainingLifetime) : 0n;
  return {
    asOfUnixTimestamp: now,
    dayIndex: today > policy.dayIndex ? today : policy.dayIndex,
    spentToday,
    remainingDaily,
    remainingLifetime,
    maxPayableNow,
    dailyWindowResetsAt: (today + 1n) * SECONDS_PER_DAY,
    blockedReason,
  };
}

/**
 * Deterministic precheck of a specific payment, in the program's evaluation order. Returns the
 * first violated rule, or null. Balance is checked separately against the live token account.
 */
export function precheckPayment(
  policy: PolicyCounters,
  vaultStatus: "active" | "paused",
  now: bigint,
  amount: bigint,
  recipientAuthority: string,
): PolicyReasonCode | null {
  if (vaultStatus !== "active") return "VAULT_PAUSED";
  if (policy.status === "paused") return "AGENT_PAUSED";
  if (policy.status === "revoked") return "AGENT_REVOKED";
  if ((policy.operations & 1) === 0) return "UNSUPPORTED_OPERATION";
  if (now < policy.validFrom) return "AUTHORIZATION_NOT_YET_VALID";
  if (now >= policy.validUntil) return "AUTHORIZATION_EXPIRED";
  if (policy.recipientMode === "allowlist" && !policy.allowlist.includes(recipientAuthority)) return "RECIPIENT_NOT_ALLOWED";
  if (amount <= 0n) return "ZERO_AMOUNT";
  if (amount > policy.maxPerPayment) return "EXCEEDS_PER_PAYMENT_LIMIT";
  const spentToday = utcDayIndex(now) > policy.dayIndex ? 0n : policy.spentInDay;
  // u64 checked_add semantics: overflow is reported before the limit comparison, as on-chain.
  if (spentToday + amount > U64_MAX) return "ARITHMETIC_OVERFLOW";
  if (spentToday + amount > policy.dailyLimit) return "EXCEEDS_DAILY_LIMIT";
  if (policy.lifetimeSpent + amount > U64_MAX) return "ARITHMETIC_OVERFLOW";
  if (policy.lifetimeSpent + amount > policy.lifetimeLimit) return "EXCEEDS_LIFETIME_LIMIT";
  return null;
}
