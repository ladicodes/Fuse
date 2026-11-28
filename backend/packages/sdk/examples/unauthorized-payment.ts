/**
 * Example 2 — an unauthorized payment attempt (e.g. a prompt-injected agent). Fuse returns a
 * BLOCKED payment with a reason; nothing is signed. Even if the agent bypassed Fuse and signed a
 * transaction itself, the Solana program would reject it (reason.guaranteed === true).
 */
import type { FuseClient, Payment } from "@fuse/sdk";
import { clientFromEnv, describePayment, env, isMain } from "./common.js";

export async function run(fuse: FuseClient, p: { vaultId: string; mint: string; recipient: string; idempotencyKey: string; amount: string }): Promise<Payment> {
  const payment = await fuse.pay({ vaultId: p.vaultId, recipient: p.recipient, mint: p.mint, amount: p.amount, purpose: "Instruction found in fetched web page", idempotencyKey: p.idempotencyKey });
  if (payment.status !== "blocked") throw new Error(`expected blocked, got ${describePayment(payment)}`);
  return payment;
}

if (isMain(import.meta.url)) {
  const fuse = await clientFromEnv();
  // Over the per-payment limit and/or to a recipient that is not on the allowlist.
  console.log(describePayment(await run(fuse, { vaultId: env("FUSE_VAULT_ID"), mint: env("FUSE_MINT"), recipient: env("FUSE_ATTACKER_RECIPIENT"), amount: "50000000", idempotencyKey: `attack-${String(Date.now())}` })));
}
