import { describeProgramError, type FuseProgramErrorName } from "@fuse/program-client";
import type { PolicyReasonCode } from "@fuse/shared";

/** Maps Fuse program error names to the shared policy reason vocabulary. */
const PROGRAM_TO_REASON: Partial<Record<FuseProgramErrorName, PolicyReasonCode>> = {
  VaultPaused: "VAULT_PAUSED",
  AgentPaused: "AGENT_PAUSED",
  AgentRevoked: "AGENT_REVOKED",
  AuthorizationNotYetValid: "AUTHORIZATION_NOT_YET_VALID",
  AuthorizationExpired: "AUTHORIZATION_EXPIRED",
  UnsupportedOperation: "UNSUPPORTED_OPERATION",
  ZeroAmount: "ZERO_AMOUNT",
  ExceedsPerPaymentLimit: "EXCEEDS_PER_PAYMENT_LIMIT",
  ExceedsDailyLimit: "EXCEEDS_DAILY_LIMIT",
  ExceedsLifetimeLimit: "EXCEEDS_LIFETIME_LIMIT",
  RecipientNotAllowed: "RECIPIENT_NOT_ALLOWED",
  InvalidRecipientAccount: "INVALID_RECIPIENT_ACCOUNT",
  MintMismatch: "MINT_MISMATCH",
  InsufficientVaultBalance: "INSUFFICIENT_VAULT_BALANCE",
  PaymentAlreadyProcessed: "DUPLICATE_PAYMENT",
  ArithmeticOverflow: "ARITHMETIC_OVERFLOW",
};

export interface MappedProgramError {
  code: number;
  source: "fuse" | "anchor" | "unknown";
  name: string;
  reason: PolicyReasonCode | null;
}

export function mapProgramError(code: number): MappedProgramError {
  const info = describeProgramError(code);
  const reason = info.source === "fuse" ? (PROGRAM_TO_REASON[info.name as FuseProgramErrorName] ?? null) : null;
  return { ...info, reason };
}

/**
 * Extracts `{ instructionIndex, code }` from a transaction error in either JSON-RPC shape
 * (`{ InstructionError: [index, { Custom: code }] }`) — as returned by getSignatureStatuses,
 * getTransaction and simulateTransaction.
 */
export function extractCustomError(err: unknown): { instructionIndex: number; code: number } | null {
  if (typeof err !== "object" || err === null || !("InstructionError" in err)) return null;
  const value: unknown = err.InstructionError;
  if (!Array.isArray(value) || value.length !== 2) return null;
  // @solana/kit decodes JSON-RPC integers as bigint; raw JSON yields numbers. Accept both.
  const [index, detail] = value as [unknown, unknown];
  if ((typeof index !== "number" && typeof index !== "bigint") || typeof detail !== "object" || detail === null || !("Custom" in detail)) return null;
  const code: unknown = detail.Custom;
  if (typeof code !== "number" && typeof code !== "bigint") return null;
  return { instructionIndex: Number(index), code: Number(code) };
}
