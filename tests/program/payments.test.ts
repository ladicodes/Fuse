import {
  AccountRole,
  type Address,
  generateKeyPairSigner,
  type Instruction,
  lamports,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  findPolicyAddress,
  findReceiptAddress,
  getDelegateAgentInstruction,
  getRevokeAgentInstruction,
  getUpdatePolicyInstruction,
  NO_EXPIRY,
  RecipientMode,
} from "@fuse/program-client";
import { describe, expect, it } from "vitest";
import { DAY, expectRejectedPayment, newPaymentId, payIx, policyParams, ProgramEnv, setup, snapshot, T0, TOKEN } from "./harness.js";

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" as Address;

describe("authorized payments (actual SVM execution)", () => {
  it("executes a permitted payment, updates counters atomically and writes a receipt", async () => {
    const f = await setup();
    const { ix, paymentId, receipt } = await payIx(f, { amount: 5n * TOKEN });
    const result = await f.env.mustSend([ix], f.agent);
    expect(f.env.tokenBalance(f.vaultToken)).toBe(95n * TOKEN);
    expect(f.env.tokenBalance(f.merchantToken)).toBe(5n * TOKEN);
    const policy = f.env.policy(f.policy);
    expect(policy).toMatchObject({ spentInDay: 5n * TOKEN, lifetimeSpent: 5n * TOKEN, paymentCount: 1n, dayIndex: T0 / DAY, lastPaymentAt: T0 });
    expect(f.env.receipt(receipt)).toMatchObject({
      version: 1,
      vault: f.vault,
      policy: f.policy,
      agent: f.agent.address,
      mint: f.mint,
      amount: 5n * TOKEN,
      recipientTokenAccount: f.merchantToken,
      recipientAuthority: f.merchant.address,
      policyVersion: 1,
      dayIndex: T0 / DAY,
      unixTimestamp: T0,
    });
    expect(Buffer.from(f.env.receipt(receipt)!.paymentId)).toEqual(Buffer.from(paymentId));
    expect(result.logs.some((line) => line.startsWith("Program data:"))).toBe(true); // PaymentExecuted event
  });

  it("allows a relayer to pay fees and receipt rent without gaining any authority", async () => {
    const f = await setup();
    const relayer = await f.env.wallet();
    const { ix } = await payIx(f, { amount: TOKEN, payer: relayer });
    await f.env.mustSend([ix], relayer);
    expect(f.env.tokenBalance(f.merchantToken)).toBe(TOKEN);
    // The relayer cannot pay on its own (it is not the delegated signer).
    const alone = await payIx(f, { amount: TOKEN, agent: relayer, policy: f.policy });
    await expectRejectedPayment(f, alone, "ConstraintSeeds", { feePayer: relayer });
  });

  it("supports owner-enabled unrestricted recipient mode (still never to vault-controlled accounts)", async () => {
    const f = await setup({ policy: {} });
    await f.env.mustSend(
      [getUpdatePolicyInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, params: policyParams({ recipientMode: RecipientMode.Unrestricted }, []) })],
      f.owner,
    );
    await f.env.mustSend([(await payIx(f, { amount: TOKEN, recipientToken: f.strangerToken })).ix], f.agent);
    expect(f.env.tokenBalance(f.strangerToken)).toBe(TOKEN);
  });
});

