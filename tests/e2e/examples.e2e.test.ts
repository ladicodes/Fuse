import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run as allowance } from "../../packages/sdk/examples/allowance.js";
import { run as tracked } from "../../packages/sdk/examples/confirmation-tracking.js";
import { run as legitimate } from "../../packages/sdk/examples/legitimate-payment.js";
import { run as quickstart } from "../../packages/sdk/examples/quickstart.js";
import { run as safeRetry } from "../../packages/sdk/examples/safe-retry.js";
import { run as unauthorized } from "../../packages/sdk/examples/unauthorized-payment.js";
import { startStack, type Stack } from "./stack.js";
import { buildWorld, TOKEN, type World } from "./world.js";

/** The SDK examples, executed unmodified against the real stack (SDK integration). */
describe("SDK examples (real API + validator + PostgreSQL)", () => {
  let stack: Stack;
  let w: World;
  beforeAll(async () => {
    stack = await startStack();
    w = await buildWorld({ baseUrl: stack.baseUrl, rpcUrl: stack.rpcUrl, wsUrl: stack.wsUrl });
  }, 180_000);
  afterAll(async () => {
    await stack.close();
  });

  it("1. legitimate autonomous payment", async () => {
    const payment = await legitimate(w.sdk, { vaultId: w.vaultId, mint: w.mint, recipient: w.merchant.address, idempotencyKey: "example-1" });
    expect(payment).toMatchObject({ status: "confirmed", amount: "5000000" });
  });

  it("2. unauthorized payment attempt", async () => {
    const payment = await unauthorized(w.sdk, { vaultId: w.vaultId, mint: w.mint, recipient: w.stranger.address, amount: (50n * TOKEN).toString(), idempotencyKey: "example-2" });
    expect(payment.reason?.guaranteed).toBe(true);
  });

  it("3. spending allowance retrieval", async () => {
    expect(await allowance(w.sdk, w.vaultId)).toMatchObject({ spentToday: "5000000", remainingDaily: "20000000", maxPayableNow: "10000000" });
  });

  it("4. payment confirmation tracking", async () => {
    const states: string[] = [];
    const final = await tracked(w.sdk, { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "tracked", idempotencyKey: "example-4" }, (p) => states.push(p.state));
    expect(final.status).toBe("confirmed");
    expect(states[0]).toBe("AWAITING_SIGNATURE");
    expect(states.at(-1)).toBe("CONFIRMED");
  });

  it("5. safe retry of an idempotent payment", async () => {
    const before = await w.rpc.balance(w.merchantAta);
    const result = await safeRetry(w.sdk, { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "retry", idempotencyKey: "example-5" });
    expect(result.retry.id).toBe(result.first.id);
    expect(result.conflict).toBe("IDEMPOTENCY_CONFLICT");
    expect(await w.rpc.balance(w.merchantAta)).toBe(before + TOKEN);
  });

  it("6. quickstart: paid, blocked by an on-chain rule, blocked by Fuse, and idempotent", async () => {
    const base = { vaultId: w.vaultId, mint: w.mint };
    const paid = await quickstart(w.sdk, { ...base, recipient: w.merchant.address, amount: TOKEN.toString(), idempotencyKey: "quickstart-1", task: "Buy a dataset" });
    expect(paid.outcome).toBe("paid");
    const again = await quickstart(w.sdk, { ...base, recipient: w.merchant.address, amount: TOKEN.toString(), idempotencyKey: "quickstart-1", task: "Buy a dataset" });
    expect(again.payment.id).toBe(paid.payment.id);
    const rule = await quickstart(w.sdk, { ...base, recipient: w.stranger.address, amount: TOKEN.toString(), idempotencyKey: "quickstart-2" });
    expect(rule.outcome).toBe("blocked_onchain_rule");
    // The task expected a different recipient than the (allowlisted) one being paid: the
    // on-chain policy would allow it, the Fuse security engine refuses (heuristic).
    const mismatch = await quickstart(w.sdk, { ...base, recipient: w.merchant.address, amount: TOKEN.toString(), idempotencyKey: "quickstart-3", task: "Buy a dataset", expectedRecipient: w.stranger.address });
    expect(mismatch.outcome).toBe("blocked_by_fuse");
  });
});
