/**
 * Example 5 — safe retry. Network errors, timeouts or crashes in the agent are handled by calling
 * `pay` again with the SAME idempotency key: Fuse returns the same logical payment and the Solana
 * program's receipt makes a second settlement impossible. Different parameters with the same key
 * are rejected with IDEMPOTENCY_CONFLICT.
 */
import { FuseApiError, type FuseClient, type Payment, type PaymentRequest } from "@fuse/sdk";
import { clientFromEnv, describePayment, env, isMain } from "./common.js";

export async function run(fuse: FuseClient, request: PaymentRequest): Promise<{ first: Payment; retry: Payment; conflict: string | null }> {
  const first = await fuse.pay(request);
  const retry = await fuse.pay(request); // e.g. after the agent restarted not knowing the outcome
  if (retry.id !== first.id) throw new Error("idempotency violated");
  let conflict: string | null = null;
  try {
    await fuse.pay({ ...request, amount: (BigInt(request.amount) + 1n).toString() });
  } catch (error) {
    if (error instanceof FuseApiError) conflict = error.code;
    else throw error;
  }
  return { first, retry, conflict };
}

if (isMain(import.meta.url)) {
  const result = await run(await clientFromEnv(), { vaultId: env("FUSE_VAULT_ID"), recipient: env("FUSE_RECIPIENT"), mint: env("FUSE_MINT"), amount: "1000000", purpose: "Retried payment", idempotencyKey: `retry-${String(Date.now())}` });
  console.log(describePayment(result.first));
  console.log(`retry returned the same payment: ${String(result.retry.id === result.first.id)}; conflicting reuse -> ${String(result.conflict)}`);
}
