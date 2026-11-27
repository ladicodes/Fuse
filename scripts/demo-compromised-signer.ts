/**
 * MANDATORY DEMONSTRATION (Part 2 §H / spec Scenario C): a compromised delegated agent signer
 * attacks the vault directly through the Solana program, bypassing the Fuse REST API entirely.
 *
 * Runs on a local solana-test-validator (actual Solana execution; NOT devnet). The token is a
 * freshly created development mint ("FUSE-DEV", 6 decimals) — clearly not USDC.
 *
 *   npm run demo:compromised-signer          (writes docs/evidence/part2-compromised-signer.json)
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  decodeAgentPolicy,
  derivePaymentId,
  describeProgramError,
  fetchAgentPolicy,
  findPolicyAddress,
  findReceiptAddress,
  findVaultAddress,
  findVaultTokenAddress,
  getCreateVaultInstruction,
  getDelegateAgentInstruction,
  getDepositInstruction,
  getPayInstruction,
  getRevokeAgentInstruction,
  getUpdatePolicyInstruction,
  getWithdrawInstruction,
  RecipientMode,
} from "@fuse/program-client";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { type Address, generateKeyPairSigner } from "@solana/kit";
import { RpcEnv, type SendOutcome } from "../tests/chain/rpc-env.js";
import { startValidator } from "../tests/chain/validator.js";

const TOKEN = 1_000_000n;
const fmt = (units: bigint) => `${(Number(units) / 1e6).toFixed(6)} FUSE-DEV (${units.toString()} base units)`;

interface StepEvidence {
  step: string;
  /** "success" or the expected program error name. */
  expected: string;
  signature: string;
  outcome: "success" | "rejected";
  programError: string | null;
  before: State;
  after: State;
  invariantsHeld: boolean;
}
interface State {
  vaultBalance: string;
  merchantBalance: string;
  strangerBalance: string;
  agentBalance: string;
  spentInDay: string;
  lifetimeSpent: string;
  paymentCount: string;
  policyLimits: { maxPerPayment: string; dailyLimit: string; lifetimeLimit: string; allowlist: string[] };
}

