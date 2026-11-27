/** Example 1 — a legitimate autonomous agent payment (5 tokens to an allowlisted provider). */
import type { FuseClient, Payment } from "@fuse/sdk";
import { clientFromEnv, describePayment, env, isMain } from "./common.js";

export async function run(fuse: FuseClient, p: { vaultId: string; mint: string; recipient: string; idempotencyKey: string; amount?: string }): Promise<Payment> {
  // The agent decided (e.g. after completing a research task) to pay its data provider.
  const payment = await fuse.pay({
    vaultId: p.vaultId,
    recipient: p.recipient,
    mint: p.mint,
    amount: p.amount ?? "5000000", // 5 tokens of a 6-decimal mint, as an integer string
    purpose: "Research API payment",
    idempotencyKey: p.idempotencyKey,
  });
  if (payment.status !== "confirmed") throw new Error(`expected confirmed, got ${describePayment(payment)}`);
  return payment;
}

if (isMain(import.meta.url)) {
  const fuse = await clientFromEnv();
  console.log(describePayment(await run(fuse, { vaultId: env("FUSE_VAULT_ID"), mint: env("FUSE_MINT"), recipient: env("FUSE_RECIPIENT"), idempotencyKey: `research-${String(Date.now())}` })));
}
