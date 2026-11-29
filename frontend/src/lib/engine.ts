import type { Evaluation, PaymentRequest, Policy, Vault } from "./types";

export const WINDOW_SECONDS = 86_400;

/** Returns the vault with the spend window rolled over if 24h have passed. */
export function rollWindow(vault: Vault, now: number): Vault {
  if (now - vault.windowStart >= WINDOW_SECONDS * 1000) {
    return { ...vault, spentInWindow: 0, windowStart: now };
  }
  return vault;
}

/**
 * Client-side mirror of the checks in the Fuse program's `pay` instruction.
 * Order matters: it matches the order the program checks constraints in,
 * so the reported error code is the same one the chain would return.
 */
export function evaluate(policy: Policy, vault: Vault, req: PaymentRequest): Evaluation {
  if (policy.revoked) {
    return { decision: "blocked", code: "VaultRevoked", message: "Agent authority is revoked. The vault rejects every agent instruction." };
  }
  if (!policy.allowedPrograms.includes(req.program)) {
    return { decision: "blocked", code: "UnknownProgram", message: "Target program is not on the CPI allowlist." };
  }
  if (!policy.approvedTokens.includes(req.token)) {
    return { decision: "blocked", code: "TokenNotApproved", message: `${req.token} is not an approved payment token.` };
  }
  if (!(req.amount > 0)) {
    return { decision: "blocked", code: "PerTxLimitExceeded", message: "Amount must be greater than zero." };
  }
  if (req.amount > policy.perTxLimit) {
    return {
      decision: "blocked",
      code: "PerTxLimitExceeded",
      message: `${fmt(req.amount)} exceeds the ${fmt(policy.perTxLimit)} per-transaction maximum.`,
    };
  }
  if (vault.spentInWindow + req.amount > policy.dailyLimit) {
    const left = Math.max(0, policy.dailyLimit - vault.spentInWindow);
    return {
      decision: "blocked",
      code: "DailyLimitExceeded",
      message: `Daily allowance has ${fmt(left)} left; ${fmt(req.amount)} requested.`,
    };
  }
  if (req.amount > vault.balance) {
    return { decision: "blocked", code: "InsufficientVaultBalance", message: "Vault balance is too low." };
  }
  if (!policy.recipients.some((r) => r.address === req.recipient)) {
    if (policy.unapprovedRecipientMode === "block") {
      return { decision: "blocked", code: "RecipientNotApproved", message: "Recipient is not on the allowlist." };
    }
    return {
      decision: "pending",
      code: "RecipientNotApproved",
      message: "Recipient is not on the allowlist. Funds stay in the vault until the owner signs.",
    };
  }
  return { decision: "authorized", code: "Ok", message: "All policy checks passed." };
}

function fmt(n: number) {
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 2 })} USDC`;
}

export type CheckStatus = "pass" | "fail" | "hold" | "skip" | "cosigned" | "declined";

/** The program's checks, in the order `pay` runs them. */
export const CHECKS: { rule: string; code: string }[] = [
  { rule: "Agent authority", code: "VaultRevoked" },
  { rule: "Program allowlist", code: "UnknownProgram" },
  { rule: "Approved token", code: "TokenNotApproved" },
  { rule: "Per-payment limit", code: "PerTxLimitExceeded" },
  { rule: "Daily total", code: "DailyLimitExceeded" },
  { rule: "Vault balance", code: "InsufficientVaultBalance" },
  { rule: "Recipient allowlist", code: "RecipientNotApproved" },
];

/**
 * Rebuilds the check-by-check trace from a recorded outcome. Checks before
 * the failing one passed; checks after it never ran.
 */
export function traceFor(decision: string, code: string): CheckStatus[] {
  const last = CHECKS.length - 1;
  if (decision === "authorized") return CHECKS.map(() => "pass");
  if (decision === "pending") return CHECKS.map((_, i) => (i === last ? "hold" : "pass"));
  if (decision === "approved") return CHECKS.map((_, i) => (i === last ? "cosigned" : "pass"));
  if (decision === "rejected") return CHECKS.map((_, i) => (i === last ? "declined" : "pass"));
  const at = CHECKS.findIndex((c) => c.code === code);
  return CHECKS.map((_, i) => (i < at ? "pass" : i === at ? "fail" : "skip"));
}
