import { and, eq, isNull } from "drizzle-orm";
import { address } from "@solana/kit";
import type { Database } from "../../db/client.js";
import { agentApiKeys, policies, vaults } from "../../db/schema.js";
import type { FuseChain } from "../../blockchain/chain.js";
import { RpcUnavailableError } from "../../blockchain/chain.js";
import type { Clock } from "../../shared/clock.js";
import { recordAudit } from "../audit/service.js";
import type { UserPrincipal } from "../auth/principal.js";
import type { AgentService } from "../agents/service.js";
import type { ApiKeyService } from "../api-keys/service.js";
import type { AdminTransactionView } from "../onchain/admin-transactions.js";
import type { VaultService } from "../onchain/vaults.js";

export interface EmergencyStopInput {
  /** On-chain containment to PREPARE for each of the agent's delegations. */
  onchainAction: "pause" | "revoke" | "none";
  /** Also revoke every active API key (permanent) in addition to disabling the agent. */
  revokeApiKeys: boolean;
}

/**
 * Emergency stop for one agent (spec §4.5). Two layers, never conflated:
 *
 * 1. BACKEND credential suspension — effective immediately when this call returns: the agent
 *    is disabled (all its API keys stop authenticating) and optionally its keys are revoked.
 *    This does NOT change on-chain authority: a holder of the agent's signer key can still
 *    submit payments directly within the on-chain policy.
 * 2. ON-CHAIN suspension — only PREPARED here. Each pause/revoke is an owner-authorized
 *    transaction that takes effect only when the vault owner's wallet signs it and Fuse
 *    observes it confirmed (admin transaction state `confirmed`, `effective: true`).
 *
 * Fuse never signs on-chain transactions itself and never pauses or revokes automatically.
 * No guardian key exists (deferred; see docs/SECURITY_ENGINE.md §8).
 */
export class EmergencyService {
  public constructor(
    private readonly db: Database,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly agents: AgentService,
    private readonly apiKeys: ApiKeyService,
    private readonly vaultService: VaultService,
  ) {}

  public async stopAgent(actor: UserPrincipal, agentId: string, input: EmergencyStopInput, requestId: string) {
    // Authorization: agents:disable (owner or operator) via AgentService.update; 404 for non-members.
    const agent = await this.agents.update(actor, agentId, { status: "disabled" }, requestId);

    let revokedKeys = 0;
    if (input.revokeApiKeys) {
      const keys = await this.db.select().from(agentApiKeys).where(and(eq(agentApiKeys.agentId, agent.id), isNull(agentApiKeys.revokedAt)));
      for (const key of keys) {
        await this.apiKeys.revoke(actor, agent.id, key.id, requestId);
        revokedKeys += 1;
      }
    }

    const onchain: { policyId: string; vaultId: string; vaultLabel: string; action: "pause" | "revoke"; liveStatus: string | null; skipped: string | null; adminTransaction: AdminTransactionView | null; effective: false }[] = [];
    const warnings: string[] = [];
    if (input.onchainAction !== "none") {
      const rows = await this.db
        .select({ policy: policies, vault: vaults })
        .from(policies)
        .innerJoin(vaults, eq(vaults.id, policies.vaultId))
        .where(and(eq(policies.agentId, agent.id), eq(policies.organizationId, agent.organizationId), eq(policies.onchainState, "active")));
      let live: Awaited<ReturnType<FuseChain["getVaultsAndPolicies"]>>["policies"] | null = null;
      try {
        live = (await this.chain.getVaultsAndPolicies([], rows.map((row) => address(row.policy.address)))).policies;
      } catch (error) {
        if (!(error instanceof RpcUnavailableError)) throw error;
        warnings.push("Solana RPC unavailable: on-chain transactions were not prepared. Backend suspension is in effect; retry the on-chain step.");
      }
      if (live !== null) {
        for (const { policy, vault } of rows) {
          const status = live.get(policy.address)?.status ?? null;
          const base = { policyId: policy.id, vaultId: vault.id, vaultLabel: vault.label, action: input.onchainAction, liveStatus: status, effective: false as const };
          if (status === null) {
            onchain.push({ ...base, skipped: "policy account not found on-chain", adminTransaction: null });
          } else if (status === "revoked") {
            onchain.push({ ...base, skipped: "already revoked on-chain (terminal)", adminTransaction: null });
          } else if (status === "paused" && input.onchainAction === "pause") {
            onchain.push({ ...base, skipped: "already paused on-chain", adminTransaction: null });
          } else {
            const adminTransaction = await this.vaultService.preparePolicyStatus(actor, policy.id, input.onchainAction, requestId);
            onchain.push({ ...base, skipped: null, adminTransaction });
          }
        }
      }
    }

    await recordAudit(this.db, {
      organizationId: agent.organizationId,
      actor: { type: "user", id: actor.userId },
      action: "emergency.agent_stop",
      outcome: "success",
      resourceType: "agent",
      resourceId: agent.id,
      requestId,
      metadata: { onchainAction: input.onchainAction, revokedKeys, prepared: onchain.filter((entry) => entry.adminTransaction !== null).map((entry) => entry.adminTransaction?.id), at: this.clock.now().toISOString() },
    });

    return {
      agentId: agent.id,
      backend: {
        agentStatus: agent.status,
        apiKeysRevoked: revokedKeys,
        effective: true as const,
        scope: "Fuse API access only",
        note: "API access is suspended now. This does NOT revoke on-chain authority: the agent's signer key can still pay directly within its on-chain policy until an on-chain pause/revoke is confirmed.",
      },
      onchain: onchain.map((entry) => ({
        ...entry,
        note:
          entry.adminTransaction === null
            ? entry.skipped
            : "PREPARED, NOT YET EFFECTIVE: the vault owner's wallet must sign this transaction; it is effective only once its admin transaction reports `effective: true`.",
      })),
      warnings,
    };
  }
}
