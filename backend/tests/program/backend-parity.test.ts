import {
  decodeAgentPolicy,
  decodeVault,
  getPauseAgentInstruction,
  getPauseVaultInstruction,
  getResumeAgentInstruction,
  getResumeVaultInstruction,
} from "@fuse/program-client";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  type Instruction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransaction,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { computeAllowance, precheckPayment } from "../../apps/api/src/blockchain/allowance.js";
import { toPolicyState, toVaultState } from "../../apps/api/src/blockchain/chain.js";
import {
  buildAgentStatus,
  buildCreateVault,
  buildDelegateAgent,
  buildDeposit,
  buildPay,
  buildUpdatePolicy,
  buildVaultStatus,
  buildWithdraw,
} from "../../apps/api/src/blockchain/instructions.js";
import { mapProgramError } from "../../apps/api/src/blockchain/program-errors.js";
import { DAY, type Fixture, newPaymentId, ProgramEnv, setup, T0, TOKEN } from "./harness.js";

const PROGRAM = "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9" as never;

/** Production signing flow: backend-built message (no-op signer) → compiled → real wallet signs. */
async function sendPrepared(env: ProgramEnv, instructions: Instruction[], signer: KeyPairSigner) {
  env.svm.expireBlockhash();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(signer.address), m),
    (m) => env.svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const signed = await signTransaction([signer.keyPair], compileTransaction(message));
  return env.submit(signed);
}

function chainState(f: Fixture) {
  const vaultInfo = f.env.svm.getAccount(f.vault);
  const policyInfo = f.env.svm.getAccount(f.policy);
  if (!vaultInfo.exists || !policyInfo.exists) throw new Error("missing accounts");
  return {
    vault: toVaultState(f.vault, decodeVault(vaultInfo).data),
    policy: toPolicyState(f.policy, decodeAgentPolicy(policyInfo).data),
  };
}

