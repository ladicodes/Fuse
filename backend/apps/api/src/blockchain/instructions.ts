import {
  findPolicyAddress,
  findReceiptAddress,
  findVaultAddress,
  findVaultTokenAddress,
  getCreateVaultInstruction,
  getDelegateAgentInstruction,
  getDepositInstruction,
  getPauseAgentInstruction,
  getPauseVaultInstruction,
  getPayInstruction,
  getResumeAgentInstruction,
  getResumeVaultInstruction,
  getRevokeAgentInstruction,
  getUpdatePolicyInstruction,
  getWithdrawInstruction,
  type PolicyParamsArgs,
  RecipientMode,
} from "@fuse/program-client";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { type Address, createNoopSigner, type Instruction } from "@solana/kit";

/**
 * Builders for every supported Fuse instruction. The backend holds no owner or agent key: signer
 * slots use no-op signers, which only mark the account as a required signer. The wallet (owner)
 * or the external agent signer must produce the signature. There is no builder for arbitrary
 * instructions; transactions prepared by Fuse contain only these.
 */

export interface PolicyConfig {
  maxPerPayment: bigint;
  dailyLimit: bigint;
  lifetimeLimit: bigint;
  validFrom: bigint;
  validUntil: bigint;
  recipientMode: "allowlist" | "unrestricted";
  allowlist: Address[];
}

export function toPolicyParams(config: PolicyConfig): PolicyParamsArgs {
  return {
    maxPerPayment: config.maxPerPayment,
    dailyLimit: config.dailyLimit,
    lifetimeLimit: config.lifetimeLimit,
    validFrom: config.validFrom,
    validUntil: config.validUntil,
    recipientMode: config.recipientMode === "allowlist" ? RecipientMode.Allowlist : RecipientMode.Unrestricted,
    allowlist: config.allowlist,
    operations: 1,
  };
}

export async function buildCreateVault(input: { owner: Address; mint: Address; vaultId: bigint; programAddress: Address }) {
  const vault = await findVaultAddress(input.owner, input.vaultId, input.programAddress);
  const vaultToken = await findVaultTokenAddress(vault, input.programAddress);
  const instruction = getCreateVaultInstruction(
    { owner: createNoopSigner(input.owner), vault, mint: input.mint, vaultTokenAccount: vaultToken, vaultId: input.vaultId },
    { programAddress: input.programAddress },
  );
  return { instruction, vault, vaultToken };
}

export function buildDeposit(input: {
  depositor: Address;
  vault: Address;
  vaultToken: Address;
  mint: Address;
  source: Address;
  amount: bigint;
  programAddress: Address;
}): Instruction {
  return getDepositInstruction(
    {
      depositor: createNoopSigner(input.depositor),
      vault: input.vault,
      mint: input.mint,
      vaultTokenAccount: input.vaultToken,
      source: input.source,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      amount: input.amount,
    },
    { programAddress: input.programAddress },
  );
}

export function buildWithdraw(input: {
  owner: Address;
  vault: Address;
  vaultToken: Address;
  mint: Address;
  destination: Address;
  amount: bigint;
  programAddress: Address;
}): Instruction {
  return getWithdrawInstruction(
    {
      owner: createNoopSigner(input.owner),
      vault: input.vault,
      mint: input.mint,
      vaultTokenAccount: input.vaultToken,
      destination: input.destination,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      amount: input.amount,
    },
    { programAddress: input.programAddress },
  );
}

export async function buildDelegateAgent(input: { owner: Address; vault: Address; agent: Address; config: PolicyConfig; programAddress: Address }) {
  const policy = await findPolicyAddress(input.vault, input.agent, input.programAddress);
  const instruction = getDelegateAgentInstruction(
    { owner: createNoopSigner(input.owner), vault: input.vault, policy, agent: input.agent, params: toPolicyParams(input.config) },
    { programAddress: input.programAddress },
  );
  return { instruction, policy };
}

export function buildUpdatePolicy(input: { owner: Address; vault: Address; policy: Address; config: PolicyConfig; programAddress: Address }): Instruction {
  return getUpdatePolicyInstruction(
    { owner: createNoopSigner(input.owner), vault: input.vault, policy: input.policy, params: toPolicyParams(input.config) },
    { programAddress: input.programAddress },
  );
}

export type VaultAction = "pause" | "resume";
export function buildVaultStatus(input: { action: VaultAction; owner: Address; vault: Address; programAddress: Address }): Instruction {
  const accounts = { owner: createNoopSigner(input.owner), vault: input.vault };
  const config = { programAddress: input.programAddress };
  return input.action === "pause" ? getPauseVaultInstruction(accounts, config) : getResumeVaultInstruction(accounts, config);
}

export type AgentAction = "pause" | "resume" | "revoke";
export function buildAgentStatus(input: { action: AgentAction; owner: Address; vault: Address; policy: Address; programAddress: Address }): Instruction {
  const accounts = { owner: createNoopSigner(input.owner), vault: input.vault, policy: input.policy };
  const config = { programAddress: input.programAddress };
  switch (input.action) {
    case "pause":
      return getPauseAgentInstruction(accounts, config);
    case "resume":
      return getResumeAgentInstruction(accounts, config);
    case "revoke":
      return getRevokeAgentInstruction(accounts, config);
  }
}

/** The only agent operation: a policy-checked payment. The agent signer is also the fee payer. */
export async function buildPay(input: {
  agent: Address;
  vault: Address;
  vaultToken: Address;
  mint: Address;
  recipientToken: Address;
  amount: bigint;
  paymentId: Uint8Array;
  programAddress: Address;
}) {
  const policy = await findPolicyAddress(input.vault, input.agent, input.programAddress);
  const receipt = await findReceiptAddress(input.vault, input.paymentId, input.programAddress);
  const signer = createNoopSigner(input.agent);
  const instruction = getPayInstruction(
    {
      agent: signer,
      payer: signer,
      vault: input.vault,
      policy,
      mint: input.mint,
      vaultTokenAccount: input.vaultToken,
      recipientTokenAccount: input.recipientToken,
      receipt,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      amount: input.amount,
      paymentId: input.paymentId,
    },
    { programAddress: input.programAddress },
  );
  return { instruction, policy, receipt };
}
