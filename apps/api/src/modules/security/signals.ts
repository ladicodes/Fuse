import { HEURISTIC_SIGNALS, type HeuristicSignalCode, type IncidentType, type PolicyReasonCode, PolicyReasons, type SecuritySignal, type Severity } from "@fuse/shared";

/**
 * Hard policy violations: the SAME rules the Solana program enforces (guaranteed). The backend
 * reports them before signing as a courtesy and for incident records; the program is the
 * enforcement layer whoever submits.
 */
export const POLICY_SIGNAL_MAP: Record<PolicyReasonCode, { severity: Severity; incident: IncidentType | null }> = {
  EXCEEDS_PER_PAYMENT_LIMIT: { severity: "high", incident: "spending_limit_violation" },
  EXCEEDS_DAILY_LIMIT: { severity: "high", incident: "spending_limit_violation" },
  EXCEEDS_LIFETIME_LIMIT: { severity: "high", incident: "spending_limit_violation" },
  ARITHMETIC_OVERFLOW: { severity: "high", incident: "spending_limit_violation" },
  RECIPIENT_NOT_ALLOWED: { severity: "high", incident: "unauthorized_recipient" },
  INVALID_RECIPIENT_ACCOUNT: { severity: "high", incident: "unauthorized_recipient" },
  AGENT_REVOKED: { severity: "high", incident: "revoked_agent_attempt" },
  NOT_DELEGATED: { severity: "medium", incident: "revoked_agent_attempt" },
  AGENT_PAUSED: { severity: "medium", incident: "paused_authority_attempt" },
  VAULT_PAUSED: { severity: "medium", incident: "paused_authority_attempt" },
  AUTHORIZATION_EXPIRED: { severity: "medium", incident: "expired_authorization" },
  AUTHORIZATION_NOT_YET_VALID: { severity: "low", incident: "expired_authorization" },
  UNSUPPORTED_OPERATION: { severity: "medium", incident: "paused_authority_attempt" },
  MINT_MISMATCH: { severity: "medium", incident: "invalid_mint" },
  DUPLICATE_PAYMENT: { severity: "medium", incident: "duplicate_payment_attempt" },
  // Operational conditions — reported, not security incidents.
  ZERO_AMOUNT: { severity: "info", incident: null },
  INSUFFICIENT_VAULT_BALANCE: { severity: "info", incident: null },
  RECIPIENT_TOKEN_ACCOUNT_MISSING: { severity: "info", incident: null },
  SIMULATION_FAILED: { severity: "low", incident: "simulation_failure" },
};

export function policySignal(reason: PolicyReasonCode, evidence: Record<string, unknown> = {}): SecuritySignal {
  const known = PolicyReasons[reason];
  return {
    code: reason,
    category: "policy",
    kind: known.guaranteed ? "guaranteed" : "heuristic",
    source: "deterministic_policy",
    severity: POLICY_SIGNAL_MAP[reason].severity,
    explanation: known.message,
    evidence,
  };
}

export function heuristicSignal(code: HeuristicSignalCode, evidence: Record<string, unknown>, explanation?: string): SecuritySignal {
  const definition = HEURISTIC_SIGNALS[code];
  return {
    code,
    category: definition.category,
    kind: "heuristic",
    source: definition.category === "behavioral" ? "behavioral_heuristic" : "contextual_scanner",
    severity: definition.severity,
    explanation: explanation ?? definition.message,
    evidence,
  };
}
