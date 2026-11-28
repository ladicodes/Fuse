import { createHash } from "node:crypto";

/**
 * Canonical payment intent. Its SHA-256 is stored with the request and compared on every
 * re-use of an idempotency key: any difference in vault, recipient, recipient token account,
 * mint, amount or purpose is an IDEMPOTENCY_CONFLICT. All on-chain addresses (policy PDA, payment
 * id) are derived from these fields, so the hash also pins the exact instruction Fuse will build.
 */
export interface PaymentIntent {
  programId: string;
  vault: string;
  policy: string;
  agentSigner: string;
  mint: string;
  recipient: string;
  recipientTokenAccount: string;
  amount: bigint;
  paymentId: string;
  purpose: string;
}

export function intentHash(intent: PaymentIntent): string {
  const canonical = JSON.stringify([
    "fuse:intent:v1",
    intent.programId,
    intent.vault,
    intent.policy,
    intent.agentSigner,
    intent.mint,
    intent.recipient,
    intent.recipientTokenAccount,
    intent.amount.toString(),
    intent.paymentId,
    intent.purpose,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}
