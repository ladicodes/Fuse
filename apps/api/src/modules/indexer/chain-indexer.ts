import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { address } from "@solana/kit";
import { getBase58Encoder } from "@solana/codecs-strings";
import { PAY_DISCRIMINATOR } from "@fuse/program-client";
import type { Database } from "../../db/client.js";
import { chainActivity, policies, transactionAttempts, transactionRequests, type Vault, vaultIndexCursors, vaults } from "../../db/schema.js";
import type { FuseChain } from "../../blockchain/chain.js";
import { extractCustomError, mapProgramError } from "../../blockchain/program-errors.js";
import type { Clock } from "../../shared/clock.js";
import { recordAudit } from "../audit/service.js";
import type { IncidentService } from "../security/incidents.js";

const base58 = getBase58Encoder();

/** Indices of accounts in the `pay` instruction (programs/fuse/src/instructions/pay.rs). */
const PAY = { agent: 0, vault: 2, policy: 3, mint: 4, recipientToken: 6, receipt: 7 } as const;

export interface IndexerTickResult {
  vaults: number;
  signatures: number;
  recorded: number;
  errors: number;
}

/** Thrown when a listed signature's transaction is not yet retrievable; the cursor does not move. */
class NotYetAvailable extends Error {}

/**
 * Bounded, restart-safe indexer of Fuse `pay` instructions touching Fuse-managed vaults,
 * INCLUDING direct submissions that never went through the Fuse API (docs/TRANSACTIONS.md §5).
 *
 * Coverage (disclosed, not hidden):
 * - only transactions that LANDED (successful or failed-with-fee) are visible; transactions
 *   rejected at preflight or never broadcast cannot be observed by anyone;
 * - only TOP-LEVEL `pay` instructions are decoded (a pay invoked via CPI from another program
 *   is not indexed);
 * - per tick at most `pageSize` signatures per vault are processed; backlog is worked off over
 *   subsequent ticks (cursor + backfill pointer persisted per vault).
 * Idempotency: one row per (signature, instruction index); successful receipts are unique.
 */
export class ChainIndexer {
  public constructor(
    private readonly db: Database,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly incidents: IncidentService,
    private readonly options: { pageSize: number; maxVaultsPerTick: number },
  ) {}

  public async tick(): Promise<IndexerTickResult> {
    const result: IndexerTickResult = { vaults: 0, signatures: 0, recorded: 0, errors: 0 };
    // Least-recently indexed active vaults first (bounded).
    const due = await this.db
      .select({ vault: vaults })
      .from(vaults)
      .leftJoin(vaultIndexCursors, eq(vaultIndexCursors.vaultId, vaults.id))
      .where(eq(vaults.onchainState, "active"))
      .orderBy(sql`${vaultIndexCursors.lastRunAt} ASC NULLS FIRST`, asc(vaults.id))
      .limit(this.options.maxVaultsPerTick);
    for (const { vault } of due) {
      result.vaults += 1;
      try {
        const outcome = await this.indexVault(vault);
        result.signatures += outcome.signatures;
        result.recorded += outcome.recorded;
      } catch (error) {
        result.errors += 1;
        const message = error instanceof NotYetAvailable ? "transaction not yet available; will retry" : error instanceof Error ? error.message.slice(0, 200) : "indexing failed";
        await this.db
          .insert(vaultIndexCursors)
          .values({ vaultId: vault.id, lastRunAt: this.clock.now(), lastError: message })
          .onConflictDoUpdate({ target: vaultIndexCursors.vaultId, set: { lastRunAt: this.clock.now(), lastError: message } });
      }
    }
    return result;
  }

  public async indexVault(vault: Vault): Promise<{ signatures: number; recorded: number }> {
    const [cursor] = await this.db.select().from(vaultIndexCursors).where(eq(vaultIndexCursors.vaultId, vault.id));
    const head = cursor?.headSignature ?? undefined;
    const before = cursor?.backfillBeforeSignature ?? undefined;
    const page = await this.chain.getSignaturesPage(address(vault.address), { limit: this.options.pageSize, until: head, before });
    let recorded = 0;
    // Oldest first, so activity rows are written in chain order.
    for (const entry of [...page].reverse()) recorded += await this.processSignature(vault, entry.signature);

    const newest = page[0]?.signature;
    const oldest = page[page.length - 1]?.signature;
    let next: { headSignature: string | null; pendingHeadSignature: string | null; backfillBeforeSignature: string | null };
    const complete = page.length < this.options.pageSize;
    if (before === undefined) {
      if (newest === undefined) next = { headSignature: head ?? null, pendingHeadSignature: null, backfillBeforeSignature: null };
      else if (complete) next = { headSignature: newest, pendingHeadSignature: null, backfillBeforeSignature: null };
      else next = { headSignature: head ?? null, pendingHeadSignature: newest, backfillBeforeSignature: oldest ?? null };
    } else if (complete) {
      next = { headSignature: cursor?.pendingHeadSignature ?? head ?? null, pendingHeadSignature: null, backfillBeforeSignature: null };
    } else {
      next = { headSignature: head ?? null, pendingHeadSignature: cursor?.pendingHeadSignature ?? null, backfillBeforeSignature: oldest ?? null };
    }
    const now = this.clock.now();
    await this.db
      .insert(vaultIndexCursors)
      .values({ vaultId: vault.id, ...next, processedCount: page.length, lastRunAt: now, lastError: null })
      .onConflictDoUpdate({ target: vaultIndexCursors.vaultId, set: { ...next, processedCount: sql`${vaultIndexCursors.processedCount} + ${page.length}`, lastRunAt: now, lastError: null } });
    return { signatures: page.length, recorded };
  }

