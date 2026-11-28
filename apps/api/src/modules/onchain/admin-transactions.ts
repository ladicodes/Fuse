import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { address, type Instruction, signature as toSignature } from "@solana/kit";
import type { Database, DbExecutor } from "../../db/client.js";
import { type AdminTransaction, adminTransactions, policies, policySnapshots, vaults } from "../../db/schema.js";
import { type FuseChain, type PolicyState, RpcUnavailableError } from "../../blockchain/chain.js";
import { acceptSignature, prepareMessage } from "../../blockchain/messages.js";
import { extractCustomError, mapProgramError } from "../../blockchain/program-errors.js";
import type { Clock } from "../../shared/clock.js";
import { AppError, notFound } from "../../shared/errors.js";
import { recordAudit } from "../audit/service.js";
import type { UserPrincipal } from "../auth/principal.js";
import type { Permission } from "../organizations/permissions.js";
import { requireOrganizationPermission } from "../organizations/service.js";

export type AdminKind = AdminTransaction["kind"];

const COMMITMENT_RANK = { processed: 0, confirmed: 1, finalized: 2 } as const;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export interface AdminTransactionView {
  id: string;
  kind: AdminKind;
  state: AdminTransaction["state"];
  vaultId: string;
  policyId: string | null;
  signer: string;
  messageBase64: string;
  /** Unsigned wire transaction for wallets that sign whole transactions (signTransaction). */
  transactionBase64: string | null;
  lastValidBlockHeight: string;
  signature: string | null;
  confirmedSlot: string | null;
  effective: boolean;
  error: Record<string, unknown> | null;
  parameters: Record<string, unknown>;
  createdAt: string;
  submittedAt: string | null;
  resolvedAt: string | null;
}

export function adminTransactionView(tx: AdminTransaction, unsignedTransactionBase64: string | null = null): AdminTransactionView {
  return {
    id: tx.id,
    kind: tx.kind,
    state: tx.state,
    vaultId: tx.vaultId,
    policyId: tx.policyId,
    signer: tx.signerWallet,
    messageBase64: tx.messageBase64,
    transactionBase64: unsignedTransactionBase64,
    lastValidBlockHeight: tx.lastValidBlockHeight.toString(),
    signature: tx.signature,
    confirmedSlot: tx.confirmedSlot === null ? null : tx.confirmedSlot.toString(),
    // An owner operation is reported EFFECTIVE only after confirmation was observed on-chain.
    effective: tx.state === "confirmed",
    error: tx.error,
    parameters: tx.parameters,
    createdAt: tx.createdAt.toISOString(),
    submittedAt: tx.submittedAt?.toISOString() ?? null,
    resolvedAt: tx.resolvedAt?.toISOString() ?? null,
  };
}

/**
 * Owner-authorized transactions: prepared by Fuse, signed by the vault owner's wallet, broadcast
 * and confirmed by Fuse. Fuse never signs for the owner; preparing a transaction changes nothing
 * on-chain, and database effects are applied only after on-chain confirmation is observed.
 */
export class AdminTransactionService {
  public constructor(
    private readonly db: Database,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly requiredCommitment: "confirmed" | "finalized",
  ) {}

  public async prepare(
    tx: DbExecutor,
    input: {
      actor: UserPrincipal;
      organizationId: string;
      vaultId: string;
      policyId?: string | null;
      kind: AdminKind;
      signer: string;
      instructions: Instruction[];
      parameters: Record<string, unknown>;
      requestId: string;
    },
  ): Promise<AdminTransactionView> {
    const blockhash = await this.requireChain(() => this.chain.getLatestBlockhash());
    const prepared = prepareMessage({
      feePayer: address(input.signer),
      instructions: input.instructions,
      blockhash: blockhash.blockhash,
      lastValidBlockHeight: blockhash.lastValidBlockHeight,
    });
    const [row] = await tx
      .insert(adminTransactions)
      .values({
        organizationId: input.organizationId,
        vaultId: input.vaultId,
        policyId: input.policyId ?? null,
        kind: input.kind,
        signerWallet: input.signer,
        messageBase64: prepared.messageBase64,
        messageHash: prepared.messageHash,
        blockhash: prepared.blockhash,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
        parameters: input.parameters,
        createdByUserId: input.actor.userId,
        createdAt: this.clock.now(),
      })
      .returning();
    if (row === undefined) throw new Error("admin transaction insert returned no row");
    await recordAudit(tx, {
      organizationId: input.organizationId,
      actor: { type: "user", id: input.actor.userId },
      action: "admin_transaction.prepared",
      resourceType: "admin_transaction",
      resourceId: row.id,
      requestId: input.requestId,
      metadata: { kind: input.kind, vaultId: input.vaultId, messageHash: prepared.messageHash },
    });
    return adminTransactionView(row, prepared.unsignedTransactionBase64);
  }

