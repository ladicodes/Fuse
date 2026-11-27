/**
 * Stable policy reason codes, shared by backend prechecks, on-chain error mapping and the SDK.
 *
 * `guaranteed: true` means the rule is enforced by the Solana program: a transaction violating
 * it fails on-chain no matter who submits it. Backend prechecks report the same code earlier, as
 * a courtesy; they are never the enforcement layer. (Heuristic security signals are Part 4 and
 * use a separate vocabulary.)
 */
export const PolicyReasons = {
  VAULT_PAUSED: { guaranteed: true, message: "The vault is paused" },
  AGENT_PAUSED: { guaranteed: true, message: "The agent's authorization is paused" },
  AGENT_REVOKED: { guaranteed: true, message: "The agent's authorization has been revoked" },
  NOT_DELEGATED: { guaranteed: true, message: "The agent has no on-chain authorization for this vault" },
  AUTHORIZATION_NOT_YET_VALID: { guaranteed: true, message: "The authorization is not yet valid" },
  AUTHORIZATION_EXPIRED: { guaranteed: true, message: "The authorization has expired" },
  UNSUPPORTED_OPERATION: { guaranteed: true, message: "The operation is not permitted by the policy" },
  ZERO_AMOUNT: { guaranteed: true, message: "The amount must be greater than zero" },
  EXCEEDS_PER_PAYMENT_LIMIT: { guaranteed: true, message: "The amount exceeds the per-payment limit" },
  EXCEEDS_DAILY_LIMIT: { guaranteed: true, message: "The amount exceeds the remaining daily allowance" },
  EXCEEDS_LIFETIME_LIMIT: { guaranteed: true, message: "The amount exceeds the remaining lifetime allowance" },
  RECIPIENT_NOT_ALLOWED: { guaranteed: true, message: "The recipient is not on the allowlist" },
  INVALID_RECIPIENT_ACCOUNT: { guaranteed: true, message: "The recipient token account is not acceptable" },
  MINT_MISMATCH: { guaranteed: true, message: "The token mint does not match the vault" },
  INSUFFICIENT_VAULT_BALANCE: { guaranteed: true, message: "The vault balance is insufficient" },
  DUPLICATE_PAYMENT: { guaranteed: true, message: "This logical payment has already been processed" },
  ARITHMETIC_OVERFLOW: { guaranteed: true, message: "The amount would overflow a spending counter" },
  RECIPIENT_TOKEN_ACCOUNT_MISSING: {
    guaranteed: true,
    message: "The recipient has no token account for this mint",
  },
  SIMULATION_FAILED: {
    guaranteed: false,
    message: "Transaction simulation failed for a reason outside the policy (e.g. fee payer unfunded)",
  },
} as const satisfies Record<string, { guaranteed: boolean; message: string }>;

export type PolicyReasonCode = keyof typeof PolicyReasons;

export function isPolicyReasonCode(value: unknown): value is PolicyReasonCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PolicyReasons, value);
}