  private async processSignature(vault: Vault, signature: string): Promise<number> {
    const known = await this.db.select({ id: chainActivity.id }).from(chainActivity).where(and(eq(chainActivity.signature, signature), eq(chainActivity.vaultId, vault.id))).limit(1);
    if (known.length > 0) return 0;
    const tx = await this.chain.getTransactionInstructions(signature);
    if (tx === null) throw new NotYetAvailable();
    const failure = tx.err === null ? null : extractCustomError(tx.err);
    let recorded = 0;
    for (const [index, ix] of tx.instructions.entries()) {
      if (ix.programAddress !== this.chain.programAddress) continue;
      const data = base58.encode(ix.dataBase58);
      if (data.length < 48 || !PAY_DISCRIMINATOR.every((byte, i) => data[i] === byte)) continue;
      if (ix.accounts[PAY.vault] !== vault.address) continue;
      const amount = Buffer.from(data.slice(8, 16)).readBigUInt64LE(0);
      const paymentId = Buffer.from(data.slice(16, 48)).toString("hex");
      const succeeded = tx.err === null;
      const program = !succeeded && failure !== null && failure.instructionIndex === index ? mapProgramError(failure.code) : null;

      // Fuse-originated iff this exact signature belongs to an attempt Fuse prepared.
      const [attempt] = await this.db
        .select({ requestId: transactionAttempts.requestId })
        .from(transactionAttempts)
        .innerJoin(transactionRequests, eq(transactionRequests.id, transactionAttempts.requestId))
        .where(and(eq(transactionAttempts.signature, signature), eq(transactionRequests.vaultId, vault.id)));
      const [byPaymentId] = attempt === undefined ? await this.db.select({ id: transactionRequests.id }).from(transactionRequests).where(and(eq(transactionRequests.vaultId, vault.id), eq(transactionRequests.paymentId, paymentId))) : [];
      const origin = attempt === undefined ? "direct" : "fuse";
      const inserted = await this.db
        .insert(chainActivity)
        .values({
          organizationId: vault.organizationId,
          vaultId: vault.id,
          signature,
          instructionIndex: index,
          slot: tx.slot,
          blockTime: tx.blockTime === null ? null : new Date(Number(tx.blockTime) * 1000),
          kind: succeeded ? "payment" : "failed_payment",
          succeeded,
          origin,
          transactionRequestId: attempt?.requestId ?? byPaymentId?.id ?? null,
          agentSigner: ix.accounts[PAY.agent] ?? null,
          policyAddress: ix.accounts[PAY.policy] ?? null,
          receiptAddress: ix.accounts[PAY.receipt] ?? null,
          recipientTokenAccount: ix.accounts[PAY.recipientToken] ?? null,
          mint: ix.accounts[PAY.mint] ?? null,
          amount: amount > 0n ? amount.toString() : null,
          paymentId,
          programErrorCode: program?.code ?? null,
          programErrorName: program?.name ?? null,
          observedAt: this.clock.now(),
        })
        .onConflictDoNothing()
        .returning({ id: chainActivity.id });
      if (inserted.length === 0) continue;
      recorded += 1;
      if (origin === "direct") await this.onDirect(vault, { signature, slot: tx.slot, succeeded, amount, policyAddress: ix.accounts[PAY.policy] ?? null, recipientTokenAccount: ix.accounts[PAY.recipientToken] ?? null, program, activityId: inserted[0]?.id ?? null });
    }
    return recorded;
  }

  private async onDirect(
    vault: Vault,
    event: { signature: string; slot: bigint; succeeded: boolean; amount: bigint; policyAddress: string | null; recipientTokenAccount: string | null; program: ReturnType<typeof mapProgramError> | null; activityId: string | null },
  ): Promise<void> {
    const [policy] = event.policyAddress === null ? [] : await this.db.select({ agentId: policies.agentId }).from(policies).where(inArray(policies.address, [event.policyAddress]));
    const agentId = policy?.agentId ?? null;
    await recordAudit(this.db, {
      organizationId: vault.organizationId,
      actor: { type: "system" },
      action: event.succeeded ? "chain.direct_payment_observed" : "chain.direct_payment_rejected",
      outcome: event.succeeded ? "success" : "failure",
      resourceType: "chain_activity",
      resourceId: event.activityId ?? event.signature,
      metadata: { vaultId: vault.id, agentId, signature: event.signature, slot: event.slot.toString(), amount: event.amount.toString(), recipientTokenAccount: event.recipientTokenAccount, programError: event.program === null ? null : { code: event.program.code, name: event.program.name, reason: event.program.reason } },
    });
    if (!event.succeeded) {
      await this.incidents.recordOnchainFailure(this.db, {
        organizationId: vault.organizationId,
        agentId,
        vaultId: vault.id,
        transactionRequestId: null,
        signature: event.signature,
        slot: event.slot,
        programError: event.program === null ? null : { code: event.program.code, name: event.program.name, reason: event.program.reason },
        origin: "direct",
      });
    }
  }
}
