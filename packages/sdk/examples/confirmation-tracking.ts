/** Example 4 — explicit lifecycle: prepare → sign → submit → track until confirmed (never assumed). */
import type { FuseClient, Payment, PaymentRequest } from "@fuse/sdk";
import { clientFromEnv, describePayment, env, isMain } from "./common.js";

export async function run(fuse: FuseClient, request: PaymentRequest, onState: (p: Payment) => void = () => undefined): Promise<Payment> {
  const prepared = await fuse.prepare(request); // AWAITING_SIGNATURE (or BLOCKED with a reason)
  onState(prepared);
  if (prepared.status === "blocked") return prepared;
  const submitted = await fuse.signAndSubmit(prepared, request); // SDK verifies the message before signing
  onState(submitted); // SUBMITTED is NOT confirmation
  const final = await fuse.waitForConfirmation(submitted.id, { timeoutMs: 60_000 });
  onState(final); // CONFIRMED only after Fuse observed it on-chain and the receipt matched
  return final;
}

if (isMain(import.meta.url)) {
  const fuse = await clientFromEnv();
  await run(fuse, { vaultId: env("FUSE_VAULT_ID"), recipient: env("FUSE_RECIPIENT"), mint: env("FUSE_MINT"), amount: "1000000", purpose: "Tracked payment", idempotencyKey: `tracked-${String(Date.now())}` }, (p) => {
    console.log(describePayment(p));
  });
}