describe("spending limits at exact boundaries", () => {
  it("per-payment: exactly the limit succeeds, one base unit above fails", async () => {
    const f = await setup();
    await expectRejectedPayment(f, await payIx(f, { amount: 10n * TOKEN + 1n }), "ExceedsPerPaymentLimit");
    await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
  });

  it("daily: cumulative payments up to exactly 25 succeed, one base unit more fails", async () => {
    const f = await setup();
    for (const amount of [10n, 10n, 5n]) {
      await f.env.mustSend([(await payIx(f, { amount: amount * TOKEN })).ix], f.agent);
    }
    expect(f.env.policy(f.policy).spentInDay).toBe(25n * TOKEN);
    // Each individual amount is within the per-payment limit, but the cumulative daily is not.
    await expectRejectedPayment(f, await payIx(f, { amount: 1n }), "ExceedsDailyLimit");
  });

  it("lifetime: across days, exactly 100 succeeds, one base unit more fails", async () => {
    const f = await setup({ deposit: 200n * TOKEN });
    for (let day = 0n; day < 4n; day += 1n) {
      f.env.setTime(T0 + day * DAY);
      await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
      await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
      await f.env.mustSend([(await payIx(f, { amount: 5n * TOKEN })).ix], f.agent);
    }
    expect(f.env.policy(f.policy).lifetimeSpent).toBe(100n * TOKEN);
    f.env.setTime(T0 + 4n * DAY);
    await expectRejectedPayment(f, await payIx(f, { amount: 1n }), "ExceedsLifetimeLimit");
  });

  it("rejects zero-value payments", async () => {
    const f = await setup();
    await expectRejectedPayment(f, await payIx(f, { amount: 0n }), "ZeroAmount");
  });

  it("rejects payments larger than the vault balance with a stable error", async () => {
    const f = await setup({ deposit: 3n * TOKEN });
    await expectRejectedPayment(f, await payIx(f, { amount: 5n * TOKEN }), "InsufficientVaultBalance");
  });

  it("uses checked arithmetic: counter overflow is rejected, never wrapped", async () => {
    const max = 18_446_744_073_709_551_615n;
    const f = await setup({ deposit: 0n, policy: { maxPerPayment: max, dailyLimit: max, lifetimeLimit: max } });
    await f.env.mintTo(f.mint, f.mintAuthority, f.ownerToken, max);
    const { getDepositInstruction } = await import("@fuse/program-client");
    await f.env.mustSend(
      [getDepositInstruction({ depositor: f.owner, vault: f.vault, mint: f.mint, vaultTokenAccount: f.vaultToken, source: f.ownerToken, amount: max })],
      f.owner,
    );
    await f.env.mustSend([(await payIx(f, { amount: max - 1n })).ix], f.agent);
    expect(f.env.policy(f.policy).spentInDay).toBe(max - 1n);
    // 2 more would wrap a u64; the program must refuse.
    await expectRejectedPayment(f, await payIx(f, { amount: 2n }), "ArithmeticOverflow");
  });
});

describe("authorization validity and the fixed UTC-day window", () => {
  it("is valid from valid_from (inclusive) until valid_until (exclusive)", async () => {
    const f = await setup({ policy: { validFrom: T0 + 100n, validUntil: T0 + 200n } });
    f.env.setTime(T0 + 99n);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN }), "AuthorizationNotYetValid");
    f.env.setTime(T0 + 100n);
    await f.env.mustSend([(await payIx(f, { amount: TOKEN })).ix], f.agent);
    f.env.setTime(T0 + 199n);
    await f.env.mustSend([(await payIx(f, { amount: TOKEN })).ix], f.agent);
    f.env.setTime(T0 + 200n);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN }), "AuthorizationExpired");
  });

  it("resets the daily allowance at 00:00:00 UTC, not 24 hours after the first payment", async () => {
    const f = await setup();
    const nextMidnight = (T0 / DAY + 1n) * DAY;
    f.env.setTime(nextMidnight - 60n); // 23:59:00 UTC
    await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
    await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
    await f.env.mustSend([(await payIx(f, { amount: 5n * TOKEN })).ix], f.agent);
    f.env.setTime(nextMidnight - 1n); // 23:59:59
    await expectRejectedPayment(f, await payIx(f, { amount: 1n }), "ExceedsDailyLimit");
    f.env.setTime(nextMidnight); // 00:00:00 — one second later, a new window
    await f.env.mustSend([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent);
    const policy = f.env.policy(f.policy);
    expect(policy.dayIndex).toBe(nextMidnight / DAY);
    expect(policy.spentInDay).toBe(10n * TOKEN);
    expect(policy.lifetimeSpent).toBe(35n * TOKEN);
  });

  it("does not reopen the allowance if the clock moves backwards", async () => {
    const f = await setup();
    for (const amount of [10n, 10n, 5n]) await f.env.mustSend([(await payIx(f, { amount: amount * TOKEN })).ix], f.agent);
    f.env.setTime(T0 - DAY / 2n); // previous UTC day
    await expectRejectedPayment(f, await payIx(f, { amount: 1n }), "ExceedsDailyLimit");
  });

  it("supports non-expiring authorizations via i64::MAX", async () => {
    const f = await setup({ policy: { validUntil: NO_EXPIRY } });
    f.env.setTime(T0 + 3650n * DAY);
    await f.env.mustSend([(await payIx(f, { amount: TOKEN })).ix], f.agent);
  });
});

