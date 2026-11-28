import { and, eq, inArray, isNull, lte, or } from "drizzle-orm";
import { address, signature as toSignature } from "@solana/kit";
import { findReceiptAddress } from "@fuse/program-client";
import type { AppConfig } from "../../config/env.js";
import type { Database } from "../../db/client.js";
import { policies, type TransactionAttempt, transactionAttempts, transactionConfirmations, type TransactionRequest, transactionRequests, vaults } from "../../db/schema.js";
import { type FuseChain, RpcUnavailableError } from "../../blockchain/chain.js";
import { extractCustomError, mapProgramError } from "../../blockchain/program-errors.js";
import type { Clock } from "../../shared/clock.js";
import { recordAudit } from "../audit/service.js";
import { insertSnapshot, jsonSafe } from "../onchain/admin-transactions.js";
import type { IncidentService } from "../security/incidents.js";
import { receiptMatches } from "./service.js";

const COMMITMENT_RANK = { processed: 0, confirmed: 1, finalized: 2 } as const;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
const OPEN_ATTEMPT_STATES = ["signed", "submitted", "unknown"] as const;

export type ReconcileOutcome = "confirmed" | "failed" | "expired" | "rebroadcast" | "pending" | "rpc_unavailable" | "skipped";

/**
 * Resolves the outcome of signed payment attempts from OBSERVED chain data only (D-027):
 *
 * - landed & succeeded at the required commitment  → CONFIRMED, but only if the on-chain receipt
 *   matches the intent field-by-field (F2-05); the confirmation row is unique per attempt.
 * - landed & failed                                → FAILED with the mapped program error; a
 *   PaymentAlreadyProcessed failure is CONFIRMED only if the existing receipt matches this intent.
 * - not found and FINALIZED block height > lastValidBlockHeight → it can never land → EXPIRED
 *   (unless a matching receipt shows another attempt settled it).
 * - not found but still valid → re-broadcast the SAME signed bytes (idempotent) and wait.
 * - RPC errors → back off; state unchanged. UNKNOWN is never "retried" with a new transaction.
 *
 * Every write is conditional on the previously observed state, so concurrent reconcilers (worker
 * plus on-demand status checks, or several worker processes) cannot apply an outcome twice.
 */
