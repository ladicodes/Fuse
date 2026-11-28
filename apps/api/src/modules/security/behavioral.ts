import type { SecuritySignal } from "@fuse/shared";
import { heuristicSignal } from "./signals.js";
import type { Thresholds } from "./settings.js";

/** A prior request of the same agent (bounded window, newest first). */
export interface HistoryEntry {
  id: string;
  vaultId: string;
  state: string;
  reasonCode: string | null;
  recipient: string;
  amount: bigint;
  purpose: string;
  idempotencyKey: string;
  createdAt: Date;
}

export interface BehavioralInput {
  vaultId: string;
  recipient: string;
  amount: bigint;
  purpose: string;
  idempotencyKey: string;
  maxPerPayment: bigint | null;
  now: Date;
}

const median = (values: bigint[]): bigint => {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0n;
  return ((sorted[mid - 1] ?? 0n) + (sorted[mid] ?? 0n)) / 2n;
};

/**
 * Behavioral heuristics over the agent's own recent history. Every signal is an INDICATOR of
 * possible compromise or malfunction — never proof, never cryptographically enforced, and not
 * statistically validated (thresholds are configurable engineering defaults).
 */
export function behavioralSignals(history: HistoryEntry[], input: BehavioralInput, t: Thresholds): SecuritySignal[] {
  const signals: SecuritySignal[] = [];
  const now = input.now.getTime();
  const within = (entry: HistoryEntry, seconds: number) => now - entry.createdAt.getTime() <= seconds * 1000;

  const blocked = history.filter((entry) => entry.state === "BLOCKED" && within(entry, t.repeatedBlockWindowSeconds));
  if (blocked.length >= t.repeatedBlockCount) {
    const reasons = [...new Set(blocked.map((entry) => entry.reasonCode ?? "UNKNOWN"))].slice(0, 8);
    signals.push(
      heuristicSignal("REPEATED_BLOCKED_ATTEMPTS", { blockedCount: blocked.length, windowSeconds: t.repeatedBlockWindowSeconds, reasons }, `${String(blocked.length)} of this agent's requests were blocked in the last ${String(t.repeatedBlockWindowSeconds)}s (threshold ${String(t.repeatedBlockCount)})`),
    );
  }

  const recent = history.filter((entry) => within(entry, t.rapidWindowSeconds));
  // +1 counts the request being evaluated.
  if (recent.length + 1 >= t.rapidMaxRequests) {
    signals.push(
      heuristicSignal("RAPID_PAYMENT_ATTEMPTS", { requestsInWindow: recent.length + 1, windowSeconds: t.rapidWindowSeconds }, `${String(recent.length + 1)} payment requests within ${String(t.rapidWindowSeconds)}s (threshold ${String(t.rapidMaxRequests)})`),
    );
  }

  if (input.maxPerPayment !== null && input.maxPerPayment > 0n && input.amount <= input.maxPerPayment && input.amount * 10_000n >= input.maxPerPayment * BigInt(t.largePaymentBps)) {
    signals.push(
      heuristicSignal("LARGE_PAYMENT_RELATIVE_TO_LIMIT", { amount: input.amount.toString(), maxPerPayment: input.maxPerPayment.toString(), thresholdBps: t.largePaymentBps }),
    );
  }

  const confirmed = history.filter((entry) => entry.state === "CONFIRMED" && entry.vaultId === input.vaultId);
  if (confirmed.length > 0 && !confirmed.some((entry) => entry.recipient === input.recipient)) {
    signals.push(heuristicSignal("NEW_RECIPIENT", { recipient: input.recipient, priorConfirmedPayments: confirmed.length }));
  }

  if (confirmed.length >= t.deviationMinHistory) {
    const typical = median(confirmed.map((entry) => entry.amount));
    if (typical > 0n && input.amount > typical * BigInt(t.deviationMultiplier)) {
      signals.push(
        heuristicSignal("AMOUNT_DEVIATION_FROM_HISTORY", { amount: input.amount.toString(), medianConfirmedAmount: typical.toString(), multiplier: t.deviationMultiplier, sample: confirmed.length }),
      );
    }
  }

  const duplicate = history.find(
    (entry) =>
      entry.idempotencyKey !== input.idempotencyKey &&
      entry.vaultId === input.vaultId &&
      entry.recipient === input.recipient &&
      entry.amount === input.amount &&
      entry.purpose === input.purpose &&
      entry.state !== "EXPIRED" &&
      within(entry, t.duplicateWindowSeconds),
  );
  if (duplicate !== undefined) {
    signals.push(heuristicSignal("DUPLICATE_LOGICAL_REQUEST", { previousRequestId: duplicate.id, previousState: duplicate.state, windowSeconds: t.duplicateWindowSeconds }));
  }
  return signals;
}