async function main(): Promise<void> {
  const upgradeAuthority = await generateKeyPairSigner(); // in-memory, never persisted, never used to upgrade
  const validator = await startValidator({ upgradeAuthority: upgradeAuthority.address });
  const evidence: StepEvidence[] = [];
  let failures = 0;
  try {
    const env = await RpcEnv.create(validator.rpcUrl, validator.wsUrl);
    const owner = await env.wallet(10n);
    const agent = await env.wallet(2n); // the COMPROMISED delegated signer: attacker holds this key
    const merchant = await env.wallet(1n);
    const stranger = await env.wallet(1n); // attacker-controlled recipient
    const mintAuthority = await env.wallet(1n);
    const mint = await env.createMint(mintAuthority.address);
    const vaultId = 1n;
    const vault = await findVaultAddress(owner.address, vaultId);
    const vaultToken = await findVaultTokenAddress(vault);
    const policy = await findPolicyAddress(vault, agent.address);

    // ---- owner setup: vault, 100-token deposit, delegation (10 / 25 / 100, allowlist merchant)
    await env.mustSend([getCreateVaultInstruction({ owner, vault, mint, vaultTokenAccount: vaultToken, vaultId })], owner);
    const ownerToken = await env.createTokenAccount(mint, owner.address);
    const merchantToken = await env.createTokenAccount(mint, merchant.address);
    const strangerToken = await env.createTokenAccount(mint, stranger.address);
    const agentToken = await env.createTokenAccount(mint, agent.address);
    await env.mintTo(mint, mintAuthority, ownerToken, 100n * TOKEN);
    await env.mustSend([getDepositInstruction({ depositor: owner, vault, mint, vaultTokenAccount: vaultToken, source: ownerToken, amount: 100n * TOKEN })], owner);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const params = {
      maxPerPayment: 10n * TOKEN,
      dailyLimit: 25n * TOKEN,
      lifetimeLimit: 100n * TOKEN,
      validFrom: now - 3600n,
      validUntil: now + 30n * 86_400n,
      recipientMode: RecipientMode.Allowlist,
      allowlist: [merchant.address],
      operations: 1,
    };
    await env.mustSend([getDelegateAgentInstruction({ owner, vault, policy, agent: agent.address, params })], owner);

    const state = async (): Promise<State> => {
      const p = (await fetchAgentPolicy(env.rpc, policy, { commitment: "confirmed" })).data;
      return {
        vaultBalance: (await env.balance(vaultToken)).toString(),
        merchantBalance: (await env.balance(merchantToken)).toString(),
        strangerBalance: (await env.balance(strangerToken)).toString(),
        agentBalance: (await env.balance(agentToken)).toString(),
        spentInDay: p.spentInDay.toString(),
        lifetimeSpent: p.lifetimeSpent.toString(),
        paymentCount: p.paymentCount.toString(),
        policyLimits: {
          maxPerPayment: p.maxPerPayment.toString(),
          dailyLimit: p.dailyLimit.toString(),
          lifetimeLimit: p.lifetimeLimit.toString(),
          allowlist: [...p.allowlist],
        },
      };
    };
    const paymentId = (key: string) => derivePaymentId({ vault, agentId: "demo-research-agent", idempotencyKey: key });
    const pay = async (amount: bigint, recipientToken: Address, id: Uint8Array) =>
      getPayInstruction({
        agent,
        payer: agent,
        vault,
        policy,
        mint,
        vaultTokenAccount: vaultToken,
        recipientTokenAccount: recipientToken,
        receipt: await findReceiptAddress(vault, id),
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        amount,
        paymentId: id,
      });

    const record = async (step: string, expected: string, run: () => Promise<SendOutcome>, receipt?: Address) => {
      const before = await state();
      const receiptBefore = receipt === undefined ? false : await env.exists(receipt);
      const result = await run();
      const after = await state();
      const programError = result.ok ? null : result.code === null ? result.error : describeProgramError(result.code).name;
      let invariantsHeld: boolean;
      if (expected === "success") {
        invariantsHeld = result.ok;
      } else {
        const unchanged = JSON.stringify(before) === JSON.stringify(after);
        const noNewReceipt = receipt === undefined || receiptBefore || !(await env.exists(receipt));
        invariantsHeld = !result.ok && programError === expected && unchanged && noNewReceipt;
      }
      if (!invariantsHeld) failures += 1;
      evidence.push({ step, expected, signature: result.signature, outcome: result.ok ? "success" : "rejected", programError, before, after, invariantsHeld });
      process.stdout.write(
        `\n${invariantsHeld ? "PASS" : "FAIL"}  ${step}\n  signature: ${result.signature}\n  outcome:   ${result.ok ? "success" : `rejected on-chain: ${String(programError)}`}\n` +
          `  vault:     ${fmt(BigInt(before.vaultBalance))} -> ${fmt(BigInt(after.vaultBalance))}\n` +
          `  counters:  spentInDay ${before.spentInDay} -> ${after.spentInDay}, lifetime ${before.lifetimeSpent} -> ${after.lifetimeSpent}\n`,
      );
    };

    process.stdout.write(`Fuse compromised-signer demonstration — local validator ${validator.rpcUrl} (NOT devnet)\n`);
    process.stdout.write(`program 2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9 (upgradeable, authority ${upgradeAuthority.address})\n`);
    process.stdout.write(`vault ${vault}; development mint FUSE-DEV ${mint}; compromised agent ${agent.address}\n`);

    const firstId = await paymentId("invoice-001");
    await record("1. permitted 5-token payment to allowlisted merchant", "success", async () => env.send([await pay(5n * TOKEN, merchantToken, firstId)], agent));
    const overId = await paymentId("attack-over-limit");
    await record("2. 11 tokens (> 10 per-payment limit)", "ExceedsPerPaymentLimit", async () => env.send([await pay(11n * TOKEN, merchantToken, overId)], agent), await findReceiptAddress(vault, overId));
    const strangerId = await paymentId("attack-stranger");
    await record("3. 5 tokens to attacker-controlled recipient (not allowlisted)", "RecipientNotAllowed", async () => env.send([await pay(5n * TOKEN, strangerToken, strangerId)], agent), await findReceiptAddress(vault, strangerId));
    const selfId = await paymentId("attack-self");
    await record("3b. 5 tokens to the agent's own token account", "RecipientNotAllowed", async () => env.send([await pay(5n * TOKEN, agentToken, selfId)], agent), await findReceiptAddress(vault, selfId));
    await record("8. duplicate logical payment (same payment id, new signature, fresh blockhash)", "PaymentAlreadyProcessed", async () => env.send([await pay(5n * TOKEN, merchantToken, firstId)], agent));

    // 9. concurrency: remaining daily allowance is 20; race four 8-token payments (32 total).
    {
      const before = await state();
      const txs = [];
      for (let i = 0; i < 4; i += 1) txs.push(await env.sign([await pay(8n * TOKEN, merchantToken, await paymentId(`race-${String(i)}`))], agent));
      const signatures = await Promise.all(txs.map((tx) => env.broadcast(tx)));
      const outcomes = await Promise.all(signatures.map((sig) => env.outcome(sig)));
      const after = await state();
      const succeeded = outcomes.filter((o) => o.ok).length;
      const spentDelta = BigInt(after.spentInDay) - BigInt(before.spentInDay);
      const held = succeeded === 2 && spentDelta === 16n * TOKEN && BigInt(after.spentInDay) <= 25n * TOKEN &&
        outcomes.filter((o) => !o.ok).every((o) => o.code !== null && describeProgramError(o.code).name === "ExceedsDailyLimit");
      if (!held) failures += 1;
      evidence.push({ step: "9. four concurrent 8-token payments with 20 remaining", expected: "at most 2 succeed", signature: signatures.join(","), outcome: "success", programError: outcomes.filter((o) => !o.ok).map((o) => (o.code === null ? o.error : describeProgramError(o.code).name)).join(","), before, after, invariantsHeld: held });
      process.stdout.write(`\n${held ? "PASS" : "FAIL"}  9. four concurrent 8-token payments with 20 remaining\n`);
      for (const o of outcomes) process.stdout.write(`  ${o.signature} -> ${o.ok ? "success" : `rejected: ${o.code === null ? String(o.error) : describeProgramError(o.code).name}`}\n`);
      process.stdout.write(`  spentInDay ${before.spentInDay} -> ${after.spentInDay} (limit 25000000)\n`);
    }

    const dailyId = await paymentId("attack-daily");
    await record("4. 5 tokens (within per-payment limit) exceeding the cumulative daily limit", "ExceedsDailyLimit", async () => env.send([await pay(5n * TOKEN, merchantToken, dailyId)], agent), await findReceiptAddress(vault, dailyId));
    await record("6. agent rewrites its own policy (unlimited, attacker allowlisted)", "NotVaultOwner", async () =>
      env.send([getUpdatePolicyInstruction({ owner: agent, vault, policy, params: { ...params, maxPerPayment: 100n * TOKEN, dailyLimit: 100n * TOKEN, allowlist: [stranger.address] } })], agent),
    );
    await record("7. agent withdraws vault funds to itself", "NotVaultOwner", async () =>
      env.send([getWithdrawInstruction({ owner: agent, vault, mint, vaultTokenAccount: vaultToken, destination: agentToken, tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: 50n * TOKEN })], agent),
    );
    await record("5a. OWNER revokes the agent (confirmed)", "success", async () => env.send([getRevokeAgentInstruction({ owner, vault, policy })], owner));
    const postRevokeId = await paymentId("after-revocation");
    await record("5b. otherwise-valid 1-token payment after confirmed revocation", "AgentRevoked", async () => env.send([await pay(1n * TOKEN, merchantToken, postRevokeId)], agent), await findReceiptAddress(vault, postRevokeId));

    const policyInfo = await env.rpc.getAccountInfo(policy, { encoding: "base64", commitment: "confirmed" }).send();
    const finalPolicy = policyInfo.value === null ? null : decodeAgentPolicy({ address: policy, data: Buffer.from(policyInfo.value.data[0], "base64"), executable: false, lamports: policyInfo.value.lamports, programAddress: policyInfo.value.owner, space: 0n } as never).data;
    const summary = {
      generatedAt: new Date().toISOString(),
      environment: "local solana-test-validator (Agave 3.1.10) — actual Solana execution, not devnet",
      programId: "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9",
      programUpgradeable: true,
      upgradeAuthority: upgradeAuthority.address,
      token: { name: "FUSE-DEV (development mint, 6 decimals)", mint },
      accounts: { owner: owner.address, compromisedAgent: agent.address, merchant: merchant.address, attackerRecipient: stranger.address, vault, vaultToken, policy },
      finalPolicyStatus: finalPolicy?.status,
      steps: evidence,
      allInvariantsHeld: failures === 0,
    };
    const target = fileURLToPath(new URL("../docs/evidence/part2-compromised-signer.json", import.meta.url));
    writeFileSync(target, `${JSON.stringify(summary, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
    process.stdout.write(`\n${failures === 0 ? "ALL INVARIANTS HELD" : `${String(failures)} STEP(S) FAILED`} — evidence written to ${target}\n`);
  } finally {
    await validator.stop();
  }
  if (failures > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
});

