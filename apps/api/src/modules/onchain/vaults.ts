import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { type Address, address } from "@solana/kit";
import { NO_EXPIRY } from "@fuse/program-client";
import { formatBaseUnits, U64_MAX } from "@fuse/shared";
import type { AppConfig } from "../../config/env.js";
import type { Database } from "../../db/client.js";
import { agents, type Policy, policies, userWallets, type Vault, vaults } from "../../db/schema.js";
import { type Allowance } from "../../blockchain/allowance.js";
import { type FuseChain, type PolicyState, RpcUnavailableError, type VaultState } from "../../blockchain/chain.js";
import {
  type AgentAction,
  buildAgentStatus,
  buildCreateVault,
  buildDelegateAgent,
  buildDeposit,
  buildUpdatePolicy,
  buildVaultStatus,
  buildWithdraw,
  type PolicyConfig,
} from "../../blockchain/instructions.js";
import type { Clock } from "../../shared/clock.js";
import { AppError, notFound, PG_UNIQUE_VIOLATION, pgCode, pgConstraint } from "../../shared/errors.js";
import { recordAudit } from "../audit/service.js";
import type { AgentPrincipal, UserPrincipal } from "../auth/principal.js";
import type { Permission } from "../organizations/permissions.js";
import { requireOrganizationPermission } from "../organizations/service.js";
import { type AdminTransactionService, type AdminTransactionView } from "./admin-transactions.js";

export interface PolicyConfigInput {
  maxPerPayment: bigint;
  dailyLimit: bigint;
  lifetimeLimit: bigint;
  validFrom?: bigint | undefined;
  validUntil?: bigint | null | undefined;
  recipientMode: "allowlist" | "unrestricted";
  allowlist: string[];
}

export interface LivePolicy {
  policy: Policy;
  onChain: PolicyState | null;
  allowance: Allowance | null;
  chainAvailable: boolean;
}

/**
 * Vault and delegation administration. Every privileged operation PREPARES a transaction for the
 * vault owner's wallet; nothing here mutates on-chain permissions directly, and database state that
 * mirrors the chain is updated only after observed confirmation (AdminTransactionService).
 * Reads of balances, statuses and allowances always go to the chain (cache is never authoritative).
 */
