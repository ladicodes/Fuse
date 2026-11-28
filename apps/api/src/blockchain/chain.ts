import {
  AGENT_POLICY_DISCRIMINATOR,
  type AgentPolicy,
  AgentStatus,
  decodeAgentPolicy,
  decodePaymentReceipt,
  decodeVault,
  type PaymentReceipt,
  RecipientMode,
  type Vault,
  VAULT_DISCRIMINATOR,
  VaultStatus,
} from "@fuse/program-client";
import { decodeMint, decodeToken, findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  type Address,
  address,
  type Base64EncodedWireTransaction,

  createSolanaRpc,
  type EncodedAccount,
  fetchEncodedAccount,
  fetchEncodedAccounts,

  type Signature,
  type SolanaRpcApi,
  type ReadonlyUint8Array,
  type Rpc,
} from "@solana/kit";
import { fetchSysvarClock } from "@solana/sysvars";
import type { AppConfig } from "../config/env.js";
import { type Allowance, computeAllowance, type PolicyCounters } from "./allowance.js";

export interface VaultState {
  address: Address;
  owner: Address;
  vaultId: bigint;
  mint: Address;
  tokenAccount: Address;
  status: "active" | "paused";
  delegationCount: number;
  createdAt: bigint;
}

export interface PolicyState extends PolicyCounters {
  address: Address;
  vault: Address;
  agent: Address;
  mint: Address;
  policyVersion: number;
  paymentCount: bigint;
  lastPaymentAt: bigint;
  createdAt: bigint;
  updatedAt: bigint;
  revokedAt: bigint;
}

export interface ChainObservation<T> {
  value: T;
  /** Slot of the RPC context the value was read at (for snapshots and staleness). */
  slot: bigint;
}

export function toVaultState(vault: Address, v: Vault): VaultState {
  return {
    address: vault,
    owner: v.owner,
    vaultId: v.vaultId,
    mint: v.mint,
    tokenAccount: v.tokenAccount,
    status: v.status === VaultStatus.Active ? "active" : "paused",
    delegationCount: v.delegationCount,
    createdAt: v.createdAt,
  };
}

export function toPolicyState(policy: Address, p: AgentPolicy): PolicyState {
  return {
    address: policy,
    vault: p.vault,
    agent: p.agent,
    mint: p.mint,
    status: p.status === AgentStatus.Active ? "active" : p.status === AgentStatus.Paused ? "paused" : "revoked",
    operations: p.operations,
    policyVersion: p.policyVersion,
    maxPerPayment: p.maxPerPayment,
    dailyLimit: p.dailyLimit,
    lifetimeLimit: p.lifetimeLimit,
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    recipientMode: p.recipientMode === RecipientMode.Allowlist ? "allowlist" : "unrestricted",
    allowlist: [...p.allowlist],
    dayIndex: p.dayIndex,
    spentInDay: p.spentInDay,
    lifetimeSpent: p.lifetimeSpent,
    paymentCount: p.paymentCount,
    lastPaymentAt: p.lastPaymentAt,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    revokedAt: p.revokedAt,
  };
}

