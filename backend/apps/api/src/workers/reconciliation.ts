import type { FastifyBaseLogger } from "fastify";
import type { AdminTransactionService } from "../modules/onchain/admin-transactions.js";
import type { ChainIndexer } from "../modules/indexer/chain-indexer.js";
import type { PaymentReconciler } from "../modules/transactions/reconciler.js";

/**
 * Background reconciliation worker (spec §3.4). Restart-safe by construction:
 * - all state needed to resolve an outcome (signed bytes, signature, last valid block height) is
 *   persisted before broadcasting, so a fresh process picks up exactly where a crashed one stopped;
 * - claims use `FOR UPDATE SKIP LOCKED` plus a lease (next_check_at), so several worker processes
 *   never process the same row concurrently, and a crashed claim simply expires;
 * - every outcome write is conditional on the previously observed state (no double application).
 */
export class ReconciliationWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = true;

  public constructor(
    private readonly payments: PaymentReconciler,
    private readonly admin: AdminTransactionService,
    private readonly log: FastifyBaseLogger,
    private readonly options: {
      intervalMs: number;
      batchSize: number;
      leaseMs: number;
      /** Bounded chain-activity indexer (runs at most every indexEveryMs). */
      indexer?: ChainIndexer | null;
      indexEveryMs?: number;
      /** Housekeeping (expired challenge/session purge), at most every maintenanceEveryMs. */
      maintenance?: () => Promise<unknown>;
      maintenanceEveryMs?: number;
    },
  ) {}

  private lastIndexAt = 0;
  private lastMaintenanceAt = 0;

  public start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  /** One pass over due work. Exposed for tests and for `npm run worker:once`. */
  public async tick(): Promise<{ payments: number; admin: number }> {
    const attemptIds = await this.payments.claimDue(this.options.batchSize, this.options.leaseMs);
    for (const id of attemptIds) {
      try {
        await this.payments.reconcileAttempt(id);
      } catch (error) {
        this.log.error({ err: error, attemptId: id }, "payment reconciliation failed");
      }
    }
    const adminIds = await this.admin.claimDue(this.options.batchSize, this.options.leaseMs);
    for (const id of adminIds) {
      try {
        await this.admin.reconcile(id);
      } catch (error) {
        this.log.error({ err: error, adminTransactionId: id }, "admin transaction reconciliation failed");
      }
    }
    const now = Date.now();
    const indexer = this.options.indexer ?? null;
    if (indexer !== null && now - this.lastIndexAt >= (this.options.indexEveryMs ?? 5_000)) {
      this.lastIndexAt = now;
      try {
        await indexer.tick();
      } catch (error) {
        this.log.error({ err: error }, "chain indexing failed");
      }
    }
    const maintenance = this.options.maintenance;
    if (maintenance !== undefined && now - this.lastMaintenanceAt >= (this.options.maintenanceEveryMs ?? 300_000)) {
      this.lastMaintenanceAt = now;
      try {
        await maintenance();
      } catch (error) {
        this.log.error({ err: error }, "maintenance failed");
      }
    }
    return { payments: attemptIds.length, admin: adminIds.length };
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = true;
      this.tick()
        .catch((error: unknown) => {
          // e.g. database unavailable: log and keep going; nothing is lost, rows stay due.
          this.log.error({ err: error }, "reconciliation tick failed");
        })
        .finally(() => {
          this.running = false;
          this.schedule(this.options.intervalMs);
        });
    }, delay);
  }
}