  public async get(actor: UserPrincipal, id: string, options: { refresh: boolean }): Promise<AdminTransactionView> {
    const tx = await this.loadAuthorized(actor, id, "vaults:read");
    if (options.refresh && (tx.state === "submitted" || tx.state === "unknown")) {
      await this.reconcile(id);
      return adminTransactionView(await this.load(id));
    }
    return adminTransactionView(tx);
  }

  /**
   * Accepts the owner's signature for the stored message. Persists the signature BEFORE
   * broadcasting; an RPC failure during broadcast yields `unknown`, which only reconciliation
   * resolves (never a blind retry with a new transaction).
   */
  public async submit(
    actor: UserPrincipal,
    id: string,
    body: { signature?: string | undefined; signedTransaction?: string | undefined },
    requestId: string,
  ): Promise<AdminTransactionView> {
    const tx = await this.loadAuthorized(actor, id, "vaults:read");
    if (tx.state !== "prepared") {
      if (tx.signature !== null) return adminTransactionView(tx); // idempotent re-submit
      throw new AppError("INVALID_STATE", `Admin transaction is ${tx.state}`);
    }
    const check = await acceptSignature({
      storedMessageBase64: tx.messageBase64,
      signer: address(tx.signerWallet),
      signature: body.signature,
      signedTransactionBase64: body.signedTransaction,
    });
    if (!check.ok) {
      await recordAudit(this.db, {
        organizationId: tx.organizationId,
        actor: { type: "user", id: actor.userId },
        action: "admin_transaction.signature_rejected",
        outcome: "failure",
        resourceType: "admin_transaction",
        resourceId: tx.id,
        requestId,
        metadata: { reason: check.reason },
      });
      throw new AppError(check.reason, check.detail);
    }
    const height = await this.requireChain(() => this.chain.getBlockHeight());
    if (height > tx.lastValidBlockHeight) {
      await this.db.update(adminTransactions).set({ state: "expired", resolvedAt: this.clock.now() }).where(and(eq(adminTransactions.id, id), eq(adminTransactions.state, "prepared")));
      throw new AppError("PREPARED_TRANSACTION_EXPIRED", "The prepared transaction expired before it was signed; prepare it again");
    }
    const now = this.clock.now();
    const claimed = await this.db
      .update(adminTransactions)
      .set({ state: "submitted", signature: check.signature, submittedAt: now, nextCheckAt: new Date(now.getTime() + 1000) })
      .where(and(eq(adminTransactions.id, id), eq(adminTransactions.state, "prepared")))
      .returning();
    if (claimed.length === 0) {
      return adminTransactionView(await this.load(id)); // a concurrent submit won
    }
    try {
      await this.chain.sendRaw(check.wireTransaction);
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      await this.db.update(adminTransactions).set({ state: "unknown" }).where(and(eq(adminTransactions.id, id), eq(adminTransactions.state, "submitted")));
    }
    await recordAudit(this.db, {
      organizationId: tx.organizationId,
      actor: { type: "user", id: actor.userId },
      action: "admin_transaction.submitted",
      resourceType: "admin_transaction",
      resourceId: tx.id,
      requestId,
      metadata: { kind: tx.kind, signature: check.signature },
    });
    return adminTransactionView(await this.load(id));
  }