function startsWith(data: ReadonlyUint8Array, prefix: ReadonlyUint8Array): boolean {
  if (data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (data[i] !== prefix[i]) return false;
  return true;
}

/** Raised when the RPC cannot be reached or times out. Never conflated with on-chain results. */
export class RpcUnavailableError extends Error {
  public constructor(operation: string, cause: unknown) {
    super(`Solana RPC unavailable during ${operation}`, { cause });
    this.name = "RpcUnavailableError";
  }
}

/**
 * Typed, read-mostly access to authoritative on-chain state. Cached database rows never
 * override these reads (spec §2.6). Every RPC call carries a timeout; failures surface as
 * RpcUnavailableError so callers can distinguish "unknown" from "rejected".
 */
export class FuseChain {
  public readonly rpc: Rpc<SolanaRpcApi>;
  public readonly programAddress: Address;
  public readonly commitment: "confirmed" | "finalized";
  private readonly timeoutMs: number;

  public constructor(config: Pick<AppConfig, "solana">, rpc?: Rpc<SolanaRpcApi>) {
    this.rpc = rpc ?? createSolanaRpc(config.solana.rpcUrl);
    this.programAddress = address(config.solana.programId);
    this.commitment = config.solana.commitment;
    this.timeoutMs = config.solana.rpcTimeoutMs;
  }

  private signal(): AbortSignal {
    return AbortSignal.timeout(this.timeoutMs);
  }

  private async call<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      throw new RpcUnavailableError(operation, error);
    }
  }

  /**
   * Fetches raw account bytes (RPC failures -> RpcUnavailableError) and returns them only if the
   * account exists, is owned by `owner` and starts with `discriminator`. Anything else is "not
   * that kind of account" (null) — never a decode exception and never an RPC outage.
   */
  private async typedAccount(address: Address, owner: Address, discriminator: ReadonlyUint8Array | null, operation: string): Promise<EncodedAccount | null> {
    const account = await this.call(operation, () => fetchEncodedAccount(this.rpc, address, { commitment: this.commitment, abortSignal: this.signal() }));
    if (!account.exists || account.programAddress !== owner) return null;
    if (discriminator !== null) {
      if (account.data.length < discriminator.length) return null;
      for (let i = 0; i < discriminator.length; i += 1) {
        if (account.data[i] !== discriminator[i]) return null;
      }
    }
    return account;
  }

  public async getVault(vault: Address): Promise<VaultState | null> {
    const account = await this.typedAccount(vault, this.programAddress, VAULT_DISCRIMINATOR, "getVault");
    if (account === null) return null;
    try {
      return toVaultState(vault, decodeVault(account).data);
    } catch {
      return null;
    }
  }

  public async getPolicy(policy: Address): Promise<PolicyState | null> {
    const account = await this.typedAccount(policy, this.programAddress, AGENT_POLICY_DISCRIMINATOR, "getPolicy");
    if (account === null) return null;
    try {
      return toPolicyState(policy, decodeAgentPolicy(account).data);
    } catch {
      return null;
    }
  }

  public async getReceipt(receipt: Address): Promise<PaymentReceipt | null> {
    const account = await this.call("getReceipt", () =>
      fetchEncodedAccount(this.rpc, receipt, { commitment: this.commitment, abortSignal: this.signal() }),
    );
    if (!account.exists) return null;
    return decodePaymentReceipt(account, this.programAddress);
  }

  /** Token balance and authority of a classic SPL token account, or null if it is not one. */
  public async getTokenAccount(tokenAccount: Address): Promise<{ amount: bigint; owner: Address; mint: Address } | null> {
    const account = await this.typedAccount(tokenAccount, TOKEN_PROGRAM_ADDRESS, null, "getTokenAccount");
    // 165 bytes = SPL token account (mints are 82 bytes and multisigs 355 under the same owner).
    if (account === null || account.data.length !== 165) return null;
    try {
      const { data } = decodeToken(account);
      return { amount: data.amount, owner: data.owner, mint: data.mint };
    } catch {
      return null;
    }
  }

  /** Cluster time from the Clock sysvar — the same clock the program uses. */
  public async getClockUnixTimestamp(): Promise<bigint> {
    const clock = await this.call("getClock", () => fetchSysvarClock(this.rpc, { commitment: this.commitment, abortSignal: this.signal() }));
    return clock.unixTimestamp;
  }

  public async getAllowance(policy: PolicyState, vault: VaultState): Promise<Allowance> {
    return computeAllowance(policy, vault.status, await this.getClockUnixTimestamp());
  }

  public async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: bigint }> {
    const { value } = await this.call("getLatestBlockhash", () =>
      this.rpc.getLatestBlockhash({ commitment: this.commitment }).send({ abortSignal: this.signal() }),
    );
    return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
  }

  public async getBlockHeight(): Promise<bigint> {
    return this.call("getBlockHeight", () => this.rpc.getBlockHeight({ commitment: this.commitment }).send({ abortSignal: this.signal() }));
  }

  /**
   * Finalized block height. A transaction is declared EXPIRED only when the FINALIZED height is
   * beyond its lastValidBlockHeight: then no fork can still include it (D-027).
   */
  public async getFinalizedBlockHeight(): Promise<bigint> {
    return this.call("getBlockHeight", () => this.rpc.getBlockHeight({ commitment: "finalized" }).send({ abortSignal: this.signal() }));
  }

  /** Classic SPL mint (82 bytes, owned by the token program), or null. */
  public async getMint(mint: Address): Promise<{ decimals: number; supply: bigint } | null> {
    const account = await this.typedAccount(mint, TOKEN_PROGRAM_ADDRESS, null, "getMint");
    if (account === null || account.data.length !== 82) return null;
    try {
      const { data } = decodeMint(account);
      return data.isInitialized ? { decimals: data.decimals, supply: data.supply } : null;
    } catch {
      return null;
    }
  }

  public async associatedTokenAddress(owner: Address, mint: Address): Promise<Address> {
    const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
    return ata;
  }

  /** Recent signatures that touched `address` (newest first). */
  public async getSignaturesForAddress(target: Address, limit = 10) {
    return this.call("getSignaturesForAddress", () =>
      this.rpc.getSignaturesForAddress(target, { limit, commitment: this.commitment }).send({ abortSignal: this.signal() }),
    );
  }

  /** One page of signatures (newest first) strictly between `until` (exclusive) and `before`. */
  public async getSignaturesPage(target: Address, options: { limit: number; before?: string | undefined; until?: string | undefined }) {
    return this.call("getSignaturesForAddress", () =>
      this.rpc
        .getSignaturesForAddress(target, {
          limit: options.limit,
          commitment: this.commitment,
          ...(options.before === undefined ? {} : { before: options.before as Signature }),
          ...(options.until === undefined ? {} : { until: options.until as Signature }),
        })
        .send({ abortSignal: this.signal() }),
    );
  }

  /**
   * A landed transaction's top-level instructions with resolved account addresses (legacy and v0
   * incl. loaded lookup-table addresses), its slot, block time and error. null if not (yet)
   * available at the configured commitment.
   */
  public async getTransactionInstructions(sig: string): Promise<{
    slot: bigint;
    blockTime: bigint | null;
    err: unknown;
    instructions: { programAddress: string; accounts: string[]; dataBase58: string }[];
  } | null> {
    const tx = await this.call("getTransaction", () =>
      this.rpc.getTransaction(sig as Signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: this.commitment }).send({ abortSignal: this.signal() }),
    );
    if (tx === null) return null;
    const message = tx.transaction.message;
    const loaded = tx.meta?.loadedAddresses;
    const keys: string[] = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
    return {
      slot: tx.slot,
      blockTime: tx.blockTime,
      err: tx.meta?.err ?? null,
      instructions: message.instructions.map((ix) => ({
        programAddress: keys[ix.programIdIndex] ?? "",
        accounts: ix.accounts.map((index) => keys[index] ?? ""),
        dataBase58: ix.data,
      })),
    };
  }

  /** Batched account reads (one RPC call; no N+1). Missing accounts are null. */
  public async getVaultsAndPolicies(vaultAddresses: Address[], policyAddresses: Address[]): Promise<{ vaults: Map<string, VaultState>; policies: Map<string, PolicyState> }> {
    const all = [...vaultAddresses, ...policyAddresses];
    const vaultsOut = new Map<string, VaultState>();
    const policiesOut = new Map<string, PolicyState>();
    for (let offset = 0; offset < all.length; offset += 100) {
      const chunk = all.slice(offset, offset + 100);
      const accounts = await this.call("getMultipleAccounts", () => fetchEncodedAccounts(this.rpc, chunk, { commitment: this.commitment, abortSignal: this.signal() }));
      for (const account of accounts) {
        if (!account.exists || account.programAddress !== this.programAddress) continue;
        try {
          if (startsWith(account.data, VAULT_DISCRIMINATOR)) vaultsOut.set(account.address, toVaultState(account.address, decodeVault(account).data));
          else if (startsWith(account.data, AGENT_POLICY_DISCRIMINATOR)) policiesOut.set(account.address, toPolicyState(account.address, decodeAgentPolicy(account).data));
        } catch {
          // Not decodable as the expected type: treated as missing.
        }
      }
    }
    return { vaults: vaultsOut, policies: policiesOut };
  }

  /** Batched classic SPL token balances. */
  public async getTokenBalances(tokenAccounts: Address[]): Promise<Map<string, { amount: bigint; mint: Address }>> {
    const out = new Map<string, { amount: bigint; mint: Address }>();
    for (let offset = 0; offset < tokenAccounts.length; offset += 100) {
      const chunk = tokenAccounts.slice(offset, offset + 100);
      const accounts = await this.call("getMultipleAccounts", () => fetchEncodedAccounts(this.rpc, chunk, { commitment: this.commitment, abortSignal: this.signal() }));
      for (const account of accounts) {
        if (!account.exists || account.programAddress !== TOKEN_PROGRAM_ADDRESS || account.data.length !== 165) continue;
        try {
          const { data } = decodeToken(account);
          out.set(account.address, { amount: data.amount, mint: data.mint });
        } catch {
          // ignore malformed
        }
      }
    }
    return out;
  }

  public async getSlot(): Promise<bigint> {
    return this.call("getSlot", () => this.rpc.getSlot({ commitment: this.commitment }).send({ abortSignal: this.signal() }));
  }

  /** Simulation is advisory only (spec §3.3): the program re-checks everything at execution. */
  public async simulate(wire: Base64EncodedWireTransaction, options: { sigVerify?: boolean } = {}) {
    const { value } = await this.call("simulateTransaction", () =>
      this.rpc
        .simulateTransaction(wire, { encoding: "base64", commitment: this.commitment, sigVerify: options.sigVerify ?? true, replaceRecentBlockhash: false })
        .send({ abortSignal: this.signal() }),
    );
    return value;
  }

  /** Broadcasts without RPC-side retries (`maxRetries: 0`): retry policy is owned by Fuse. */
  public async sendRaw(wire: Base64EncodedWireTransaction): Promise<Signature> {
    return this.call("sendTransaction", () =>
      this.rpc
        .sendTransaction(wire, { encoding: "base64", skipPreflight: true, maxRetries: 0n, preflightCommitment: this.commitment })
        .send({ abortSignal: this.signal() }),
    );
  }

  public async getSignatureStatus(signature: Signature) {
    const { value } = await this.call("getSignatureStatuses", () =>
      this.rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send({ abortSignal: this.signal() }),
    );
    return value[0] ?? null;
  }
}