describe("recipient restrictions", () => {
  it("rejects recipients not on the allowlist", async () => {
    const f = await setup();
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, recipientToken: f.strangerToken }), "RecipientNotAllowed");
  });

  it("checks the token account's actual authority, not who created or funded it", async () => {
    const f = await setup();
    // The agent creates a token account it controls; the allowlisted merchant is irrelevant to it.
    const agentOwned = await f.env.createTokenAccount(f.mint, f.agent.address);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, recipientToken: agentOwned }), "RecipientNotAllowed", {
      recipients: [f.merchantToken, agentOwned],
    });
    // A second account genuinely owned by the merchant IS allowed (authority-based allowlist).
    const merchantSecond = await f.env.createTokenAccount(f.mint, f.merchant.address);
    await f.env.mustSend([(await payIx(f, { amount: TOKEN, recipientToken: merchantSecond })).ix], f.agent);
  });

  it("rejects payments to the vault's own token account or any account the vault PDA owns", async () => {
    const f = await setup();
    await f.env.mustSend(
      [getUpdatePolicyInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, params: policyParams({ recipientMode: RecipientMode.Unrestricted }, []) })],
      f.owner,
    );
    const self = await payIx(f, { amount: TOKEN, recipientToken: f.vaultToken });
    const before = snapshot(f);
    const result = await f.env.send([self.ix], f.agent);
    expect(["ConstraintDuplicateMutableAccount", "InvalidRecipientAccount"]).toContain(result.ok ? "ok" : result.name);
    expect(snapshot(f)).toEqual(before);
    // A side account owned by the vault PDA would swallow funds while consuming allowance.
    const vaultOwnedSide = await f.env.createTokenAccount(f.mint, f.vault);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, recipientToken: vaultOwnedSide }), "InvalidRecipientAccount", {
      recipients: [vaultOwnedSide],
    });
  });

  it("rejects recipient token accounts of another mint", async () => {
    const f = await setup();
    const otherAuthority = await f.env.wallet();
    const otherMint = await f.env.createMint(otherAuthority.address);
    const merchantOther = await f.env.createTokenAccount(otherMint, f.merchant.address);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, recipientToken: merchantOther }), "MintMismatch");
  });
});

