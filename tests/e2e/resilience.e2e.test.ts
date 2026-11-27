import { getBase64Encoder } from "@solana/kit";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "../../apps/api/tests/helpers/test-db.js";
import { RpcFaultProxy } from "./rpc-proxy.js";
import { startStack, type Stack } from "./stack.js";
import { buildWorld, TOKEN, type World } from "./world.js";

/**
 * RESILIENCE (actual Solana execution + real PostgreSQL). Transport faults are SIMULATED by
 * RpcFaultProxy in front of the real validator; crashes are simulated with fault hooks. Every
 * test asserts the financial invariant: a logical payment settles at most once.
 */
describe("transaction resilience", () => {
  let db: TestDatabase;
  let proxy: RpcFaultProxy;
  let stack: Stack;
  let w: World;
  const req = (key: string, amount = TOKEN) => ({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: amount.toString(), purpose: "resilience", idempotencyKey: key });
  const reconcileUntil = async (s: Stack, id: string, done: (state: string) => boolean, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    let state = "";
    while (Date.now() < deadline) {
      // Make pending rows due now and run one worker pass (the same code the background worker runs).
      await s.db.handle.sql`UPDATE transaction_attempts SET next_check_at = now() - interval '1 second' WHERE state IN ('signed','submitted','unknown')`;
      await workerTick(s);
      const [row] = await s.db.handle.sql<{ state: string }[]>`SELECT state FROM transaction_requests WHERE id = ${id}`;
      state = row?.state ?? "";
      if (done(state)) return state;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return state;
  };
  const settledAmount = async (id: string) => {
    const [row] = await db.handle.sql<{ count: number }[]>`SELECT count(*)::int AS count FROM transaction_confirmations c JOIN transaction_attempts a ON a.id = c.attempt_id WHERE a.request_id = ${id} AND c.succeeded`;
    return row?.count ?? 0;
  };

  beforeAll(async () => {
    proxy = new RpcFaultProxy(inject("solanaRpcUrl"));
    await proxy.start();
    db = await createTestDatabase();
    stack = await startStack({ rpcUrl: proxy.url, rpcTimeoutMs: 2_000, db });
    w = await buildWorld({ baseUrl: stack.baseUrl, rpcUrl: stack.rpcUrl, wsUrl: stack.wsUrl, limits: { maxPerPayment: 10n * TOKEN, dailyLimit: 100n * TOKEN, lifetimeLimit: 100n * TOKEN } });
  }, 240_000);
  afterEach(() => {
    proxy.reset();
  });
  afterAll(async () => {
    await stack.close();
    await proxy.stop();
    await db.drop();
  });

  it("RPC outage during prepare: 503 CHAIN_UNAVAILABLE, nothing persisted, safe retry after recovery", async () => {
    proxy.faults.down = true;
    const outage = await w.api.call("POST", "/api/v1/transactions/prepare", { token: w.apiKey, body: req("outage-1") });
    expect(outage.status).toBe(503);
    expect(outage.body.error.code).toBe("CHAIN_UNAVAILABLE");
    const [count] = await db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM transaction_requests WHERE idempotency_key = 'outage-1'`;
    expect(count?.n).toBe(0);
    proxy.reset();
    const payment = await w.sdk.pay(req("outage-1"));
    expect(payment.status).toBe("confirmed");
  });

  it("RPC timeout AFTER submission: UNKNOWN, never blindly retried, reconciled to CONFIRMED exactly once", async () => {
    const before = await w.rpc.balance(w.merchantAta);
    const prepared = await w.sdk.prepare(req("lost-response-1", 2n * TOKEN));
    proxy.faults.loseSendResponse = true; // the validator receives the transaction; Fuse never hears back
    const submitted = await w.sdk.signAndSubmit(prepared);
    expect(submitted).toMatchObject({ state: "UNKNOWN", status: "unknown", failureClass: "rpc_failure" });
    expect(submitted.confirmedSignature).toBeNull();
    proxy.reset();
    // Calling prepare again with the same key must NOT create a new attempt while the outcome is unknown.
    const again = await w.sdk.prepare(req("lost-response-1", 2n * TOKEN));
    expect(again).toMatchObject({ id: prepared.id, attempt: 1, signing: null });
    const state = await reconcileUntil(stack, prepared.id, (s) => s === "CONFIRMED");
    expect(state).toBe("CONFIRMED");
    expect(await w.rpc.balance(w.merchantAta)).toBe(before + 2n * TOKEN);
    expect(await settledAmount(prepared.id)).toBe(1);
  });

  it("broadcast that never reaches the cluster: EXPIRED only after the FINALIZED height passes, then a single re-prepared settlement", async () => {
    const before = await w.rpc.balance(w.merchantAta);
    const prepared = await w.sdk.prepare(req("swallowed-1", 3n * TOKEN));
    proxy.faults.swallowSend = true;
    const submitted = await w.sdk.signAndSubmit(prepared);
    expect(submitted.state).toBe("SUBMITTED"); // submission is not confirmation
    proxy.reset();
    const state = await reconcileUntil(stack, prepared.id, (s) => s === "EXPIRED", 90_000);
    expect(state).toBe("EXPIRED");
    const [attempt] = await db.handle.sql<{ state: string; last_valid_block_height: string }[]>`SELECT state, last_valid_block_height FROM transaction_attempts WHERE request_id = ${prepared.id} AND attempt_number = 1`;
    expect(attempt?.state).toBe("expired");
    expect(await w.rpc.balance(w.merchantAta)).toBe(before);
    // The swallowed signature never landed.
    const status = await w.rpc.rpc.getSignatureStatuses([submitted.signature as never], { searchTransactionHistory: true }).send();
    expect(status.value[0]).toBeNull();
    // Same idempotency key → a NEW attempt (the old one is proven dead) → exactly one settlement.
    const retried = await w.sdk.pay(req("swallowed-1", 3n * TOKEN));
    expect(retried).toMatchObject({ id: prepared.id, status: "confirmed", attempt: 2 });
    expect(await w.rpc.balance(w.merchantAta)).toBe(before + 3n * TOKEN);
  });

  it("REAL blockhash expiry before signing: submit is refused, re-prepare builds a fresh attempt", async () => {
    const prepared = await w.sdk.prepare(req("expiry-1"));
    const lastValid = BigInt(prepared.signing!.lastValidBlockHeight);
    const deadline = Date.now() + 90_000;
    while ((await w.rpc.rpc.getBlockHeight({ commitment: "confirmed" }).send()) <= lastValid && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const late = await w.api.call("POST", "/api/v1/transactions/submit", {
      token: w.apiKey,
      body: { transactionId: prepared.id, signature: "1".repeat(64) },
    });
    // An invalid signature is rejected first; a valid one is refused because the blockhash expired.
    expect(late.status).toBe(400);
    const bytes = new Uint8Array(getBase64Encoder().encode(prepared.signing!.messageBase64));
    const sig = await w.agentSigner.signMessages([{ content: bytes, signatures: {} }]);
    const { getBase58Decoder } = await import("@solana/kit");
    const signature = getBase58Decoder().decode(Object.values(sig[0]!)[0]!);
    const expired = await w.api.call("POST", "/api/v1/transactions/submit", { token: w.apiKey, body: { transactionId: prepared.id, signature } });
    expect(expired.status).toBe(409);
    expect(expired.body.error.code).toBe("PREPARED_TRANSACTION_EXPIRED");
    const retried = await w.sdk.pay(req("expiry-1"));
    expect(retried).toMatchObject({ id: prepared.id, status: "confirmed", attempt: 2 });
  });

  it("crash AFTER persisting the signature but BEFORE broadcasting: a restarted worker broadcasts the same bytes once", async () => {
    const crashing = await startStack({ rpcUrl: proxy.url, db, faults: { afterSignaturePersisted: () => Promise.reject(new Error("simulated crash")) } });
    try {
      const sdk = new (await import("@fuse/sdk")).FuseClient({ apiKey: w.apiKey, baseUrl: crashing.baseUrl, signer: await (await import("@fuse/sdk")).signerFromCryptoKeyPair(w.agentSigner.keyPair) });
      const before = await w.rpc.balance(w.merchantAta);
      const prepared = await sdk.prepare(req("crash-before-broadcast"));
      await expect(sdk.signAndSubmit(prepared)).rejects.toMatchObject({ status: 500 });
      const [attempt] = await db.handle.sql<{ state: string; signature: string }[]>`SELECT state, signature FROM transaction_attempts WHERE request_id = ${prepared.id}`;
      expect(attempt?.state).toBe("signed");
      expect((await w.rpc.rpc.getSignatureStatuses([attempt!.signature as never]).send()).value[0]).toBeNull();
      // "Restart": a different process (the main stack) picks up the persisted attempt.
      const state = await reconcileUntil(stack, prepared.id, (s) => s === "CONFIRMED");
      expect(state).toBe("CONFIRMED");
      expect(await w.rpc.balance(w.merchantAta)).toBe(before + TOKEN);
      const [after] = await db.handle.sql<{ signature: string }[]>`SELECT confirmed_signature AS signature FROM transaction_requests WHERE id = ${prepared.id}`;
      expect(after?.signature).toBe(attempt?.signature); // the SAME signed transaction settled
    } finally {
      await crashing.close();
    }
  });

  it("crash/database failure immediately AFTER broadcasting: recovery confirms without paying twice", async () => {
    const crashing = await startStack({
      rpcUrl: proxy.url,
      db,
      faults: {
        afterSignaturePersisted: async () => {
          // Broadcast the persisted bytes, then "die" before recording the submission.
          const [row] = await db.handle.sql<{ wire: string }[]>`SELECT signed_transaction_base64 AS wire FROM transaction_attempts WHERE state = 'signed' ORDER BY created_at DESC LIMIT 1`;
          await w.rpc.rpc.sendTransaction(row!.wire as never, { encoding: "base64", skipPreflight: true }).send();
          throw new Error("simulated database failure after broadcast");
        },
      },
    });
    try {
      const sdk = new (await import("@fuse/sdk")).FuseClient({ apiKey: w.apiKey, baseUrl: crashing.baseUrl, signer: await (await import("@fuse/sdk")).signerFromCryptoKeyPair(w.agentSigner.keyPair) });
      const before = await w.rpc.balance(w.merchantAta);
      const prepared = await sdk.prepare(req("crash-after-broadcast"));
      await expect(sdk.signAndSubmit(prepared)).rejects.toMatchObject({ status: 500 });
      const state = await reconcileUntil(stack, prepared.id, (s) => s === "CONFIRMED");
      expect(state).toBe("CONFIRMED");
      expect(await w.rpc.balance(w.merchantAta)).toBe(before + TOKEN);
      expect(await settledAmount(prepared.id)).toBe(1);
    } finally {
      await crashing.close();
    }
  });

  it("two reconcilers racing on the same attempt record exactly one confirmation", async () => {
    const second = await startStack({ rpcUrl: proxy.url, db });
    try {
      const prepared = await w.sdk.prepare(req("double-processing"));
      await w.sdk.signAndSubmit(prepared);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await db.handle.sql`UPDATE transaction_attempts SET next_check_at = now() - interval '1 second' WHERE state IN ('signed','submitted','unknown')`;
      await Promise.all([workerTick(stack), workerTick(second), reconcileDirect(stack, prepared.id), reconcileDirect(second, prepared.id)]);
      const state = await reconcileUntil(stack, prepared.id, (s) => s === "CONFIRMED");
      expect(state).toBe("CONFIRMED");
      expect(await settledAmount(prepared.id)).toBe(1);
      const [audits] = await db.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_events WHERE action = 'payment.confirmed' AND resource_id = ${prepared.id}`;
      expect(audits?.n).toBe(1);
    } finally {
      await second.close();
    }
  });

  it("RPC outage during reconciliation leaves state untouched; it resolves after recovery", async () => {
    const prepared = await w.sdk.prepare(req("outage-during-reconcile"));
    await w.sdk.signAndSubmit(prepared);
    proxy.faults.down = true;
    await reconcileUntil(stack, prepared.id, () => false, 3_000);
    const [row] = await db.handle.sql<{ state: string }[]>`SELECT state FROM transaction_requests WHERE id = ${prepared.id}`;
    expect(row?.state).toBe("SUBMITTED"); // unknown to Fuse ≠ failed; nothing fabricated
    proxy.reset();
    expect(await reconcileUntil(stack, prepared.id, (s) => s === "CONFIRMED")).toBe("CONFIRMED");
  });
  it("regression F3-01: rebinding the agent signer key while a payment is in flight still reconciles it", async () => {
    const before = await w.rpc.balance(w.merchantAta);
    const prepared = await w.sdk.prepare(req("rebind-in-flight"));
    proxy.faults.loseSendResponse = true; // lands on-chain, outcome unknown to Fuse
    await w.sdk.signAndSubmit(prepared);
    proxy.reset();
    // Owner rebinds the agent to a NEW signer key (proof of possession) before reconciliation.
    const { getBase58Decoder, getUtf8Encoder, signBytes } = await import("@solana/kit");
    const newKey = await w.rpc.wallet(1n);
    const challenge = await w.api.must<{ challengeId: string; message: string }>("POST", `/api/v1/agents/${w.agentId}/signer-key/challenge`, { token: w.ownerToken, body: { publicKey: newKey.address } });
    const signature = getBase58Decoder().decode(await signBytes(newKey.keyPair.privateKey, getUtf8Encoder().encode(challenge.message)));
    await w.api.must("POST", `/api/v1/agents/${w.agentId}/signer-key/verify`, { token: w.ownerToken, body: { challengeId: challenge.challengeId, signature } });
    // Reconciliation verifies the receipt against the signer frozen at prepare time.
    expect(await reconcileUntil(stack, prepared.id, (s) => s === "CONFIRMED")).toBe("CONFIRMED");
    expect(await w.rpc.balance(w.merchantAta)).toBe(before + TOKEN);
  });
});

async function workerTick(stack: Stack) {
  const worker = (await import("../../apps/api/src/app.js")).servicesOf(stack.app).worker;
  return worker.tick();
}

async function reconcileDirect(stack: Stack, requestId: string) {
  return (await import("../../apps/api/src/app.js")).servicesOf(stack.app).reconciler.reconcileRequest(requestId);
}
