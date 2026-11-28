import {
  derivePaymentId,
  findPolicyAddress,
  findReceiptAddress,
  findVaultAddress,
  findVaultTokenAddress,
  getCreateVaultInstruction,
  getDelegateAgentInstruction,
  getDepositInstruction,
  getPayInstruction,
  RecipientMode,
} from "@fuse/program-client";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  type KeyPairSigner,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Address,
} from "@solana/kit";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { FuseChain, RpcUnavailableError } from "../../apps/api/src/blockchain/chain.js";
import { buildPay } from "../../apps/api/src/blockchain/instructions.js";
import { extractCustomError, mapProgramError } from "../../apps/api/src/blockchain/program-errors.js";
import { RpcEnv } from "./rpc-env.js";

const TOKEN = 1_000_000n;
const PROGRAM = "2D9rrDUKRz2wUQ6dCmQbvW4hVQ2Ye9c2XvU8QCJSg1n9";

describe("FuseChain against a real solana-test-validator (JSON-RPC)", () => {
  let env: RpcEnv;
  let chain: FuseChain;
  let owner: KeyPairSigner;
  let agent: KeyPairSigner;
  let merchant: KeyPairSigner;
  let mint: Address;
  let vault: Address;
  let vaultToken: Address;
  let policy: Address;
  let merchantToken: Address;

  beforeAll(async () => {
    env = await RpcEnv.create(inject("solanaRpcUrl"), inject("solanaWsUrl"));
    chain = new FuseChain({ solana: { cluster: "localnet", rpcUrl: inject("solanaRpcUrl"), programId: PROGRAM, commitment: "confirmed", rpcTimeoutMs: 10_000 } });
    owner = await env.wallet(5n);
    agent = await env.wallet(2n);
    merchant = await env.wallet(1n);
    const mintAuthority = await env.wallet(1n);
    mint = await env.createMint(mintAuthority.address);
    vault = await findVaultAddress(owner.address, 9n);
    vaultToken = await findVaultTokenAddress(vault);
    policy = await findPolicyAddress(vault, agent.address);
    await env.mustSend([getCreateVaultInstruction({ owner, vault, mint, vaultTokenAccount: vaultToken, vaultId: 9n })], owner);
    const ownerToken = await env.createTokenAccount(mint, owner.address);
    merchantToken = await env.createTokenAccount(mint, merchant.address);
    await env.mintTo(mint, mintAuthority, ownerToken, 50n * TOKEN);
    await env.mustSend([getDepositInstruction({ depositor: owner, vault, mint, vaultTokenAccount: vaultToken, source: ownerToken, amount: 50n * TOKEN })], owner);
    const now = BigInt(Math.floor(Date.now() / 1000));
    await env.mustSend(
      [getDelegateAgentInstruction({ owner, vault, policy, agent: agent.address, params: { maxPerPayment: 10n * TOKEN, dailyLimit: 25n * TOKEN, lifetimeLimit: 100n * TOKEN, validFrom: now - 600n, validUntil: now + 86_400n, recipientMode: RecipientMode.Allowlist, allowlist: [merchant.address], operations: 1 } })],
      owner,
    );
  });

  it("reads authoritative vault, policy, token and clock state", async () => {
    expect(await chain.getVault(vault)).toMatchObject({ owner: owner.address, vaultId: 9n, mint, tokenAccount: vaultToken, status: "active", delegationCount: 1 });
    expect(await chain.getPolicy(policy)).toMatchObject({ vault, agent: agent.address, status: "active", maxPerPayment: 10n * TOKEN, allowlist: [merchant.address], spentInDay: 0n, policyVersion: 1 });
    expect(await chain.getTokenAccount(vaultToken)).toEqual({ amount: 50n * TOKEN, owner: vault, mint });
    const clock = await chain.getClockUnixTimestamp();
    expect(Number(clock)).toBeGreaterThan(Date.now() / 1000 - 120);
  });

  it("returns null for addresses that are not Fuse accounts (no type confusion)", async () => {
    expect(await chain.getVault(merchantToken)).toBeNull(); // a token account, not a vault
    expect(await chain.getPolicy(vault)).toBeNull(); // a vault, not a policy
    expect(await chain.getVault(merchant.address)).toBeNull(); // non-existent / system account
    expect(await chain.getTokenAccount(vault)).toBeNull();
  });

  it("simulates (advisory), broadcasts and tracks a backend-built payment; reads the receipt", async () => {
    const paymentId = await derivePaymentId({ vault, agentId: "chain-test", idempotencyKey: "pay-1" });
    const { instruction, receipt } = await buildPay({ agent: agent.address, vault, vaultToken, mint, recipientToken: merchantToken, amount: 4n * TOKEN, paymentId, programAddress: PROGRAM as Address });
    const blockhash = await chain.getLatestBlockhash();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(createNoopSigner(agent.address), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash.blockhash as never, lastValidBlockHeight: blockhash.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions([instruction], m),
    );
    const signed = await signTransaction([agent.keyPair], compileTransaction(message));
    const wire = getBase64EncodedWireTransaction(signed);
    const simulation = await chain.simulate(wire);
    expect(simulation.err).toBeNull();
    const signature = await chain.sendRaw(wire);
    const outcome = await env.outcome(signature);
    expect(outcome.ok).toBe(true);
    const status = await chain.getSignatureStatus(signature);
    expect(status?.err).toBeNull();
    expect(["confirmed", "finalized"]).toContain(status?.confirmationStatus);
    expect(await chain.getReceipt(receipt)).toMatchObject({ vault, policy, agent: agent.address, amount: 4n * TOKEN, recipientAuthority: merchant.address });
    expect(await chain.getReceipt(await findReceiptAddress(vault, new Uint8Array(32).fill(9)))).toBeNull();
    const allowance = await chain.getAllowance((await chain.getPolicy(policy))!, (await chain.getVault(vault))!);
    expect(allowance).toMatchObject({ spentToday: 4n * TOKEN, remainingDaily: 21n * TOKEN, maxPayableNow: 10n * TOKEN });
  });

  it("maps a rejected simulation and a failed on-chain transaction to the same reason code", async () => {
    const paymentId = await derivePaymentId({ vault, agentId: "chain-test", idempotencyKey: "too-big" });
    const ix = getPayInstruction({
      agent, payer: agent, vault, policy, mint, vaultTokenAccount: vaultToken, recipientTokenAccount: merchantToken,
      receipt: await findReceiptAddress(vault, paymentId), tokenProgram: TOKEN_PROGRAM_ADDRESS, amount: 11n * TOKEN, paymentId,
    });
    const tx = await env.sign([ix], agent);
    const simulation = await chain.simulate(getBase64EncodedWireTransaction(tx));
    const simulated = extractCustomError(simulation.err);
    expect(simulated).not.toBeNull();
    expect(mapProgramError(simulated!.code).reason).toBe("EXCEEDS_PER_PAYMENT_LIMIT");
    // Simulation is advisory: submit anyway and observe the program reject it on-chain.
    const outcome = await env.submit(tx);
    expect(outcome.ok).toBe(false);
    expect(mapProgramError(outcome.code!).reason).toBe("EXCEEDS_PER_PAYMENT_LIMIT");
  });

  it("surfaces RPC outages as RpcUnavailableError, never as an on-chain result", async () => {
    const dead = new FuseChain({ solana: { cluster: "localnet", rpcUrl: "http://127.0.0.1:1", programId: PROGRAM, commitment: "confirmed", rpcTimeoutMs: 1000 } });
    await expect(dead.getVault(vault)).rejects.toBeInstanceOf(RpcUnavailableError);
    await expect(dead.getLatestBlockhash()).rejects.toBeInstanceOf(RpcUnavailableError);
  });
});