describe("signer and account-substitution attacks", () => {
  it("rejects a payment whose agent account did not sign (unauthorized signer)", async () => {
    const f = await setup();
    const { ix, receipt } = await payIx(f, { amount: TOKEN, payer: f.merchant });
    // Strip the signer flag from the agent account meta: the attacker cannot produce its signature.
    const unsigned: Instruction = {
      ...ix,
      accounts: ix.accounts!.map((meta, index) => (index === 0 ? { address: meta.address, role: AccountRole.READONLY } : meta)),
    };
    await expectRejectedPayment(f, { ix: unsigned, receipt }, "AccountNotSigner", { feePayer: f.merchant });
  });

  it("rejects another signer using the real agent's policy", async () => {
    const f = await setup();
    const attacker = await f.env.wallet();
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, agent: attacker, policy: f.policy }), "ConstraintSeeds", { feePayer: attacker });
  });

  it("rejects a policy of a different vault (vault-to-policy binding)", async () => {
    const env = await ProgramEnv.create();
    const victim = await setup({ env });
    const generous = await setup({ env, policy: {} });
    // Same agent key delegated generously on another vault; try to spend the victim vault with it.
    const sameAgentPolicy = await findPolicyAddress(generous.vault, victim.agent.address);
    await env.mustSend(
      [getDelegateAgentInstruction({ owner: generous.owner, vault: generous.vault, policy: sameAgentPolicy, agent: victim.agent.address, params: policyParams({ maxPerPayment: 50n * TOKEN, dailyLimit: 50n * TOKEN }, [victim.stranger.address]) })],
      generous.owner,
    );
    await expectRejectedPayment(victim, await payIx(victim, { amount: 20n * TOKEN, policy: sameAgentPolicy, recipientToken: victim.strangerToken }), "ConstraintSeeds");
  });

  it("rejects substituted vault, vault token account, mint and receipt PDA", async () => {
    const env = await ProgramEnv.create();
    const f = await setup({ env });
    const other = await setup({ env });
    // Other vault's token account (incorrect PDA).
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, vaultToken: other.vaultToken }), "ConstraintSeeds");
    // Other vault entirely (policy PDA then no longer matches).
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, vault: other.vault, vaultToken: other.vaultToken, policy: f.policy }), "ConstraintSeeds");
    // Wrong mint.
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, mint: other.mint }), "MintMismatch");
    // Receipt address not derived from (vault, payment_id).
    const bogusReceipt = (await generateKeyPairSigner()).address;
    await expectRejectedPayment(f, { ...(await payIx(f, { amount: TOKEN, receipt: bogusReceipt })) }, "ConstraintSeeds");
  });

  it("rejects a forged program-owned-looking account (account ownership validation)", async () => {
    const f = await setup();
    // Copy the real vault's bytes into an account owned by another program.
    const real = f.env.svm.getAccount(f.vault);
    if (!real.exists) throw new Error("vault missing");
    const forged = (await generateKeyPairSigner()).address;
    f.env.svm.setAccount({ ...real, address: forged, programAddress: TOKEN_PROGRAM_ADDRESS, lamports: lamports(10_000_000n) });
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, vault: forged, policy: f.policy }), "AccountOwnedByWrongProgram");
  });

  it("rejects a substituted token program and Token-2022-owned accounts (classic SPL Token only)", async () => {
    const f = await setup();
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, tokenProgram: TOKEN_2022 }), "InvalidProgramId");
    const fakeProgram = (await generateKeyPairSigner()).address;
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, tokenProgram: fakeProgram }), "InvalidProgramId");
    // A byte-identical copy of the merchant token account, but owned by Token-2022.
    const real = f.env.svm.getAccount(f.merchantToken);
    if (!real.exists) throw new Error("merchant token account missing");
    const spoof = (await generateKeyPairSigner()).address;
    f.env.svm.setAccount({ ...real, address: spoof, programAddress: TOKEN_2022 });
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, recipientToken: spoof }), "AccountOwnedByWrongProgram");
  });
});

