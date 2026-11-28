/**
 * QUICKSTART — the complete agent integration in one file.
 *
 *   FUSE_API_URL=http://127.0.0.1:3000 FUSE_API_KEY=fuse_ak_… FUSE_AGENT_KEYPAIR_FILE=./agent.json \
 *   FUSE_VAULT_ID=… FUSE_MINT=… FUSE_RECIPIENT=… npx tsx --conditions=source packages/sdk/examples/quickstart.ts
 *
 * 1. Authentication: the agent's API key (Bearer) identifies the agent to Fuse. It grants NO
 *    on-chain authority by itself.
 * 2. External signer: Fuse never holds the agent's private key. A FuseSigner signs the exact
 *    prepared message; the SDK verifies the message matches the request BEFORE signing.
 * 3. Purpose, vault, recipient, amount (integer base units as a string) and an idempotency key
 *    (re-using it never pays twice).
 * 4. Confirmation handling: `confirmed` only after on-chain confirmation with a matching receipt;
 *    `pending`/`unknown` are NOT final — keep polling, never pay again with a new key.
 * 5. Security handling: `blocked` with `reason.guaranteed === true` is an on-chain rule (cannot be
 *    bypassed); `false` is a Fuse backend decision (heuristic/AI). Errors are FuseApiError.
 */
import { FuseApiError, type FuseClient, FuseIntentMismatchError, type FuseSigner, type Payment } from "@fuse/sdk";
import { clientFromEnv, env, isMain } from "./common.js";

export interface QuickstartResult {
  outcome: "paid" | "blocked_onchain_rule" | "blocked_by_fuse" | "still_pending" | "failed";
  payment: Payment;
  message: string;
}

export async function run(
  fuse: FuseClient,
  p: {
    vaultId: string;
    mint: string;
    recipient: string;
    amount: string;
    idempotencyKey: string;
    /** The agent's task, and the recipient THE TASK specified (not whatever the agent ended up paying). */
    task?: string;
    expectedRecipient?: string;
  },
): Promise<QuickstartResult> {
  // Optional: check the live allowance first (read from the chain by Fuse).
  const allowance = await fuse.getAllowance(p.vaultId);
  if (allowance === null) throw new Error("this agent has no delegation on the vault");

  let payment: Payment;
  try {
    payment = await fuse.pay(
      {
        vaultId: p.vaultId,
        recipient: p.recipient,
        mint: p.mint,
        amount: p.amount,
        purpose: "Quickstart: dataset purchase",
        idempotencyKey: p.idempotencyKey, // derive it from YOUR task id, e.g. `task-${taskId}`
        // Optional security context: what the agent was doing (analysed, never executed).
        context: {
          ...(p.task === undefined ? {} : { task: p.task }),
          ...(p.expectedRecipient === undefined ? {} : { expectedRecipient: p.expectedRecipient }),
        },
      },
      { timeoutMs: 60_000 },
    );
  } catch (error) {
    if (error instanceof FuseIntentMismatchError) {
      // The prepared transaction did not match the request: nothing was signed. Treat the
      // backend as untrusted and alert a human.
      throw error;
    }
    if (error instanceof FuseApiError) {
      // Structured API error, e.g. 401 INVALID_CREDENTIALS, 403 AGENT_DISABLED (API access
      // suspended by an operator), 409 IDEMPOTENCY_CONFLICT, 503 CHAIN_UNAVAILABLE (safe to retry
      // with the SAME idempotency key).
      throw new Error(`Fuse refused the request: ${String(error.status)} ${error.code}`, { cause: error });
    }
    throw error;
  }

  switch (payment.status) {
    case "confirmed":
      return { outcome: "paid", payment, message: `paid; signature ${payment.confirmedSignature ?? "?"}` };
    case "blocked":
      return payment.reason?.guaranteed === true
        ? { outcome: "blocked_onchain_rule", payment, message: `on-chain policy forbids it: ${payment.reason.code}` }
        : { outcome: "blocked_by_fuse", payment, message: `Fuse security engine refused it: ${payment.reason?.code ?? "?"} (blocked by ${payment.security?.blockedBy ?? "?"})` };
    case "failed":
    case "expired":
      return { outcome: "failed", payment, message: `not settled (${payment.status}); retry with the same idempotency key` };
    default:
      // pending / unknown: the outcome is not yet observed. Poll again later — never re-pay.
      return { outcome: "still_pending", payment, message: "outcome not yet observed; call waitForConfirmation again later" };
  }
}

/** Example external signer shape (e.g. a KMS/HSM). The SDK only ever asks it to sign bytes. */
export function exampleKmsSigner(publicKey: string, sign: (bytes: Uint8Array) => Promise<Uint8Array>): FuseSigner {
  return { publicKey, signMessage: sign };
}

if (isMain(import.meta.url)) {
  const fuse = await clientFromEnv();
  const result = await run(fuse, { vaultId: env("FUSE_VAULT_ID"), mint: env("FUSE_MINT"), recipient: env("FUSE_RECIPIENT"), amount: process.env["FUSE_AMOUNT"] ?? "1000000", idempotencyKey: `quickstart-${String(Date.now())}` });
  console.log(`${result.outcome}: ${result.message}`);
}
