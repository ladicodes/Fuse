import { derivePaymentId, findReceiptAddress, getPayInstruction } from "@fuse/program-client";
import { FuseApiError, FuseClient, FuseIntentMismatchError, signerFromCryptoKeyPair } from "@fuse/sdk";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { getBase58Decoder, getBase64Encoder, signBytes, type Address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStack, type Stack } from "./stack.js";
import { buildWorld, ownerSigns, TOKEN, type World } from "./world.js";

/**
 * END-TO-END (actual Solana execution + real PostgreSQL + real HTTP API + SDK). Nothing mocked.
 */
describe("payments end to end", () => {
  let stack: Stack;
  let w: World;
  const balance = (account: Address) => w.rpc.balance(account);

  beforeAll(async () => {
    stack = await startStack();
    w = await buildWorld({ baseUrl: stack.baseUrl, rpcUrl: stack.rpcUrl, wsUrl: stack.wsUrl });
  }, 180_000);
  afterAll(async () => {
    await stack.close();
  });

  it("executes an authorized 5-token payment via the SDK and confirms it with on-chain evidence", async () => {
    const before = await balance(w.vaultToken);
    const payment = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (5n * TOKEN).toString(), purpose: "Research API payment", idempotencyKey: "research-task-001" });
    expect(payment).toMatchObject({ status: "confirmed", state: "CONFIRMED", amount: "5000000", recipientTokenAccount: w.merchantAta });
    expect(payment.confirmedSignature).toEqual(expect.any(String));
    expect(await balance(w.vaultToken)).toBe(before - 5n * TOKEN);
    expect(await balance(w.merchantAta)).toBe(5n * TOKEN);
    const allowance = await w.sdk.getAllowance(w.vaultId);
    expect(allowance).toMatchObject({ spentToday: "5000000", remainingDaily: "20000000", remainingLifetime: "95000000", maxPayableNow: "10000000" });
    // Persisted: confirmation row with a verified receipt.
    const [row] = await stack.db.handle.sql<{ succeeded: boolean; receipt_verified: boolean; signature: string }[]>`
      SELECT c.succeeded, c.receipt_verified, c.signature FROM transaction_confirmations c
      JOIN transaction_attempts a ON a.id = c.attempt_id WHERE a.request_id = ${payment.id}`;
    expect(row).toMatchObject({ succeeded: true, receipt_verified: true, signature: payment.confirmedSignature });
    // The vault API reports the authoritative balance.
    const vaultBalance = await w.api.must<{ amount: string }>("GET", `/api/v1/vaults/${w.vaultId}/balance`, { token: w.ownerToken });
    expect(vaultBalance.amount).toBe((before - 5n * TOKEN).toString());
  });

  it("returns the same logical payment on retry with the same idempotency key (no second settlement)", async () => {
    const before = await balance(w.merchantAta);
    const again = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (5n * TOKEN).toString(), purpose: "Research API payment", idempotencyKey: "research-task-001" });
    expect(again.status).toBe("confirmed");
    expect(await balance(w.merchantAta)).toBe(before);
    // Same key, different parameters: conflict, nothing prepared.
    await expect(w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (6n * TOKEN).toString(), purpose: "Research API payment", idempotencyKey: "research-task-001" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", status: 409 });
  });

  it("blocks an excessive payment and an unauthorized recipient before anything is signed", async () => {
    const before = { vault: await balance(w.vaultToken), stranger: await balance(w.strangerAta) };
    const excessive = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (11n * TOKEN).toString(), purpose: "too much", idempotencyKey: "excessive-1" });
    expect(excessive).toMatchObject({ status: "blocked", reason: { code: "EXCEEDS_PER_PAYMENT_LIMIT", guaranteed: true }, signature: null });
    const unauthorized = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.stranger.address, mint: w.mint, amount: TOKEN.toString(), purpose: "exfiltrate", idempotencyKey: "stranger-1" });
    expect(unauthorized).toMatchObject({ status: "blocked", reason: { code: "RECIPIENT_NOT_ALLOWED" } });
    expect({ vault: await balance(w.vaultToken), stranger: await balance(w.strangerAta) }).toEqual(before);
    const validation = await w.sdk.validate({ vaultId: w.vaultId, recipient: w.stranger.address, mint: w.mint, amount: TOKEN.toString(), purpose: "x", idempotencyKey: "validate-only" });
    expect(validation).toMatchObject({ allowed: false, reason: { code: "RECIPIENT_NOT_ALLOWED" } });
  });

  it("rejects substituted transaction messages and signatures; nothing is broadcast", async () => {
    const prepared = await w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "substitution test", idempotencyKey: "substitution-1" });
    expect(prepared.state).toBe("AWAITING_SIGNATURE");
    const bytes = new Uint8Array(getBase64Encoder().encode(prepared.signing!.messageBase64));
    const tampered = new Uint8Array(bytes);
    tampered[tampered.length - 33] = (tampered[tampered.length - 33] ?? 0) ^ 0xff; // flips a byte of the encoded amount
    const badSignature = getBase58Decoder().decode(await signBytes(w.agentSigner.keyPair.privateKey, tampered));
    const result = await w.api.call("POST", "/api/v1/transactions/submit", { token: w.apiKey, body: { transactionId: prepared.id, signature: badSignature } });
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe("TRANSACTION_SIGNATURE_INVALID");
    const fromOtherKey = getBase58Decoder().decode(await signBytes(w.owner.keyPair.privateKey, bytes));
    const other = await w.api.call("POST", "/api/v1/transactions/submit", { token: w.apiKey, body: { transactionId: prepared.id, signature: fromOtherKey } });
    expect(other.body.error.code).toBe("TRANSACTION_SIGNATURE_INVALID");
    const still = await w.sdk.getPayment(prepared.id);
    expect(still).toMatchObject({ state: "AWAITING_SIGNATURE", signature: null });
    // The genuine signature then works.
    const submitted = await w.sdk.signAndSubmit(still);
    expect(["SUBMITTED", "CONFIRMED"]).toContain(submitted.state);
    expect((await w.sdk.waitForConfirmation(prepared.id)).status).toBe("confirmed");
  });

  it("SDK refuses to sign a prepared transaction that does not match the request (compromised backend)", async () => {
    const real = await w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: TOKEN.toString(), purpose: "intent check", idempotencyKey: "intent-check-1" });
    let signed = false;
    const spy = new FuseClient({
      apiKey: w.apiKey,
      baseUrl: stack.baseUrl,
      signer: { publicKey: w.agentSigner.address, signMessage: async (m) => { signed = true; return new Uint8Array(await signBytes(w.agentSigner.keyPair.privateKey, m)); } },
    });
    // The backend claims a 1-token payment, but the caller asked for 0.5 tokens.
    await expect(spy.signAndSubmit(real, { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (TOKEN / 2n).toString(), purpose: "intent check", idempotencyKey: "intent-check-1" })).rejects.toBeInstanceOf(FuseIntentMismatchError);
    // The view says one recipient account but the message pays another.
    await expect(spy.signAndSubmit({ ...real, recipientTokenAccount: w.strangerAta })).rejects.toBeInstanceOf(FuseIntentMismatchError);
    expect(signed).toBe(false);
  });

  it("cannot exceed the daily allowance with concurrent payments: on-chain enforcement settles at most what remains", async () => {
    const policy = await w.sdk.getPolicy(w.vaultId);
    const remaining = BigInt(policy!.allowance!.remainingDaily);
    // 25 − 5 (task-001) − 1 (substitution-1); the intent-check payment was never signed.
    expect(remaining).toBe(19n * TOKEN);
    // Three 9-token payments, each individually valid against current state; all prepared and
    // signed before any lands (a racing agent). Only two fit (18 ≤ 19 < 27).
    const prepared = await Promise.all([1, 2, 3].map((i) => w.sdk.prepare({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: (9n * TOKEN).toString(), purpose: "race", idempotencyKey: `race-${String(i)}` })));
    expect(prepared.every((p) => p.state === "AWAITING_SIGNATURE")).toBe(true);
    const before = await balance(w.merchantAta);
    await Promise.all(prepared.map((p) => w.sdk.signAndSubmit(p)));
    const final = await Promise.all(prepared.map((p) => w.sdk.waitForConfirmation(p.id, { timeoutMs: 30_000 })));
    const statuses = final.map((p) => p.status).sort();
    expect(statuses).toEqual(["confirmed", "confirmed", "failed"]);
    const failed = final.find((p) => p.status === "failed")!;
    expect(failed).toMatchObject({ failureClass: "onchain_failure", reason: { code: "EXCEEDS_DAILY_LIMIT", guaranteed: true } });
    expect(await balance(w.merchantAta)).toBe(before + 18n * TOKEN);
    expect((await w.sdk.getAllowance(w.vaultId))?.remainingDaily).toBe("1000000");
  });

  it("direct backend bypass with the agent key fails on-chain; a duplicate logical payment cannot settle twice", async () => {
    const before = { vault: await balance(w.vaultToken), stranger: await balance(w.strangerAta) };
    // Bypass the API entirely: sign a pay to the attacker's account with the delegated key.
    const id = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "bypass-1" });
    const ix = getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: w.strangerAta, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: TOKEN, paymentId: id });
    const outcome = await w.rpc.send([ix], w.agentSigner);
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(6013); // RecipientNotAllowed
    // Replay the confirmed logical payment "research-task-001" directly with a fresh blockhash.
    // (1 base unit so the remaining daily allowance — checked before uniqueness — is not what fails.)
    const settledId = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "research-task-001" });
    const replay = getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: w.merchantAta, receipt: await findReceiptAddress(w.vaultAddress, settledId), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: 1n, paymentId: settledId });
    const replayed = await w.rpc.send([replay], w.agentSigner);
    expect(replayed.code).toBe(6027); // PaymentAlreadyProcessed
    expect({ vault: await balance(w.vaultToken), stranger: await balance(w.strangerAta) }).toEqual(before);
  });

  it("after confirmed on-chain revocation, an otherwise valid payment fails (API and direct)", async () => {
    const revoke = await w.api.must<{ id: string; messageBase64: string }>("POST", `/api/v1/policies/${w.policyId}/revoke/prepare`, { token: w.ownerToken });
    const revoked = await ownerSigns(w.api, w.ownerToken, revoke, w.owner);
    expect(revoked).toMatchObject({ state: "confirmed", effective: true });
    const policy = await w.api.must<{ onChain: { status: string } }>("GET", `/api/v1/policies/${w.policyId}`, { token: w.ownerToken });
    expect(policy.onChain.status).toBe("revoked");
    const viaApi = await w.sdk.pay({ vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount: "1", purpose: "after revoke", idempotencyKey: "after-revoke-1" });
    expect(viaApi).toMatchObject({ status: "blocked", reason: { code: "AGENT_REVOKED", guaranteed: true } });
    const id = await derivePaymentId({ vault: w.vaultAddress, agentId: w.agentId, idempotencyKey: "after-revoke-direct" });
    const direct = await w.rpc.send([getPayInstruction({ agent: w.agentSigner, payer: w.agentSigner, vault: w.vaultAddress, policy: w.policyAddress, mint: w.mint, vaultTokenAccount: w.vaultToken, recipientTokenAccount: w.merchantAta, receipt: await findReceiptAddress(w.vaultAddress, id), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: 1n, paymentId: id })], w.agentSigner);
    expect(direct.code).toBe(6006); // AgentRevoked
    // Re-delegating the revoked signer is refused (terminal); key rotation is required.
    const again = await w.api.call("POST", `/api/v1/vaults/${w.vaultId}/policies/prepare`, { token: w.ownerToken, body: { agentId: w.agentId, maxPerPayment: "1", dailyLimit: "1", lifetimeLimit: "1", recipientMode: "allowlist", allowlist: [w.merchant.address] } });
    expect(again.status).toBe(409);
  });

  it("rejects non-canonical amounts at the API boundary", async () => {
    for (const amount of [5, "5.0", "1e6", "-1", "0", "18446744073709551616", "007"]) {
      const result = await w.api.call("POST", "/api/v1/transactions/validate", { token: w.apiKey, body: { vaultId: w.vaultId, recipient: w.merchant.address, mint: w.mint, amount, purpose: "x", idempotencyKey: "amount-check" } });
      expect(result.status, String(amount)).toBe(400);
    }
  });

  it("SDK surfaces structured API errors", async () => {
    const bad = new FuseClient({ apiKey: "fuse_ak_zzzzzzzzzzzz_1111111111111111111111111111111111111111111", baseUrl: stack.baseUrl, signer: await signerFromCryptoKeyPair(w.agentSigner.keyPair) });
    await expect(bad.getPolicies()).rejects.toBeInstanceOf(FuseApiError);
    await expect(bad.getPolicies()).rejects.toMatchObject({ status: 401, code: "INVALID_CREDENTIALS" });
  });
});