export class VaultService {
  private readonly programAddress: Address;

  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly admin: AdminTransactionService,
  ) {
    this.programAddress = address(config.solana.programId);
  }

  // ------------------------------------------------------------------ vaults

  public async prepareCreate(
    actor: UserPrincipal,
    input: { organizationId: string; label: string; mint: string; ownerWallet: string },
    requestId: string,
  ): Promise<{ vault: Vault; adminTransaction: AdminTransactionView }> {
    await requireOrganizationPermission(this.db, actor.userId, input.organizationId, "vaults:create");
    // The owner wallet must be one the caller has proven to control (wallet challenge).
    const [wallet] = await this.db
      .select()
      .from(userWallets)
      .where(and(eq(userWallets.userId, actor.userId), eq(userWallets.address, input.ownerWallet)));
    if (wallet === undefined) {
      throw new AppError("FORBIDDEN", "ownerWallet must be one of your verified wallets");
    }
    const mint = await this.chainRead(() => this.chain.getMint(address(input.mint)));
    if (mint === null) {
      throw new AppError("CHAIN_ACCOUNT_INVALID", "mint is not an initialized classic SPL Token mint");
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const vaultIndex = randomBytes(8).readBigUInt64LE() % U64_MAX;
      const built = await buildCreateVault({ owner: address(input.ownerWallet), mint: address(input.mint), vaultId: vaultIndex, programAddress: this.programAddress });
      try {
        return await this.db.transaction(async (tx) => {
          const [vault] = await tx
            .insert(vaults)
            .values({
              organizationId: input.organizationId,
              cluster: this.config.solana.cluster,
              programId: this.programAddress,
              address: built.vault,
              ownerWallet: input.ownerWallet,
              vaultIndex: vaultIndex.toString(),
              mint: input.mint,
              tokenAccount: built.vaultToken,
              label: input.label,
              createdByUserId: actor.userId,
            })
            .returning();
          if (vault === undefined) throw new Error("vault insert returned no row");
          const adminTransaction = await this.admin.prepare(tx, {
            actor,
            organizationId: input.organizationId,
            vaultId: vault.id,
            kind: "create_vault",
            signer: input.ownerWallet,
            instructions: [built.instruction],
            parameters: { mint: input.mint, vaultIndex: vaultIndex.toString(), mintDecimals: mint.decimals },
            requestId,
          });
          await recordAudit(tx, {
            organizationId: input.organizationId,
            actor: { type: "user", id: actor.userId },
            action: "vault.creation_prepared",
            resourceType: "vault",
            resourceId: vault.id,
            requestId,
            metadata: { address: built.vault, mint: input.mint, ownerWallet: input.ownerWallet },
          });
          return { vault, adminTransaction };
        });
      } catch (error) {
        if (pgCode(error) === PG_UNIQUE_VIOLATION && attempt < 2 && pgConstraint(error)?.startsWith("vaults_") === true) continue;
        throw error;
      }
    }
    throw new Error("unreachable: vault index generation exhausted retries");
  }

  public async list(actor: UserPrincipal, organizationId: string): Promise<Vault[]> {
    await requireOrganizationPermission(this.db, actor.userId, organizationId, "vaults:read");
    return this.db.select().from(vaults).where(eq(vaults.organizationId, organizationId)).orderBy(desc(vaults.createdAt));
  }

  public async getLive(actor: UserPrincipal, vaultId: string): Promise<{ vault: Vault; onChain: VaultState | null; balance: bigint | null; chainAvailable: boolean }> {
    const vault = await this.loadVault(actor, vaultId, "vaults:read");
    try {
      const onChain = await this.chain.getVault(address(vault.address));
      const token = onChain === null ? null : await this.chain.getTokenAccount(onChain.tokenAccount);
      return { vault, onChain, balance: token?.amount ?? null, chainAvailable: true };
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      return { vault, onChain: null, balance: null, chainAvailable: false };
    }
  }

  public async balance(actor: UserPrincipal, vaultId: string): Promise<{ vault: Vault; amount: bigint; slot: bigint }> {
    const vault = await this.loadVault(actor, vaultId, "vaults:read");
    const slot = await this.chainRead(() => this.chain.getSlot());
    const token = await this.chainRead(() => this.chain.getTokenAccount(address(vault.tokenAccount)));
    if (token === null) throw new AppError("VAULT_NOT_ACTIVE", "The vault token account does not exist on-chain (creation not confirmed)");
    return { vault, amount: token.amount, slot };
  }

  public async prepareDeposit(actor: UserPrincipal, vaultId: string, input: { amount: bigint; sourceTokenAccount?: string | undefined }, requestId: string): Promise<AdminTransactionView> {
    const vault = await this.loadActiveVault(actor, vaultId, "vaults:manage");
    const source = input.sourceTokenAccount === undefined ? await this.chain.associatedTokenAddress(address(vault.ownerWallet), address(vault.mint)) : address(input.sourceTokenAccount);
    const token = await this.chainRead(() => this.chain.getTokenAccount(source));
    if (token?.mint !== vault.mint || token.owner !== vault.ownerWallet) {
      throw new AppError("CHAIN_ACCOUNT_INVALID", "source must be an existing token account of the vault mint owned by the vault owner wallet");
    }
    const instruction = buildDeposit({ depositor: address(vault.ownerWallet), vault: address(vault.address), vaultToken: address(vault.tokenAccount), mint: address(vault.mint), source, amount: input.amount, programAddress: this.programAddress });
    return this.prepareAdmin(actor, vault, null, "deposit", [instruction], { amount: formatBaseUnits(input.amount), source }, requestId);
  }

  public async prepareWithdraw(
    actor: UserPrincipal,
    vaultId: string,
    input: { amount: bigint; destination?: string | undefined; destinationTokenAccount?: string | undefined },
    requestId: string,
  ): Promise<AdminTransactionView> {
    const vault = await this.loadActiveVault(actor, vaultId, "vaults:manage");
    const destination =
      input.destinationTokenAccount !== undefined
        ? address(input.destinationTokenAccount)
        : await this.chain.associatedTokenAddress(address(input.destination ?? vault.ownerWallet), address(vault.mint));
    const token = await this.chainRead(() => this.chain.getTokenAccount(destination));
    if (token?.mint !== vault.mint) {
      throw new AppError("CHAIN_ACCOUNT_INVALID", "destination must be an existing token account of the vault mint");
    }
    const balance = await this.chainRead(() => this.chain.getTokenAccount(address(vault.tokenAccount)));
    if (balance === null || input.amount > balance.amount) {
      throw new AppError("VALIDATION_ERROR", "amount exceeds the vault's on-chain balance", [{ path: "body.amount", message: "exceeds vault balance" }]);
    }
    const instruction = buildWithdraw({ owner: address(vault.ownerWallet), vault: address(vault.address), vaultToken: address(vault.tokenAccount), mint: address(vault.mint), destination, amount: input.amount, programAddress: this.programAddress });
    return this.prepareAdmin(actor, vault, null, "withdraw", [instruction], { amount: formatBaseUnits(input.amount), destination }, requestId);
  }

  public async prepareVaultStatus(actor: UserPrincipal, vaultId: string, action: "pause" | "resume", requestId: string): Promise<AdminTransactionView> {
    // Pausing is containment (operators may prepare it); resuming restores capability (owner only).
    const vault = await this.loadActiveVault(actor, vaultId, action === "pause" ? "vaults:contain" : "vaults:manage");
    const instruction = buildVaultStatus({ action, owner: address(vault.ownerWallet), vault: address(vault.address), programAddress: this.programAddress });
    return this.prepareAdmin(actor, vault, null, action === "pause" ? "pause_vault" : "resume_vault", [instruction], {}, requestId);
  }

  // ------------------------------------------------------------------ policies

  public async prepareDelegate(
    actor: UserPrincipal,
    vaultId: string,
    input: { agentId: string } & PolicyConfigInput,
    requestId: string,
  ): Promise<{ policy: Policy; adminTransaction: AdminTransactionView }> {
    const vault = await this.loadActiveVault(actor, vaultId, "vaults:manage");
    const [agent] = await this.db.select().from(agents).where(and(eq(agents.id, input.agentId), eq(agents.organizationId, vault.organizationId)));
    if (agent === undefined) throw notFound("Agent");
    if (agent.publicKey === null) {
      throw new AppError("AGENT_SIGNER_NOT_BOUND", "The agent has no verified signer key; complete signer-key association first");
    }
    if (agent.publicKey === vault.ownerWallet) {
      throw new AppError("VALIDATION_ERROR", "An agent signer must never be the vault owner wallet");
    }
    const config = this.toConfig(input);
    const built = await buildDelegateAgent({ owner: address(vault.ownerWallet), vault: address(vault.address), agent: address(agent.publicKey), config, programAddress: this.programAddress });
    const existing = await this.chainRead(() => this.chain.getPolicy(built.policy));
    if (existing !== null) {
      throw new AppError(
        "CONFLICT",
        existing.status === "revoked"
          ? "This agent signer was revoked on this vault (terminal); rotate to a new signer key to re-authorize"
          : "This agent signer is already delegated on this vault; update its policy instead",
      );
    }
    const signer = agent.publicKey;
    return this.db.transaction(async (tx) => {
      let [policy] = await tx
        .insert(policies)
        .values({ organizationId: vault.organizationId, vaultId: vault.id, agentId: agent.id, address: built.policy, agentSigner: signer, createdByUserId: actor.userId })
        .onConflictDoNothing({ target: [policies.vaultId, policies.agentSigner] })
        .returning();
      if (policy === undefined) {
        // A reference exists from an earlier, never-confirmed attempt (the chain shows no policy):
        // reset it to pending so this attempt's confirmation can activate it.
        [policy] = await tx
          .update(policies)
          .set({ onchainState: "pending" })
          .where(and(eq(policies.vaultId, vault.id), eq(policies.agentSigner, signer)))
          .returning();
      }
      if (policy === undefined) throw new Error("policy reference missing");
      const adminTransaction = await this.admin.prepare(tx, {
        actor,
        organizationId: vault.organizationId,
        vaultId: vault.id,
        policyId: policy.id,
        kind: "delegate_agent",
        signer: vault.ownerWallet,
        instructions: [built.instruction],
        parameters: { agentId: agent.id, agentSigner: agent.publicKey, ...serializeConfig(config) },
        requestId,
      });
      return { policy, adminTransaction };
    });
  }

  public async prepareUpdate(actor: UserPrincipal, policyId: string, input: PolicyConfigInput, requestId: string): Promise<AdminTransactionView> {
    const { policy, vault } = await this.loadPolicy(actor, policyId, "vaults:manage");
    const config = this.toConfig(input);
    const instruction = buildUpdatePolicy({ owner: address(vault.ownerWallet), vault: address(vault.address), policy: address(policy.address), config, programAddress: this.programAddress });
    return this.prepareAdmin(actor, vault, policy.id, "update_policy", [instruction], serializeConfig(config), requestId);
  }

  public async preparePolicyStatus(actor: UserPrincipal, policyId: string, action: AgentAction, requestId: string): Promise<AdminTransactionView> {
    // Pause and revoke contain an agent (operators may prepare); resume restores (owner only).
    const { policy, vault } = await this.loadPolicy(actor, policyId, action === "resume" ? "vaults:manage" : "vaults:contain");
    const instruction = buildAgentStatus({ action, owner: address(vault.ownerWallet), vault: address(vault.address), policy: address(policy.address), programAddress: this.programAddress });
    const kind = action === "pause" ? "pause_agent" : action === "resume" ? "resume_agent" : "revoke_agent";
    return this.prepareAdmin(actor, vault, policy.id, kind, [instruction], {}, requestId);
  }

  public async listPolicies(actor: UserPrincipal, vaultId: string): Promise<LivePolicy[]> {
    const vault = await this.loadVault(actor, vaultId, "vaults:read");
    const rows = await this.db.select().from(policies).where(eq(policies.vaultId, vault.id)).orderBy(desc(policies.createdAt));
    return Promise.all(rows.map((row) => this.live(row, vault)));
  }

  public async getPolicy(actor: UserPrincipal, policyId: string): Promise<LivePolicy & { vault: Vault }> {
    const { policy, vault } = await this.loadPolicy(actor, policyId, "vaults:read");
    return { ...(await this.live(policy, vault)), vault };
  }

  /** Agent-facing: the calling agent's own delegations with live allowance. */
  public async agentPolicies(principal: AgentPrincipal): Promise<(LivePolicy & { vault: Vault })[]> {
    const rows = await this.db
      .select({ policy: policies, vault: vaults })
      .from(policies)
      .innerJoin(vaults, eq(vaults.id, policies.vaultId))
      .where(and(eq(policies.agentId, principal.agentId), eq(policies.organizationId, principal.organizationId)))
      .orderBy(desc(policies.createdAt));
    return Promise.all(rows.map(async (row) => ({ ...(await this.live(row.policy, row.vault)), vault: row.vault })));
  }

  // ------------------------------------------------------------------ internals

  private async live(policy: Policy, vault: Vault): Promise<LivePolicy> {
    try {
      const [onChain, vaultState] = await Promise.all([this.chain.getPolicy(address(policy.address)), this.chain.getVault(address(vault.address))]);
      const allowance = onChain === null || vaultState === null ? null : await this.chain.getAllowance(onChain, vaultState);
      return { policy, onChain, allowance, chainAvailable: true };
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      return { policy, onChain: null, allowance: null, chainAvailable: false };
    }
  }

  private toConfig(input: PolicyConfigInput): PolicyConfig {
    const validFrom = input.validFrom ?? BigInt(Math.floor(this.clock.now().getTime() / 1000)) - 60n;
    const validUntil = input.validUntil ?? NO_EXPIRY;
    const errors: { path: string; message: string }[] = [];
    if (input.maxPerPayment <= 0n || input.dailyLimit <= 0n || input.lifetimeLimit <= 0n) errors.push({ path: "body", message: "limits must be greater than zero" });
    if (input.maxPerPayment > input.dailyLimit || input.dailyLimit > input.lifetimeLimit) errors.push({ path: "body", message: "require maxPerPayment <= dailyLimit <= lifetimeLimit" });
    if (validFrom >= validUntil) errors.push({ path: "body.validUntil", message: "validUntil must be after validFrom" });
    if (input.recipientMode === "allowlist" && input.allowlist.length === 0) errors.push({ path: "body.allowlist", message: "allowlist mode requires at least one recipient" });
    if (input.recipientMode === "unrestricted" && input.allowlist.length > 0) errors.push({ path: "body.allowlist", message: "unrestricted mode must not list recipients" });
    if (new Set(input.allowlist).size !== input.allowlist.length) errors.push({ path: "body.allowlist", message: "duplicate recipients" });
    if (errors.length > 0) throw new AppError("VALIDATION_ERROR", "Invalid policy configuration", errors);
    return {
      maxPerPayment: input.maxPerPayment,
      dailyLimit: input.dailyLimit,
      lifetimeLimit: input.lifetimeLimit,
      validFrom,
      validUntil,
      recipientMode: input.recipientMode,
      allowlist: input.allowlist.map((entry) => address(entry)),
    };
  }

  private async prepareAdmin(
    actor: UserPrincipal,
    vault: Vault,
    policyId: string | null,
    kind: Parameters<AdminTransactionService["prepare"]>[1]["kind"],
    instructions: Parameters<AdminTransactionService["prepare"]>[1]["instructions"],
    parameters: Record<string, unknown>,
    requestId: string,
  ): Promise<AdminTransactionView> {
    return this.db.transaction((tx) =>
      this.admin.prepare(tx, { actor, organizationId: vault.organizationId, vaultId: vault.id, policyId, kind, signer: vault.ownerWallet, instructions, parameters, requestId }),
    );
  }

  private async loadVault(actor: UserPrincipal, vaultId: string, permission: Permission): Promise<Vault> {
    const [vault] = await this.db.select().from(vaults).where(eq(vaults.id, vaultId));
    if (vault === undefined) throw notFound("Vault");
    await requireOrganizationPermission(this.db, actor.userId, vault.organizationId, permission, { resource: "Vault" });
    return vault;
  }

  private async loadActiveVault(actor: UserPrincipal, vaultId: string, permission: Permission): Promise<Vault> {
    const vault = await this.loadVault(actor, vaultId, permission);
    if (vault.onchainState !== "active") {
      throw new AppError("VAULT_NOT_ACTIVE", `Vault creation is ${vault.onchainState}; wait for on-chain confirmation`);
    }
    return vault;
  }

  private async loadPolicy(actor: UserPrincipal, policyId: string, permission: Permission): Promise<{ policy: Policy; vault: Vault }> {
    const [row] = await this.db.select({ policy: policies, vault: vaults }).from(policies).innerJoin(vaults, eq(vaults.id, policies.vaultId)).where(eq(policies.id, policyId));
    if (row === undefined) throw notFound("Policy");
    await requireOrganizationPermission(this.db, actor.userId, row.policy.organizationId, permission, { resource: "Policy" });
    if (row.vault.onchainState !== "active") throw new AppError("VAULT_NOT_ACTIVE", "Vault creation is not confirmed");
    return row;
  }

  private async chainRead<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RpcUnavailableError) throw new AppError("CHAIN_UNAVAILABLE", "The Solana RPC is unavailable");
      throw error;
    }
  }
}

export function serializeConfig(config: PolicyConfig): Record<string, unknown> {
  return {
    maxPerPayment: formatBaseUnits(config.maxPerPayment),
    dailyLimit: formatBaseUnits(config.dailyLimit),
    lifetimeLimit: formatBaseUnits(config.lifetimeLimit),
    validFrom: config.validFrom.toString(),
    validUntil: config.validUntil.toString(),
    recipientMode: config.recipientMode,
    allowlist: config.allowlist,
  };
}
