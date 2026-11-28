import type { PaymentState } from "../../db/schema.js";
import { AppError } from "../../shared/errors.js";

/**
 * Payment request state machine (docs/TRANSACTIONS.md §2).
 *
 *   REQUESTED ─► VALIDATING ─► BLOCKED                       (terminal, nothing signed)
 *                          └─► AWAITING_SIGNATURE ─► SUBMITTED ─► CONFIRMED  (terminal, observed)
 *                                     │      ▲           │  ├─► FAILED       (terminal, observed)
 *                                     │      │           │  ├─► EXPIRED ─► AWAITING_SIGNATURE (re-prepare)
 *                                     │      │           │  └─► UNKNOWN ─► CONFIRMED | FAILED | EXPIRED
 *                                     └─► EXPIRED ───────┘      (only reconciliation leaves UNKNOWN)
 *
 * CONFIRMED is only ever written from an observed signature status at the configured commitment
 * AND a receipt that matches the intent. UNKNOWN is never retried blindly: re-broadcasting the
 * SAME signed bytes is the only automatic action, and a new attempt is created only after the
 * previous one is proven expired (finalized block height beyond its last valid height).
 */
export const PAYMENT_TRANSITIONS: Record<PaymentState, readonly PaymentState[]> = {
  REQUESTED: ["VALIDATING"],
  VALIDATING: ["BLOCKED", "AWAITING_SIGNATURE", "CONFIRMED"],
  BLOCKED: [],
  AWAITING_SIGNATURE: ["SUBMITTED", "EXPIRED", "CONFIRMED", "UNKNOWN"],
  SUBMITTED: ["CONFIRMED", "FAILED", "EXPIRED", "UNKNOWN"],
  UNKNOWN: ["CONFIRMED", "FAILED", "EXPIRED", "SUBMITTED"],
  EXPIRED: ["AWAITING_SIGNATURE", "CONFIRMED", "BLOCKED"],
  CONFIRMED: [],
  FAILED: [],
};

export const TERMINAL_STATES: readonly PaymentState[] = ["BLOCKED", "CONFIRMED", "FAILED"];

export function canTransition(from: PaymentState, to: PaymentState): boolean {
  return PAYMENT_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: PaymentState, to: PaymentState): void {
  if (!canTransition(from, to)) {
    throw new AppError("INVALID_STATE", `Payment cannot move from ${from} to ${to}`);
  }
}

/** Client-facing coarse status used by the SDK and frontend. */
export type PaymentStatus = "blocked" | "pending" | "confirmed" | "failed" | "expired" | "unknown";

export function toPaymentStatus(state: PaymentState): PaymentStatus {
  switch (state) {
    case "BLOCKED":
      return "blocked";
    case "CONFIRMED":
      return "confirmed";
    case "FAILED":
      return "failed";
    case "EXPIRED":
      return "expired";
    case "UNKNOWN":
      return "unknown";
    case "REQUESTED":
    case "VALIDATING":
    case "AWAITING_SIGNATURE":
    case "SUBMITTED":
      return "pending";
  }
}
