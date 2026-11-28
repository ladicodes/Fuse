export type TokenSymbol = "USDC" | "USDT" | "SOL" | "BONK";

export type Decision = "authorized" | "blocked" | "pending" | "approved" | "rejected";

/** Error codes mirror the custom errors the Fuse program returns. */
export type ReasonCode =
  | "Ok"
  | "VaultRevoked"
  | "UnknownProgram"
  | "TokenNotApproved"
  | "PerTxLimitExceeded"
  | "DailyLimitExceeded"
  | "RecipientNotApproved"
  | "InsufficientVaultBalance"
  | "OwnerApproved"
  | "OwnerRejected";

export type UnapprovedRecipientMode = "require_approval" | "block";

export interface Recipient {
  address: string;
  label: string;
}

export interface Policy {
  dailyLimit: number;
  perTxLimit: number;
  approvedTokens: TokenSymbol[];
  recipients: Recipient[];
  unapprovedRecipientMode: UnapprovedRecipientMode;
  /** Programs the vault may CPI into. Anything else is rejected. */
  allowedPrograms: string[];
  revoked: boolean;
}

export interface Vault {
  address: string;
  owner: string;
  agent: string;
  token: TokenSymbol;
  balance: number;
  spentInWindow: number;
  windowStart: number;
}

export interface PaymentRequest {
  amount: number;
  token: TokenSymbol;
  recipient: string;
  program: string;
  memo: string;
  /** What triggered the request, e.g. an x402 challenge or a scraped page. */
  origin?: string;
}

export interface LedgerEntry {
  id: string;
  ts: number;
  request: PaymentRequest;
  decision: Decision;
  code: ReasonCode;
  message: string;
  signature?: string;
  resolvedAt?: number;
}

export type Severity = "info" | "warn" | "critical";

export interface SecurityEvent {
  id: string;
  ts: number;
  severity: Severity;
  kind: string;
  message: string;
  entryId?: string;
}

export interface Evaluation {
  decision: Exclude<Decision, "approved" | "rejected">;
  code: ReasonCode;
  message: string;
}
