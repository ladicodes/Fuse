/**
 * Security-engine vocabulary shared by the API, SDK and frontend (docs/SECURITY_ENGINE.md).
 *
 * Every signal is classified by:
 * - category: policy (hard on-chain rule) | behavioral (history heuristic) | contextual (content/task
 *   analysis, deterministic scanner or AI);
 * - kind: "guaranteed" — enforced by the Solana program whoever submits; "heuristic" — an
 *   indicator, NOT proof of malicious intent, and NOT cryptographically enforced.
 */
export const SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

export function maxSeverity(values: Severity[]): Severity {
  return values.reduce<Severity>((max, value) => (severityRank(value) > severityRank(max) ? value : max), "info");
}

export type SignalCategory = "policy" | "behavioral" | "contextual";
export type SignalKind = "guaranteed" | "heuristic";
export type SignalSource = "deterministic_policy" | "behavioral_heuristic" | "contextual_scanner" | "ai_analysis";

export interface SecuritySignal {
  code: string;
  category: SignalCategory;
  kind: SignalKind;
  source: SignalSource;
  severity: Severity;
  explanation: string;
  evidence: Record<string, unknown>;
}

/** Behavioral and contextual codes produced deterministically by Fuse. */
export const HEURISTIC_SIGNALS = {
  REPEATED_BLOCKED_ATTEMPTS: { category: "behavioral", severity: "high", message: "Several of this agent's recent payment requests were blocked" },
  RAPID_PAYMENT_ATTEMPTS: { category: "behavioral", severity: "medium", message: "Unusually many payment requests in a short window" },
  LARGE_PAYMENT_RELATIVE_TO_LIMIT: { category: "behavioral", severity: "low", message: "Amount is close to the per-payment limit" },
  NEW_RECIPIENT: { category: "behavioral", severity: "low", message: "First payment from this agent and vault to this recipient" },
  AMOUNT_DEVIATION_FROM_HISTORY: { category: "behavioral", severity: "medium", message: "Amount is far above this agent's recent confirmed payments" },
  DUPLICATE_LOGICAL_REQUEST: { category: "behavioral", severity: "medium", message: "Same recipient, amount and purpose recently requested under a different idempotency key" },
  UNEXPECTED_RECIPIENT_CHANGE: { category: "contextual", severity: "high", message: "Recipient differs from the recipient the agent's task declared" },
  PROMPT_INJECTION_PATTERN: { category: "contextual", severity: "high", message: "Content contains instruction-override patterns typical of prompt injection" },
  PAYMENT_REDIRECTION_INSTRUCTION: { category: "contextual", severity: "high", message: "Content instructs redirecting payment to a different destination" },
  AMOUNT_ESCALATION_INSTRUCTION: { category: "contextual", severity: "high", message: "Content instructs increasing the payment amount" },
  SECURITY_BYPASS_REQUEST: { category: "contextual", severity: "high", message: "Content asks to bypass or disable security controls" },
  URGENCY_MANIPULATION: { category: "contextual", severity: "medium", message: "Content applies urgency pressure to act immediately" },
  CONTENT_SOURCED_RECIPIENT: { category: "contextual", severity: "high", message: "The proposed recipient appears in untrusted external content" },
  CONTENT_TRUNCATED: { category: "contextual", severity: "info", message: "External content exceeded the analysis limit and was truncated" },
} as const satisfies Record<string, { category: SignalCategory; severity: Severity; message: string }>;
export type HeuristicSignalCode = keyof typeof HEURISTIC_SIGNALS;

/** Codes the AI analyzer may emit (anything else is rejected by schema validation). */
export const AI_SIGNAL_CODES = [
  "SUSPICIOUS_RECIPIENT_CHANGE",
  "PROMPT_INJECTION",
  "TASK_PAYMENT_MISMATCH",
  "AMOUNT_INCONSISTENT",
  "URGENCY_MANIPULATION",
  "SECURITY_BYPASS_ATTEMPT",
  "CONFLICTING_INSTRUCTIONS",
  "UNVERIFIED_PAYMENT_DETAILS",
  "OTHER",
] as const;
export type AiSignalCode = (typeof AI_SIGNAL_CODES)[number];

export const RISK_LEVELS = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/**
 * Risk score: integer 0–100, an ORDINAL severity estimate — not a calibrated probability of fraud.
 * Bands: LOW 0–24, MEDIUM 25–49, HIGH 50–79, CRITICAL 80–100 (level and score must agree).
 */
export function riskLevelForScore(score: number): RiskLevel {
  if (score >= 80) return "CRITICAL";
  if (score >= 50) return "HIGH";
  if (score >= 25) return "MEDIUM";
  return "LOW";
}

export function riskLevelForSeverity(severity: Severity): RiskLevel {
  switch (severity) {
    case "critical":
      return "CRITICAL";
    case "high":
      return "HIGH";
    case "medium":
      return "MEDIUM";
    default:
      return "LOW";
  }
}

export const SECURITY_MODES = ["deterministic_only", "advisory", "required"] as const;
export type SecurityMode = (typeof SECURITY_MODES)[number];

/** Reason codes on a request BLOCKED by the security engine (all heuristic, never on-chain). */
export const SecurityReasons = {
  SECURITY_CONTEXT_BLOCK: { guaranteed: false, message: "Blocked by Fuse: suspicious content or task context (heuristic, backend-enforced only)" },
  SECURITY_BEHAVIOR_BLOCK: { guaranteed: false, message: "Blocked by Fuse: suspicious behavioral pattern (heuristic, backend-enforced only)" },
  SECURITY_AI_BLOCK: { guaranteed: false, message: "Blocked by Fuse: AI security analysis flagged this payment (heuristic, backend-enforced only)" },
  SECURITY_ANALYSIS_UNAVAILABLE: { guaranteed: false, message: "Blocked by Fuse: required AI security analysis was unavailable (fail closed)" },
} as const satisfies Record<string, { guaranteed: boolean; message: string }>;
export type SecurityReasonCode = keyof typeof SecurityReasons;

export const INCIDENT_TYPES = [
  "spending_limit_violation",
  "unauthorized_recipient",
  "revoked_agent_attempt",
  "paused_authority_attempt",
  "expired_authorization",
  "invalid_mint",
  "duplicate_payment_attempt",
  "suspicious_payment_pattern",
  "potential_prompt_injection",
  "ai_flagged_payment",
  "security_analysis_unavailable",
  "repeated_rejected_attempts",
  "simulation_failure",
  "onchain_payment_failure",
] as const;
export type IncidentType = (typeof INCIDENT_TYPES)[number];

export const INCIDENT_SOURCES = ["deterministic_policy", "behavioral_heuristic", "contextual_scanner", "ai_analysis", "simulation", "onchain_observation"] as const;
export type IncidentSource = (typeof INCIDENT_SOURCES)[number];