describe("status controls", () => {
  it("rejects payments from a paused agent and a revoked agent", async () => {
    const f = await setup();
    const { getPauseAgentInstruction, getResumeAgentInstruction } = await import("@fuse/program-client");
    await f.env.mustSend([getPauseAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN }), "AgentPaused");
    await f.env.mustSend([getResumeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    await f.env.mustSend([getRevokeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN }), "AgentRevoked");
  });

  it("rejects a payment signed BEFORE revocation but submitted AFTER it", async () => {
    const f = await setup();
    const { ix, receipt } = await payIx(f, { amount: 5n * TOKEN });
    const presigned = await f.env.sign([ix], f.agent); // valid, signed while the agent was active
    // The owner's revocation lands first, within the pre-signed transaction's blockhash validity.
    const revoke = await f.env.sign([getRevokeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner, { freshBlockhash: false });
    expect(f.env.submit(revoke).ok).toBe(true);
    const before = snapshot(f);
    const result = f.env.submit(presigned);
    expect(result.ok ? "ok" : result.name).toBe("AgentRevoked");
    expect(snapshot(f)).toEqual(before);
    expect(f.env.exists(receipt)).toBe(false);
  });
});

describe("replay and duplicate protection (receipt PDA)", () => {
  it("rejects the same logical payment with a different transaction signature and a fresh blockhash", async () => {
    const f = await setup();
    const first = await payIx(f, { amount: 5n * TOKEN });
    const tx1 = await f.env.sign([first.ix], f.agent);
    expect(f.env.submit(tx1).ok).toBe(true);
    // Fresh blockhash => a different signature. Signature dedup cannot catch this; the receipt does.
    const tx2 = await f.env.sign([first.ix], f.agent);
    expect(Object.values(tx2.signatures)[0]).not.toEqual(Object.values(tx1.signatures)[0]);
    const before = snapshot(f);
    const result = f.env.submit(tx2);
    expect(result.ok ? "ok" : result.name).toBe("PaymentAlreadyProcessed");
    expect(snapshot(f)).toEqual(before);
  });

  it("rejects reuse of a payment id even with a different amount or recipient", async () => {
    const f = await setup();
    await f.env.mustSend([(await payIx(f, { amount: 2n * TOKEN, paymentId: await newPaymentId(f, "invoice-42") })).ix], f.agent);
    const mutated = await payIx(f, { amount: 3n * TOKEN, paymentId: await newPaymentId(f, "invoice-42") });
    const result = await expectRejectedPayment(f, mutated, "PaymentAlreadyProcessed");
    expect(result.ok).toBe(false);
    // The stored receipt still describes the ORIGINAL settled payment.
    expect(f.env.receipt(mutated.receipt)?.amount).toBe(2n * TOKEN);
  });

  it("keeps replay protection across policy updates, key rotation and revocation", async () => {
    const f = await setup();
    const paymentId = await newPaymentId(f, "task-7");
    await f.env.mustSend([(await payIx(f, { amount: TOKEN, paymentId })).ix], f.agent);
    // Policy update does not affect receipts.
    await f.env.mustSend(
      [getUpdatePolicyInstruction({ owner: f.owner, vault: f.vault, policy: f.policy, params: policyParams({}, [f.merchant.address]) })],
      f.owner,
    );
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, paymentId }), "PaymentAlreadyProcessed");
    // Rotate: revoke the old key, delegate a new key, and retry the same logical payment.
    await f.env.mustSend([getRevokeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
    const rotated = await f.env.wallet();
    const rotatedPolicy = await findPolicyAddress(f.vault, rotated.address);
    await f.env.mustSend(
      [getDelegateAgentInstruction({ owner: f.owner, vault: f.vault, policy: rotatedPolicy, agent: rotated.address, params: policyParams({}, [f.merchant.address]) })],
      f.owner,
    );
    const retry = await payIx(f, { amount: TOKEN, paymentId, agent: rotated, policy: rotatedPolicy });
    const before = { vault: f.env.tokenBalance(f.vaultToken), merchant: f.env.tokenBalance(f.merchantToken), spent: f.env.policy(rotatedPolicy).lifetimeSpent };
    const result = await f.env.send([retry.ix], rotated);
    expect(result.ok ? "ok" : result.name).toBe("PaymentAlreadyProcessed");
    expect({ vault: f.env.tokenBalance(f.vaultToken), merchant: f.env.tokenBalance(f.merchantToken), spent: f.env.policy(rotatedPolicy).lifetimeSpent }).toEqual(before);
    // The rotated key can make NEW payments under its own fresh, separately limited delegation.
    await f.env.mustSend([(await payIx(f, { amount: TOKEN, agent: rotated, policy: rotatedPolicy })).ix], rotated);
    expect(f.env.policy(rotatedPolicy).lifetimeSpent).toBe(TOKEN);
  });

  it("is not defeated by pre-funding the receipt address (griefing attempt)", async () => {
    const f = await setup();
    const paymentId = await newPaymentId(f);
    const receipt = await findReceiptAddress(f.vault, paymentId);
    // The attacker must pre-fund at least the rent-exempt minimum of an empty account.
    const prefund = f.env.svm.minimumBalanceForRentExemption(0n);
    await f.env.fundAddress(receipt, prefund);
    const { ix } = await payIx(f, { amount: TOKEN, paymentId });
    await f.env.mustSend([ix], f.agent);
    expect(f.env.receipt(receipt)?.amount).toBe(TOKEN);
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, paymentId }), "PaymentAlreadyProcessed");
  });

  it("rejects the all-zero payment id", async () => {
    const f = await setup();
    await expectRejectedPayment(f, await payIx(f, { amount: TOKEN, paymentId: new Uint8Array(32) }), "InvalidPaymentId");
  });

  it("distinguishes runtime signature deduplication from logical replay protection", async () => {
    const f = await setup();
    const tx = await f.env.sign([(await payIx(f, { amount: TOKEN })).ix], f.agent);
    expect(f.env.submit(tx).ok).toBe(true);
    // Re-submitting the byte-identical transaction is stopped by the runtime (AlreadyProcessed)
    // before the program runs — that is NOT application idempotency and only lasts ~150 slots.
    const duplicate = f.env.submit(tx);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.ok ? null : duplicate.code).toBeNull();
  });
});