export class PaymentReconciler {
  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly incidents: IncidentService | null = null,
  ) {}

  public async reconcileRequest(requestId: string): Promise<ReconcileOutcome[]> {
    const attempts = await this.db
      .select()
      .from(transactionAttempts)
      .where(and(eq(transactionAttempts.requestId, requestId), inArray(transactionAttempts.state, [...OPEN_ATTEMPT_STATES])));
    const outcomes: ReconcileOutcome[] = [];
    for (const attempt of attempts) outcomes.push(await this.reconcileAttempt(attempt.id));
    return outcomes;
  }

  public async reconcileAttempt(attemptId: string): Promise<ReconcileOutcome> {
    const [row] = await this.db
      .select({ attempt: transactionAttempts, request: transactionRequests })
      .from(transactionAttempts)
      .innerJoin(transactionRequests, eq(transactionRequests.id, transactionAttempts.requestId))
      .where(eq(transactionAttempts.id, attemptId));
    if (row === undefined) return "skipped";
    const { attempt, request } = row;
    if (!(OPEN_ATTEMPT_STATES as readonly string[]).includes(attempt.state) || attempt.signature === null) return "skipped";
    const now = this.clock.now();
    try {
      const status = await this.chain.getSignatureStatus(toSignature(attempt.signature));
      if (status !== null && status.confirmationStatus !== null && COMMITMENT_RANK[status.confirmationStatus] >= COMMITMENT_RANK[this.config.solana.commitment]) {
        if (status.err === null) {
          const verified = await this.receiptVerified(request);
          if (!verified) {
            // Should be impossible for a Fuse-built transaction; never report success without evidence.
            await this.mark(attempt, request, "unknown", "UNKNOWN", { error: { anomaly: "transaction succeeded but receipt does not match intent" } });
            return "pending";
          }
          await this.confirm(attempt, request, attempt.signature, status.slot);
          return "confirmed";
        }
        const custom = extractCustomError(status.err);
        const mapped = custom === null ? null : mapProgramError(custom.code);
        if (mapped?.reason === "DUPLICATE_PAYMENT" && (await this.receiptVerified(request))) {
          // An earlier attempt of THIS logical payment settled; this attempt correctly failed.
          await this.recordFailure(attempt, status.slot, status.err);
          const original = await this.receiptSignature(request);
          if (original !== null) await this.confirm(null, request, original.signature, original.slot);
          return "confirmed";
        }
        await this.recordFailure(attempt, status.slot, status.err);
        await this.mark(attempt, request, "failed", "FAILED", {
          failureClass: "onchain_failure",
          reasonCode: mapped?.reason ?? mapped?.name ?? "TRANSACTION_FAILED",
          reasonDetail: { err: jsonSafe(status.err), program: mapped === null ? null : { code: mapped.code, name: mapped.name } },
          resolvedAt: now,
        });
        await this.audit(request, "payment.failed", { signature: attempt.signature, reason: mapped?.reason ?? null });
        // Observed on-chain failure of a Fuse-prepared payment (backend monitoring; a failed
        // Solana transaction cannot persist state on-chain).
        await this.incidents?.recordOnchainFailure(this.db, {
          organizationId: request.organizationId,
          agentId: request.agentId,
          vaultId: request.vaultId,
          transactionRequestId: request.id,
          signature: attempt.signature,
          slot: status.slot,
          programError: mapped === null ? null : { code: mapped.code, name: mapped.name, reason: mapped.reason ?? null },
          origin: "fuse",
        });
        return "failed";
      }
      if (status === null) {
        const finalized = await this.chain.getFinalizedBlockHeight();
        if (finalized > attempt.lastValidBlockHeight) {
          if (await this.receiptVerified(request)) {
            const original = await this.receiptSignature(request);
            if (original !== null) {
              await this.mark(attempt, request, "expired", null, {});
              await this.confirm(null, request, original.signature, original.slot);
              return "confirmed";
            }
          }
          await this.mark(attempt, request, "expired", "EXPIRED", { failureClass: "blockhash_expired" });
          await this.audit(request, "payment.expired", { signature: attempt.signature });
          return "expired";
        }
        if (attempt.state === "signed" || attempt.state === "unknown") {
          if (attempt.signedTransactionBase64 !== null) {
            // Identical signed bytes: the network executes them at most once.
            await this.chain.sendRaw(attempt.signedTransactionBase64 as never);
            await this.db
              .update(transactionAttempts)
              .set({ state: "submitted", submittedAt: attempt.submittedAt ?? now, broadcastCount: attempt.broadcastCount + 1 })
              .where(and(eq(transactionAttempts.id, attempt.id), eq(transactionAttempts.state, attempt.state)));
            if (request.state === "UNKNOWN") {
              await this.db.update(transactionRequests).set({ state: "SUBMITTED" }).where(and(eq(transactionRequests.id, request.id), eq(transactionRequests.state, "UNKNOWN")));
            }
            await this.backoff(attempt, now);
            return "rebroadcast";
          }
        }
      }
      await this.backoff(attempt, now);
      return "pending";
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      await this.backoff(attempt, now);
      return "rpc_unavailable";
    }
  }

  /** Worker claim: due open attempts, leased via next_check_at, SKIP LOCKED across processes. */
  public async claimDue(limit: number, leaseMs: number): Promise<string[]> {
    const now = this.clock.now();
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: transactionAttempts.id })
        .from(transactionAttempts)
        .where(and(inArray(transactionAttempts.state, [...OPEN_ATTEMPT_STATES]), or(isNull(transactionAttempts.nextCheckAt), lte(transactionAttempts.nextCheckAt, now))))
        .limit(limit)
        .for("update", { skipLocked: true });
      const ids = rows.map((r) => r.id);
      if (ids.length > 0) {
        await tx.update(transactionAttempts).set({ nextCheckAt: new Date(now.getTime() + leaseMs) }).where(inArray(transactionAttempts.id, ids));
      }
      return ids;
    });
  }

  // ------------------------------------------------------------------ internals

  private async intentAddresses(request: TransactionRequest) {
    // Uses the signer and policy frozen on the request, not the agent's current key (F3-01).
    const [vault] = await this.db.select().from(vaults).where(eq(vaults.id, request.vaultId));
    if (vault === undefined) return null;
    const programAddress = address(this.config.solana.programId);
    const paymentId = Uint8Array.from(Buffer.from(request.paymentId, "hex"));
    return {
      vault,
      agentSigner: address(request.agentSigner),
      policyAddress: address(request.policyAddress),
      receiptAddress: await findReceiptAddress(address(vault.address), paymentId, programAddress),
    };
  }

  private async receiptVerified(request: TransactionRequest): Promise<boolean> {
    const addresses = await this.intentAddresses(request);
    if (addresses === null) return false;
    const receipt = await this.chain.getReceipt(addresses.receiptAddress);
    if (receipt === null) return false;
    return receiptMatches(
      receipt,
      {
        vault: addresses.vault,
        policyAddress: addresses.policyAddress,
        agentSigner: addresses.agentSigner,
        mint: address(request.mint),
        recipientTokenAccount: address(request.recipientTokenAccount),
        paymentIdHex: request.paymentId,
      },
      BigInt(request.amount),
    );
  }

  private async receiptSignature(request: TransactionRequest): Promise<{ signature: string; slot: bigint } | null> {
    const addresses = await this.intentAddresses(request);
    if (addresses === null) return null;
    const signatures = await this.chain.getSignaturesForAddress(addresses.receiptAddress, 20);
    const successful = signatures.filter((entry) => entry.err === null);
    const first = successful[successful.length - 1];
    return first === undefined ? null : { signature: first.signature, slot: first.slot };
  }

  private async confirm(attempt: TransactionAttempt | null, request: TransactionRequest, signature: string, slot: bigint): Promise<void> {
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      if (attempt !== null) {
        await tx
          .insert(transactionConfirmations)
          .values({ attemptId: attempt.id, signature, slot, commitment: this.config.solana.commitment, succeeded: true, receiptVerified: true, observedAt: now })
          .onConflictDoNothing();
        await tx.update(transactionAttempts).set({ state: "confirmed", resolvedAt: now }).where(and(eq(transactionAttempts.id, attempt.id), inArray(transactionAttempts.state, [...OPEN_ATTEMPT_STATES])));
      }
      const updated = await tx
        .update(transactionRequests)
        .set({ state: "CONFIRMED", confirmedSignature: signature, confirmedSlot: slot, failureClass: null, reasonCode: null, resolvedAt: now })
        .where(and(eq(transactionRequests.id, request.id), inArray(transactionRequests.state, ["SUBMITTED", "UNKNOWN", "EXPIRED", "AWAITING_SIGNATURE"])))
        .returning();
      if (updated.length === 0) return; // already resolved
      await recordAudit(tx, {
        organizationId: request.organizationId,
        actor: { type: "system" },
        action: "payment.confirmed",
        resourceType: "transaction_request",
        resourceId: request.id,
        metadata: { signature, slot: slot.toString(), amount: request.amount, commitment: this.config.solana.commitment },
      });
    });
    // Snapshot the policy counters as observed after the confirmed payment (cache only).
    if (request.policyId !== null) {
      const [policy] = await this.db.select().from(policies).where(eq(policies.id, request.policyId));
      if (policy !== undefined) {
        const state = await this.chain.getPolicy(address(policy.address)).catch(() => null);
        if (state !== null) await insertSnapshot(this.db, policy.id, state, slot, now);
      }
    }
  }

  private async recordFailure(attempt: TransactionAttempt, slot: bigint, err: unknown): Promise<void> {
    if (attempt.signature === null) return;
    await this.db
      .insert(transactionConfirmations)
      .values({ attemptId: attempt.id, signature: attempt.signature, slot, commitment: this.config.solana.commitment, succeeded: false, error: jsonSafe(err), receiptVerified: false, observedAt: this.clock.now() })
      .onConflictDoNothing();
    await this.db.update(transactionAttempts).set({ state: "failed", error: jsonSafe(err), resolvedAt: this.clock.now() }).where(and(eq(transactionAttempts.id, attempt.id), inArray(transactionAttempts.state, [...OPEN_ATTEMPT_STATES])));
  }

  private async mark(
    attempt: TransactionAttempt,
    request: TransactionRequest,
    attemptState: TransactionAttempt["state"],
    requestState: TransactionRequest["state"] | null,
    fields: Partial<typeof transactionRequests.$inferInsert> & { error?: Record<string, unknown> },
  ): Promise<void> {
    const { error, ...requestFields } = fields;
    await this.db
      .update(transactionAttempts)
      .set({ state: attemptState, ...(error === undefined ? {} : { error }), ...(attemptState === "unknown" ? {} : { resolvedAt: this.clock.now() }) })
      .where(and(eq(transactionAttempts.id, attempt.id), eq(transactionAttempts.state, attempt.state)));
    if (requestState !== null) {
      await this.db
        .update(transactionRequests)
        .set({ ...requestFields, state: requestState })
        .where(and(eq(transactionRequests.id, request.id), inArray(transactionRequests.state, ["SUBMITTED", "UNKNOWN"])));
    }
  }

  private async backoff(attempt: TransactionAttempt, now: Date): Promise<void> {
    const delay = BACKOFF_MS[Math.min(attempt.checkCount, BACKOFF_MS.length - 1)] ?? 30_000;
    await this.db
      .update(transactionAttempts)
      .set({ checkCount: attempt.checkCount + 1, nextCheckAt: new Date(now.getTime() + delay) })
      .where(eq(transactionAttempts.id, attempt.id));
  }

  private async audit(request: TransactionRequest, action: string, metadata: Record<string, unknown>): Promise<void> {
    await recordAudit(this.db, {
      organizationId: request.organizationId,
      actor: { type: "system" },
      action,
      outcome: "failure",
      resourceType: "transaction_request",
      resourceId: request.id,
      metadata: { ...metadata, amount: request.amount },
    });
  }
}