/** Small deterministic PRNG so the property test is reproducible. */
function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("backend blockchain foundation against the real program", () => {
  it("drives the full owner and agent lifecycle with backend-built instructions and wallet signatures", async () => {
    const env = await ProgramEnv.create();
    const owner = await env.wallet();
    const agent = await env.wallet();
    const mintAuthority = await env.wallet();
    const merchant = await env.wallet();
    const mint = await env.createMint(mintAuthority.address);
    const ownerToken = await env.createTokenAccount(mint, owner.address);
    const merchantToken = await env.createTokenAccount(mint, merchant.address);
    await env.mintTo(mint, mintAuthority, ownerToken, 100n * TOKEN);

    const created = await buildCreateVault({ owner: owner.address, mint, vaultId: 77n, programAddress: PROGRAM });
    expect((await sendPrepared(env, [created.instruction], owner)).ok).toBe(true);
    const deposit = buildDeposit({ depositor: owner.address, vault: created.vault, vaultToken: created.vaultToken, mint, source: ownerToken, amount: 100n * TOKEN, programAddress: PROGRAM });
    expect((await sendPrepared(env, [deposit], owner)).ok).toBe(true);
    const config = { maxPerPayment: 10n * TOKEN, dailyLimit: 25n * TOKEN, lifetimeLimit: 100n * TOKEN, validFrom: T0 - DAY, validUntil: T0 + DAY, recipientMode: "allowlist" as const, allowlist: [merchant.address] };
    const delegated = await buildDelegateAgent({ owner: owner.address, vault: created.vault, agent: agent.address, config, programAddress: PROGRAM });
    expect((await sendPrepared(env, [delegated.instruction], owner)).ok).toBe(true);

    const paymentId = await newPaymentId({ vault: created.vault });
    const pay = await buildPay({ agent: agent.address, vault: created.vault, vaultToken: created.vaultToken, mint, recipientToken: merchantToken, amount: 5n * TOKEN, paymentId, programAddress: PROGRAM });
    expect(pay.policy).toBe(delegated.policy);
    expect((await sendPrepared(env, [pay.instruction], agent)).ok).toBe(true);
    expect(env.tokenBalance(merchantToken)).toBe(5n * TOKEN);
    expect(env.receipt(pay.receipt)?.amount).toBe(5n * TOKEN);

    // The backend cannot sign for anyone: the same instruction signed by a different key fails.
    const unsignedByOwner = buildWithdraw({ owner: owner.address, vault: created.vault, vaultToken: created.vaultToken, mint, destination: merchantToken, amount: TOKEN, programAddress: PROGRAM });
    await expect(sendPrepared(env, [unsignedByOwner], agent)).rejects.toThrow(); // agent's key cannot satisfy the owner signer slot

    expect((await sendPrepared(env, [buildUpdatePolicy({ owner: owner.address, vault: created.vault, policy: delegated.policy, config: { ...config, dailyLimit: 30n * TOKEN }, programAddress: PROGRAM })], owner)).ok).toBe(true);
    expect((await sendPrepared(env, [buildVaultStatus({ action: "pause", owner: owner.address, vault: created.vault, programAddress: PROGRAM })], owner)).ok).toBe(true);
    expect((await sendPrepared(env, [buildVaultStatus({ action: "resume", owner: owner.address, vault: created.vault, programAddress: PROGRAM })], owner)).ok).toBe(true);
    for (const action of ["pause", "resume", "revoke"] as const) {
      expect((await sendPrepared(env, [buildAgentStatus({ action, owner: owner.address, vault: created.vault, policy: delegated.policy, programAddress: PROGRAM })], owner)).ok).toBe(true);
    }
    const withdraw = buildWithdraw({ owner: owner.address, vault: created.vault, vaultToken: created.vaultToken, mint, destination: ownerToken, amount: 95n * TOKEN, programAddress: PROGRAM });
    expect((await sendPrepared(env, [withdraw], owner)).ok).toBe(true);
    expect(env.tokenBalance(created.vaultToken)).toBe(0n);
  });

  it("allowance: maxPayableNow is exactly payable and one base unit more is rejected on-chain", async () => {
    const f = await setup();
    for (const amount of [7n, 9n]) {
      const { instruction } = await buildPay({ agent: f.agent.address, vault: f.vault, vaultToken: f.vaultToken, mint: f.mint, recipientToken: f.merchantToken, amount: amount * TOKEN, paymentId: await newPaymentId(f), programAddress: PROGRAM });
      expect((await sendPrepared(f.env, [instruction], f.agent)).ok).toBe(true);
    }
    const { vault, policy } = chainState(f);
    const allowance = computeAllowance(policy, vault.status, f.env.now());
    expect(allowance).toMatchObject({ spentToday: 16n * TOKEN, remainingDaily: 9n * TOKEN, remainingLifetime: 84n * TOKEN, maxPayableNow: 9n * TOKEN, blockedReason: null });
    const over = await buildPay({ agent: f.agent.address, vault: f.vault, vaultToken: f.vaultToken, mint: f.mint, recipientToken: f.merchantToken, amount: allowance.maxPayableNow + 1n, paymentId: await newPaymentId(f), programAddress: PROGRAM });
    const overResult = await sendPrepared(f.env, [over.instruction], f.agent);
    expect(overResult.ok ? null : mapProgramError(overResult.code ?? -1).reason).toBe("EXCEEDS_DAILY_LIMIT");
    const exact = await buildPay({ agent: f.agent.address, vault: f.vault, vaultToken: f.vaultToken, mint: f.mint, recipientToken: f.merchantToken, amount: allowance.maxPayableNow, paymentId: await newPaymentId(f), programAddress: PROGRAM });
    expect((await sendPrepared(f.env, [exact.instruction], f.agent)).ok).toBe(true);
    const after = chainState(f);
    expect(computeAllowance(after.policy, after.vault.status, f.env.now())).toMatchObject({ maxPayableNow: 0n, blockedReason: "EXCEEDS_DAILY_LIMIT" });
    // At the next UTC midnight the daily window reopens (lifetime still applies).
    const midnight = (f.env.now() / DAY + 1n) * DAY;
    expect(computeAllowance(after.policy, after.vault.status, midnight)).toMatchObject({ spentToday: 0n, maxPayableNow: 10n * TOKEN, dailyWindowResetsAt: midnight + DAY });
  });

  it("precheck verdicts match on-chain execution exactly (randomized, seeded property test)", async () => {
    const random = prng(20261127);
    const f = await setup({ deposit: 60n * TOKEN, policy: { validFrom: T0 - DAY, validUntil: T0 + 5n * DAY } });
    let agreements = 0;
    const seenReasons = new Set<string>();
    for (let i = 0; i < 80; i += 1) {
      // Randomize time (including outside the validity window), statuses, recipient and amount.
      const timeChoice = random();
      const offset = timeChoice < 0.08 ? -2n * DAY : timeChoice < 0.16 ? 6n * DAY : BigInt(Math.floor(random() * 4)) * DAY + BigInt(Math.floor(random() * 3600));
      f.env.setTime(T0 + offset);
      const toggle = random();
      if (toggle < 0.06) await f.env.send([getPauseVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
      else if (toggle < 0.12) await f.env.send([getResumeVaultInstruction({ owner: f.owner, vault: f.vault })], f.owner);
      else if (toggle < 0.18) await f.env.send([getPauseAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
      else if (toggle < 0.24) await f.env.send([getResumeAgentInstruction({ owner: f.owner, vault: f.vault, policy: f.policy })], f.owner);
      const recipient = random() < 0.8 ? f.merchant : f.stranger;
      const recipientToken = recipient === f.merchant ? f.merchantToken : f.strangerToken;
      const amountChoice = random();
      const amount = amountChoice < 0.05 ? 0n : amountChoice < 0.15 ? 10n * TOKEN + 1n : BigInt(Math.floor(random() * 12 * Number(TOKEN)));

      const { vault, policy } = chainState(f);
      const balance = f.env.tokenBalance(f.vaultToken);
      const predicted = precheckPayment(policy, vault.status, f.env.now(), amount, recipient.address) ?? (amount > balance ? "INSUFFICIENT_VAULT_BALANCE" : null);
      const { instruction } = await buildPay({ agent: f.agent.address, vault: f.vault, vaultToken: f.vaultToken, mint: f.mint, recipientToken, amount, paymentId: await newPaymentId(f), programAddress: PROGRAM });
      const result = await sendPrepared(f.env, [instruction], f.agent);
      const actual = result.ok ? null : mapProgramError(result.code ?? -1).reason;
      expect(actual, `iteration ${String(i)}: predicted ${String(predicted)}`).toBe(predicted);
      agreements += 1;
      seenReasons.add(actual ?? "OK");
    }
    expect(agreements).toBe(80);
    // The scenario space actually exercised many distinct outcomes.
    expect(seenReasons.size).toBeGreaterThanOrEqual(6);
  });
});