  /** Reconciles one submitted/unknown admin transaction from observed chain state. */
  public async reconcile(id: string): Promise<void> {
    const tx = await this.load(id);
    if ((tx.state !== "submitted" && tx.state !== "unknown") || tx.signature === null) return;
    const now = this.clock.now();
    try {
      const status = await this.chain.getSignatureStatus(toSignature(tx.signature));
      if (status !== null && status.confirmationStatus !== null && COMMITMENT_RANK[status.confirmationStatus] >= COMMITMENT_RANK[this.requiredCommitment]) {
        if (status.err === null) {
          await this.resolve(tx, "confirmed", { slot: status.slot, error: null });
        } else {
          const custom = extractCustomError(status.err);
          const mapped = custom === null ? null : mapProgramError(custom.code);
          await this.resolve(tx, "failed", {
            slot: status.slot,
            error: { raw: jsonSafe(status.err), program: mapped === null ? null : { code: mapped.code, name: mapped.name, reason: mapped.reason } },
          });
        }
        return;
      }
      if (status === null) {
        const finalized = await this.chain.getFinalizedBlockHeight();
        if (finalized > tx.lastValidBlockHeight) {
          await this.resolve(tx, "expired", { slot: null, error: { reason: "blockhash expired before the transaction landed" } });
          return;
        }
        if (tx.state === "unknown") {
          // Re-broadcast the SAME signed bytes (cannot double-execute) and keep waiting.
          const rebuilt = await acceptSignature({ storedMessageBase64: tx.messageBase64, signer: address(tx.signerWallet), signature: tx.signature });
          if (rebuilt.ok) {
            await this.chain.sendRaw(rebuilt.wireTransaction);
            await this.db.update(adminTransactions).set({ state: "submitted" }).where(and(eq(adminTransactions.id, id), eq(adminTransactions.state, "unknown")));
          }
        }
      }
      await this.backoff(tx, now);
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      await this.backoff(tx, now);
    }
  }