describe("concurrent spending attempts", () => {
  it("cannot collectively exceed the daily allowance: every transaction is evaluated against current state", async () => {
    const f = await setup();
    // Five transactions, each individually valid (10 tokens <= per-payment and <= daily), all
    // signed before any executes, as a compromised agent racing the cluster would do.
    const signed = [];
    for (let i = 0; i < 5; i += 1) {
      signed.push(await f.env.sign([(await payIx(f, { amount: 10n * TOKEN })).ix], f.agent, { freshBlockhash: i === 0 }));
    }
    const results = signed.map((tx) => f.env.submit(tx));
    const succeeded = results.filter((result) => result.ok).length;
    expect(succeeded).toBe(2); // 10 + 10 = 20 <= 25; a third would be 30
    expect(results.flatMap((result) => (result.ok ? [] : [result.name]))).toEqual(["ExceedsDailyLimit", "ExceedsDailyLimit", "ExceedsDailyLimit"]);
    expect(f.env.policy(f.policy).spentInDay).toBe(20n * TOKEN);
    expect(f.env.tokenBalance(f.vaultToken)).toBe(80n * TOKEN);
    expect(f.env.tokenBalance(f.merchantToken)).toBe(20n * TOKEN);
  });
});

describe("receipt storage cost (measured)", () => {
  it("allocates a 270-byte, rent-exempt receipt paid by the payer, and reports compute usage", async () => {
    const f = await setup();
    const agentLamportsBefore = f.env.svm.getBalance(f.agent.address) ?? 0n;
    const { ix, receipt } = await payIx(f, { amount: TOKEN });
    const result = await f.env.mustSend([ix], f.agent);
    const account = f.env.svm.getAccount(receipt);
    if (!account.exists) throw new Error("receipt missing");
    expect(account.data.length).toBe(270);
    const rent = f.env.svm.minimumBalanceForRentExemption(270n);
    expect(account.lamports).toBe(rent);
    expect(account.programAddress).toBe("2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9");
    const spent = agentLamportsBefore - (f.env.svm.getBalance(f.agent.address) ?? 0n);
    expect(spent).toBe(rent + 5000n); // receipt rent + one signature fee, paid by the agent signer
    expect(result.computeUnits).toBeLessThan(60_000n);
    // Recorded for docs/PROTOCOL.md §5 (printed so the measured values appear in test output).
    process.stdout.write(`[measured] receipt=270 bytes rent=${String(rent)} lamports pay_compute_units=${String(result.computeUnits)}\n`);
  });
});