  /** Claims due admin transactions for a worker (lease via next_check_at; SKIP LOCKED). */
  public async claimDue(limit: number, leaseMs: number): Promise<string[]> {
    const now = this.clock.now();
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: adminTransactions.id })
        .from(adminTransactions)
        .where(and(inArray(adminTransactions.state, ["submitted", "unknown"]), or(isNull(adminTransactions.nextCheckAt), lte(adminTransactions.nextCheckAt, now))))
        .limit(limit)
        .for("update", { skipLocked: true });
      const ids = rows.map((row) => row.id);
      if (ids.length > 0) {
        await tx.update(adminTransactions).set({ nextCheckAt: new Date(now.getTime() + leaseMs) }).where(inArray(adminTransactions.id, ids));
      }
      return ids;
    });
  }

  // ---------------------------------------------------------------- internals

  private async resolve(
    tx: AdminTransaction,
    state: "confirmed" | "failed" | "expired",
    outcome: { slot: bigint | null; error: Record<string, unknown> | null },
  ): Promise<void> {
    await this.db.transaction(async (db) => {
      const updated = await db
        .update(adminTransactions)
        .set({ state, confirmedSlot: outcome.slot, error: outcome.error, resolvedAt: this.clock.now() })
        .where(and(eq(adminTransactions.id, tx.id), inArray(adminTransactions.state, ["submitted", "unknown"])))
        .returning();
      const row = updated[0];
      if (row === undefined) return; // already resolved by a concurrent reconciler
      await this.applyEffects(db, row);
      await recordAudit(db, {
        organizationId: row.organizationId,
        actor: { type: "system" },
        action: `admin_transaction.${state}`,
        outcome: state === "confirmed" ? "success" : "failure",
        resourceType: "admin_transaction",
        resourceId: row.id,
        metadata: { kind: row.kind, signature: row.signature, slot: outcome.slot?.toString() ?? null, vaultId: row.vaultId, policyId: row.policyId },
      });
    });
  }

  /** Database effects of an OBSERVED outcome (idempotent via effects_applied). */
  private async applyEffects(db: DbExecutor, tx: AdminTransaction): Promise<void> {
    if (tx.effectsApplied) return;
    const [vault] = await db.select().from(vaults).where(eq(vaults.id, tx.vaultId));
    if (vault === undefined) return;
    if (tx.kind === "create_vault") {
      if (tx.state === "confirmed") {
        const onChain = await this.chain.getVault(address(vault.address));
        const valid = onChain !== null && onChain.owner === vault.ownerWallet && onChain.mint === vault.mint;
        await db.update(vaults).set({ onchainState: valid ? "active" : "failed", statusCache: onChain?.status ?? null, lastSyncedAt: this.clock.now() }).where(eq(vaults.id, vault.id));
      } else {
        await db.update(vaults).set({ onchainState: "failed" }).where(and(eq(vaults.id, vault.id), eq(vaults.onchainState, "pending")));
      }
    } else if ((tx.kind === "pause_vault" || tx.kind === "resume_vault") && tx.state === "confirmed") {
      const onChain = await this.chain.getVault(address(vault.address));
      await db.update(vaults).set({ statusCache: onChain?.status ?? null, lastSyncedAt: this.clock.now() }).where(eq(vaults.id, vault.id));
    }
    if (tx.policyId !== null) {
      const [policy] = await db.select().from(policies).where(eq(policies.id, tx.policyId));
      if (policy !== undefined) {
        if (tx.kind === "delegate_agent") {
          await db
            .update(policies)
            .set({ onchainState: tx.state === "confirmed" ? "active" : "failed" })
            .where(and(eq(policies.id, policy.id), eq(policies.onchainState, "pending")));
        }
        if (tx.state === "confirmed") {
          const state = await this.chain.getPolicy(address(policy.address));
          if (state !== null) await insertSnapshot(db, policy.id, state, tx.confirmedSlot ?? 0n, this.clock.now());
        }
      }
    }
    await db.update(adminTransactions).set({ effectsApplied: true }).where(eq(adminTransactions.id, tx.id));
  }

  private async backoff(tx: AdminTransaction, now: Date): Promise<void> {
    const delay = BACKOFF_MS[Math.min(tx.checkCount, BACKOFF_MS.length - 1)] ?? 30_000;
    await this.db
      .update(adminTransactions)
      .set({ checkCount: tx.checkCount + 1, nextCheckAt: new Date(now.getTime() + delay) })
      .where(eq(adminTransactions.id, tx.id));
  }

  private async load(id: string): Promise<AdminTransaction> {
    const [tx] = await this.db.select().from(adminTransactions).where(eq(adminTransactions.id, id));
    if (tx === undefined) throw notFound("Admin transaction");
    return tx;
  }

  private async loadAuthorized(actor: UserPrincipal, id: string, permission: Permission): Promise<AdminTransaction> {
    const tx = await this.load(id);
    await requireOrganizationPermission(this.db, actor.userId, tx.organizationId, permission, { resource: "Admin transaction" });
    return tx;
  }

  private async requireChain<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RpcUnavailableError) {
        throw new AppError("CHAIN_UNAVAILABLE", "The Solana RPC is unavailable; nothing was prepared or sent");
      }
      throw error;
    }
  }
}

export async function insertSnapshot(db: DbExecutor, policyId: string, state: PolicyState, slot: bigint, now: Date): Promise<void> {
  await db.insert(policySnapshots).values({
    policyId,
    observedSlot: slot,
    observedAt: now,
    status: state.status,
    policyVersion: state.policyVersion,
    maxPerPayment: state.maxPerPayment.toString(),
    dailyLimit: state.dailyLimit.toString(),
    lifetimeLimit: state.lifetimeLimit.toString(),
    validFrom: state.validFrom,
    validUntil: state.validUntil,
    recipientMode: state.recipientMode,
    allowlist: state.allowlist,
    dayIndex: state.dayIndex,
    spentInDay: state.spentInDay.toString(),
    lifetimeSpent: state.lifetimeSpent.toString(),
    paymentCount: state.paymentCount.toString(),
  });
}

export function jsonSafe(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify({ value }, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as Record<string, unknown>;
}

