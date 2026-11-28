import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { type Address, address } from "@solana/kit";
import { derivePaymentId, findPolicyAddress, findReceiptAddress } from "@fuse/program-client";
import { type PolicyReasonCode, PolicyReasons, SecurityReasons } from "@fuse/shared";
import type { AppConfig } from "../../config/env.js";
import type { Database, DbExecutor } from "../../db/client.js";
import {
  agents,
  type FailureClass,
  type PaymentState,
  policies,
  type TransactionAttempt,
  transactionAttempts,
  type TransactionRequest,
  transactionRequests,
  vaults,
  type Vault,
} from "../../db/schema.js";
import { type Allowance, computeAllowance, precheckPayment } from "../../blockchain/allowance.js";
import { type FuseChain, type PolicyState, RpcUnavailableError } from "../../blockchain/chain.js";
import { buildPay } from "../../blockchain/instructions.js";
import { acceptSignature, prepareMessage } from "../../blockchain/messages.js";
import { extractCustomError, mapProgramError } from "../../blockchain/program-errors.js";
import type { Clock } from "../../shared/clock.js";
import { AppError, notFound, PG_UNIQUE_VIOLATION, pgCode } from "../../shared/errors.js";
import { type Cursor, paginate } from "../../shared/pagination.js";
import { recordAudit } from "../audit/service.js";
import type { AgentPrincipal, Principal } from "../auth/principal.js";
import { requireOrganizationPermission } from "../organizations/service.js";
import { jsonSafe } from "../onchain/admin-transactions.js";
import { intentHash } from "./intent.js";
import type { Assessment, PaymentSecurityContext, SecurityEngine } from "../security/engine.js";
import type { IncidentService } from "../security/incidents.js";
import { assertTransition } from "./state-machine.js";

export interface PaymentInput {
  vaultId: string;
  recipient: string;
  recipientTokenAccount?: string | undefined;
  mint: string;
  amount: bigint;
  purpose: string;
  idempotencyKey: string;
  metadata?: Record<string, unknown> | undefined;
  /** Optional security context (task, untrusted content, research ids). Not part of the intent. */
  context?: PaymentSecurityContext | undefined;
}

export interface Evaluation {
  /** First deterministic (on-chain-mirrored) violation; null = all deterministic checks passed. */
  reason: PolicyReasonCode | null;
  /** Final refusal reason: a PolicyReasonCode (guaranteed) or a SecurityReasonCode (heuristic). */
  blockReason: string | null;
  failureClass: FailureClass | null;
  detail: Record<string, unknown> | null;
  allowance: Allowance | null;
  assessment: Assessment;
}

interface Deterministic {
  reason: PolicyReasonCode | null;
  detail: Record<string, unknown> | null;
  allowance: Allowance | null;
  policy: PolicyState | null;
}

/** Test-only fault hooks (production code passes none). Used to simulate crashes. */
export interface PaymentFaults {
  afterSignaturePersisted?: () => Promise<void>;
}

interface Resolved {
  agentId: string;
  agentSigner: Address;
  vault: Vault;
  policyAddress: Address;
  receiptAddress: Address;
  paymentIdHex: string;
  paymentId: Uint8Array;
  recipient: Address;
  recipientTokenAccount: Address;
  mint: Address;
  intentHash: string;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * Agent payment lifecycle (docs/TRANSACTIONS.md). Order (spec §3.2):
 *   authenticate (route) → agent scope & ownership → validate → authoritative chain state →
 *   deterministic prechecks → security analysis hook → construct → simulate (advisory) →
 *   external signature → submit → track confirmation → reconcile → audit.
 */
export class PaymentService {
  private readonly programAddress: Address;

  public constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly chain: FuseChain,
    private readonly clock: Clock,
    private readonly engine: SecurityEngine,
    private readonly incidents: IncidentService,
    private readonly faults: PaymentFaults = {},
  ) {
    this.programAddress = address(config.solana.programId);
  }

  // ------------------------------------------------------------------ resolve & evaluate

  private async resolve(principal: AgentPrincipal, input: PaymentInput): Promise<Resolved> {
    const [agent] = await this.db.select().from(agents).where(and(eq(agents.id, principal.agentId), eq(agents.organizationId, principal.organizationId)));
    if (agent === undefined) throw notFound("Agent");
    if (agent.publicKey === null) throw new AppError("AGENT_SIGNER_NOT_BOUND", "This agent has no verified signer key");
    // Resource ownership: the vault must belong to the agent's organization (404 otherwise).
    const [vault] = await this.db.select().from(vaults).where(and(eq(vaults.id, input.vaultId), eq(vaults.organizationId, principal.organizationId)));
    if (vault === undefined) throw notFound("Vault");
    if (vault.onchainState !== "active") throw new AppError("VAULT_NOT_ACTIVE", "The vault's creation has not been confirmed on-chain");
    const agentSigner = address(agent.publicKey);
    const paymentId = await derivePaymentId({ vault: address(vault.address), agentId: agent.id, idempotencyKey: input.idempotencyKey });
    const recipient = address(input.recipient);
    const mint = address(input.mint);
    const recipientTokenAccount =
      input.recipientTokenAccount === undefined ? await this.chain.associatedTokenAddress(recipient, mint) : address(input.recipientTokenAccount);
    const policyAddress = await findPolicyAddress(address(vault.address), agentSigner, this.programAddress);
    const receiptAddress = await findReceiptAddress(address(vault.address), paymentId, this.programAddress);
    const paymentIdHex = hex(paymentId);
    return {
      agentId: agent.id,
      agentSigner,
      vault,
      policyAddress,
      receiptAddress,
      paymentIdHex,
      paymentId,
      recipient,
      recipientTokenAccount,
      mint,
      intentHash: intentHash({
        programId: this.programAddress,
        vault: vault.address,
        policy: policyAddress,
        agentSigner,
        mint,
        recipient,
        recipientTokenAccount,
        amount: input.amount,
        paymentId: paymentIdHex,
        purpose: input.purpose,
      }),
    };
  }

  /** Deterministic evaluation against AUTHORITATIVE chain state (never the database cache). */
  private async deterministic(r: Resolved, input: PaymentInput): Promise<Deterministic> {
    const block = (reason: PolicyReasonCode, detail: Record<string, unknown> | null, allowance: Allowance | null, policy: PolicyState | null): Deterministic => ({ reason, detail, allowance, policy });
    const [vaultState, policy, recipientToken, clock] = await Promise.all([
      this.chain.getVault(address(r.vault.address)),
      this.chain.getPolicy(r.policyAddress),
      this.chain.getTokenAccount(r.recipientTokenAccount),
      this.chain.getClockUnixTimestamp(),
    ]);
    if (vaultState === null) throw new AppError("VAULT_NOT_ACTIVE", "The vault account does not exist on-chain");
    if (policy === null) return block("NOT_DELEGATED", null, null, null);
    const allowance = computeAllowance(policy, vaultState.status, clock);
    if (r.mint !== vaultState.mint) return block("MINT_MISMATCH", { vaultMint: vaultState.mint }, allowance, policy);
    if (recipientToken === null) return block("RECIPIENT_TOKEN_ACCOUNT_MISSING", { recipientTokenAccount: r.recipientTokenAccount }, allowance, policy);
    if (recipientToken.mint !== vaultState.mint) return block("MINT_MISMATCH", { recipientTokenMint: recipientToken.mint }, allowance, policy);
    if (recipientToken.owner !== r.recipient || recipientToken.owner === r.vault.address) {
      return block("INVALID_RECIPIENT_ACCOUNT", { tokenAccountAuthority: recipientToken.owner }, allowance, policy);
    }
    const reason = precheckPayment(policy, vaultState.status, clock, input.amount, recipientToken.owner);
    if (reason !== null) return block(reason, null, allowance, policy);
    const vaultToken = await this.chain.getTokenAccount(vaultState.tokenAccount);
    if (vaultToken === null || input.amount > vaultToken.amount) return block("INSUFFICIENT_VAULT_BALANCE", null, allowance, policy);
    return { reason: null, detail: null, allowance, policy };
  }

  /**
   * Full evaluation (spec §3.2 step 6): deterministic policy checks, then the security engine
   * (behavioral + contextual heuristics + AI per the organization's mode). The engine can only
   * ADD reasons to refuse; it never overrides a deterministic rejection.
   */
  private async evaluate(r: Resolved, input: PaymentInput, organizationId: string, excludeRequestId?: string): Promise<Evaluation> {
    const det = await this.deterministic(r, input);
    const assessment = await this.engine.assess({
      organizationId,
      agentId: r.agentId,
      vaultId: r.vault.id,
      recipient: r.recipient,
      mint: r.mint,
      amount: input.amount,
      purpose: input.purpose,
      idempotencyKey: input.idempotencyKey,
      context: input.context ?? null,
      policy: det.policy,
      allowance: det.allowance,
      policyViolation: det.reason === null ? null : { reason: det.reason, detail: det.detail },
      excludeRequestId,
    });
    const blocked = assessment.decision === "block";
    return { reason: det.reason, blockReason: blocked ? assessment.reasonCode : null, failureClass: blocked ? "backend_rejection" : null, detail: det.detail, allowance: det.allowance, assessment };
  }

  /** Read-only validation: same checks as prepare, nothing persisted, nothing signed. */
  public async validate(principal: AgentPrincipal, input: PaymentInput) {
    const r = await this.resolve(principal, input);
    const evaluation = await this.chainCall(() => this.evaluate(r, input, principal.organizationId));
    return { r, evaluation };
  }

  // ------------------------------------------------------------------ prepare

  public async prepare(principal: AgentPrincipal, input: PaymentInput, requestId: string): Promise<{ request: TransactionRequest; attempt: TransactionAttempt | null; created: boolean; evaluation: Evaluation | null }> {
    const r = await this.resolve(principal, input);
    const existing = await this.findByKey(r.agentId, input.idempotencyKey);
    if (existing !== undefined) {
      if (existing.intentHash !== r.intentHash) {
        throw new AppError("IDEMPOTENCY_CONFLICT", "This idempotency key was already used with different payment parameters");
      }
      return { ...(await this.resume(existing, r, input, principal, requestId)), created: false };
    }

    // All chain reads happen before anything is persisted: an RPC outage yields 503 and nothing
    // to clean up; retrying with the same idempotency key is safe.
    const settled = await this.chainCall(() => this.chain.getReceipt(r.receiptAddress));
    const evaluation = settled === null ? await this.chainCall(() => this.evaluate(r, input, principal.organizationId)) : null;
    const now = this.clock.now();
    try {
      return await this.db.transaction(async (tx) => {
        const [policyRef] = await tx.select({ id: policies.id }).from(policies).where(eq(policies.address, r.policyAddress));
        const base = {
          organizationId: principal.organizationId,
          agentId: r.agentId,
          vaultId: r.vault.id,
          policyId: policyRef?.id ?? null,
          apiKeyId: principal.apiKeyId,
          idempotencyKey: input.idempotencyKey,
          paymentId: r.paymentIdHex,
          agentSigner: r.agentSigner,
          policyAddress: r.policyAddress,
          recipient: r.recipient,
          recipientTokenAccount: r.recipientTokenAccount,
          mint: r.mint,
          amount: input.amount.toString(),
          purpose: input.purpose,
          metadata: input.metadata ?? {},
          intentHash: r.intentHash,
          createdAt: now,
        };
        if (settled !== null) {
          // The logical payment already settled on-chain (e.g. submitted directly). Confirm it only
          // if the receipt matches this intent; otherwise it is a duplicate of something else.
          const matches = receiptMatches(settled, r, input.amount);
          const signature = matches ? await this.findReceiptSignature(r.receiptAddress) : null;
          const [request] = await tx
            .insert(transactionRequests)
            .values(
              matches && signature !== null
                ? { ...base, state: "CONFIRMED", confirmedSignature: signature, confirmedSlot: settled.slot, resolvedAt: now }
                : { ...base, state: "BLOCKED", failureClass: "backend_rejection", reasonCode: "DUPLICATE_PAYMENT", resolvedAt: now },
            )
            .returning();
          if (request === undefined) throw new Error("insert returned no row");
          await this.audit(tx, request, `payment.${request.state === "CONFIRMED" ? "confirmed" : "blocked"}`, requestId, { source: "existing_receipt" });
          return { request, attempt: null, created: true, evaluation: null };
        }
        if (evaluation === null) throw new Error("unreachable");
        const securityAnalysis = jsonSafe(evaluation.assessment).value as Record<string, unknown>;
        if (evaluation.blockReason !== null) {
          const [request] = await tx
            .insert(transactionRequests)
            .values({
              ...base,
              state: "BLOCKED",
              failureClass: "backend_rejection",
              reasonCode: evaluation.blockReason,
              reasonDetail: evaluation.detail,
              securityAnalysis,
              resolvedAt: now,
            })
            .returning();
          if (request === undefined) throw new Error("insert returned no row");
          await this.audit(tx, request, "payment.blocked", requestId, { reason: request.reasonCode, blockedBy: evaluation.assessment.blockedBy, recipient: request.recipient });
          await this.incidents.recordForAssessment(tx, request, evaluation.assessment);
          return { request, attempt: null, created: true, evaluation };
        }
        const built = await this.buildAttempt(r, input.amount);
        if (built.simulationReason !== null) {
          const [request] = await tx
            .insert(transactionRequests)
            .values({ ...base, state: "BLOCKED", failureClass: "simulation_rejection", reasonCode: built.simulationReason, reasonDetail: built.simulation, securityAnalysis, resolvedAt: now })
            .returning();
          if (request === undefined) throw new Error("insert returned no row");
          await this.audit(tx, request, "payment.blocked", requestId, { reason: built.simulationReason, stage: "simulation", recipient: request.recipient });
          await this.incidents.recordSimulationRejection(tx, request, built.simulationReason, built.simulation);
          return { request, attempt: null, created: true, evaluation };
        }
        const [request] = await tx
          .insert(transactionRequests)
          .values({ ...base, state: "AWAITING_SIGNATURE", securityAnalysis })
          .returning();
        if (request === undefined) throw new Error("insert returned no row");
        await this.incidents.recordForAssessment(tx, request, evaluation.assessment);
        const [attempt] = await tx.insert(transactionAttempts).values({ ...built.attempt, requestId: request.id, attemptNumber: 1, createdAt: now }).returning();
        await this.audit(tx, request, "payment.prepared", requestId, { messageHash: built.attempt.messageHash });
        return { request, attempt: attempt ?? null, created: true, evaluation };
      });
    } catch (error) {
      // Concurrent first use of the same idempotency key: exactly one insert wins.
      if (pgCode(error) === PG_UNIQUE_VIOLATION) {
        const winner = await this.findByKey(r.agentId, input.idempotencyKey);
        if (winner !== undefined) {
          if (winner.intentHash !== r.intentHash) throw new AppError("IDEMPOTENCY_CONFLICT", "This idempotency key was already used with different payment parameters");
          return { request: winner, attempt: await this.currentAttempt(winner.id), created: false, evaluation: null };
        }
      }
      throw error;
    }
  }

  /**
   * Same idempotency key, same intent. Never creates a second settlement: a new attempt is built
   * only when the previous one is PROVEN expired and no receipt exists for the payment id.
   */
  private async resume(existing: TransactionRequest, r: Resolved, input: PaymentInput, principal: AgentPrincipal, requestId: string) {
    let request = existing;
    const attempt = await this.currentAttempt(request.id);
    if (request.state === "AWAITING_SIGNATURE" && attempt?.state === "prepared") {
      const height = await this.chainCall(() => this.chain.getBlockHeight());
      if (height <= attempt.lastValidBlockHeight) return { request, attempt, evaluation: null };
      // Never signed and its blockhash expired: safe to discard.
      await this.db.update(transactionAttempts).set({ state: "expired", resolvedAt: this.clock.now() }).where(and(eq(transactionAttempts.id, attempt.id), eq(transactionAttempts.state, "prepared")));
      request = await this.transition(request, "EXPIRED", { failureClass: "blockhash_expired" });
    }
    if (request.state !== "EXPIRED") {
      return { request, attempt, evaluation: null };
    }
    // Prior attempts must all be terminal (expired) — re-check before building a new one.
    const pending = await this.db.select({ id: transactionAttempts.id }).from(transactionAttempts).where(and(eq(transactionAttempts.requestId, request.id), inArray(transactionAttempts.state, ["signed", "submitted", "unknown"])));
    if (pending.length > 0) return { request, attempt, evaluation: null };
    const settled = await this.chainCall(() => this.chain.getReceipt(r.receiptAddress));
    if (settled !== null) {
      // A previous attempt landed after all (e.g. observed late): confirm or flag, never re-pay.
      const signature = receiptMatches(settled, r, input.amount) ? await this.findReceiptSignature(r.receiptAddress) : null;
      request =
        signature === null
          ? await this.transition(request, "BLOCKED", { failureClass: "backend_rejection", reasonCode: "DUPLICATE_PAYMENT", resolvedAt: this.clock.now() })
          : await this.transition(request, "CONFIRMED", { confirmedSignature: signature, confirmedSlot: settled.slot, resolvedAt: this.clock.now() });
      return { request, attempt, evaluation: null };
    }
    // The original request's own security context is re-used (the stored assessment is replaced).
    const evaluation = await this.chainCall(() => this.evaluate(r, input, principal.organizationId, request.id));
    const securityAnalysis = jsonSafe(evaluation.assessment).value as Record<string, unknown>;
    if (evaluation.blockReason !== null) {
      request = await this.transition(request, "BLOCKED", {
        failureClass: "backend_rejection",
        reasonCode: evaluation.blockReason,
        reasonDetail: evaluation.detail,
        securityAnalysis,
        resolvedAt: this.clock.now(),
      });
      await this.audit(this.db, request, "payment.blocked", requestId, { reason: request.reasonCode, stage: "re-prepare", blockedBy: evaluation.assessment.blockedBy, recipient: request.recipient });
      await this.incidents.recordForAssessment(this.db, request, evaluation.assessment);
      return { request, attempt, evaluation };
    }
    const built = await this.buildAttempt(r, input.amount);
    if (built.simulationReason !== null) {
      request = await this.transition(request, "BLOCKED", { failureClass: "simulation_rejection", reasonCode: built.simulationReason, reasonDetail: built.simulation, securityAnalysis, resolvedAt: this.clock.now() });
      await this.incidents.recordSimulationRejection(this.db, request, built.simulationReason, built.simulation);
      return { request, attempt, evaluation };
    }
    const number = (attempt?.attemptNumber ?? 0) + 1;
    const [next] = await this.db.insert(transactionAttempts).values({ ...built.attempt, requestId: request.id, attemptNumber: number, createdAt: this.clock.now() }).returning();
    request = await this.transition(request, "AWAITING_SIGNATURE", { failureClass: null, reasonCode: null, securityAnalysis });
    await this.audit(this.db, request, "payment.re_prepared", requestId, { attemptNumber: number });
    return { request, attempt: next ?? null, evaluation };
  }

  private async buildAttempt(r: Resolved, amount: bigint) {
    const { instruction } = await buildPay({
      agent: r.agentSigner,
      vault: address(r.vault.address),
      vaultToken: address(r.vault.tokenAccount),
      mint: r.mint,
      recipientToken: r.recipientTokenAccount,
      amount,
      paymentId: r.paymentId,
      programAddress: this.programAddress,
    });
    const blockhash = await this.chainCall(() => this.chain.getLatestBlockhash());
    const prepared = prepareMessage({ feePayer: r.agentSigner, instructions: [instruction], blockhash: blockhash.blockhash, lastValidBlockHeight: blockhash.lastValidBlockHeight });
    // Simulation is ADVISORY (spec §3.3): a predicted failure blocks to save the agent a fee, but a
    // predicted success guarantees nothing — the program decides at execution time.
    let simulation: Record<string, unknown>;
    let simulationReason: PolicyReasonCode | null = null;
    try {
      const result = await this.chain.simulate(prepared.unsignedTransactionBase64 as never, { sigVerify: false });
      if (result.err === null) {
        simulation = { status: "ok", unitsConsumed: result.unitsConsumed?.toString() ?? null };
      } else {
        const custom = extractCustomError(result.err);
        const mapped = custom === null ? null : mapProgramError(custom.code);
        simulationReason = mapped?.reason ?? "SIMULATION_FAILED";
        simulation = { status: "failed", err: jsonSafe(result.err), program: mapped === null ? null : { code: mapped.code, name: mapped.name }, logs: (result.logs ?? []).slice(-8) };
      }
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      simulation = { status: "unavailable" };
    }
    return {
      simulation,
      simulationReason,
      unsignedTransactionBase64: prepared.unsignedTransactionBase64,
      attempt: {
        messageBase64: prepared.messageBase64,
        messageHash: prepared.messageHash,
        blockhash: prepared.blockhash,
        lastValidBlockHeight: prepared.lastValidBlockHeight,
        simulation,
      },
    };
  }

  // ------------------------------------------------------------------ submit

  public async submit(
    principal: AgentPrincipal,
    input: { transactionId: string; signature?: string | undefined; signedTransaction?: string | undefined },
    requestId: string,
  ): Promise<{ request: TransactionRequest; attempt: TransactionAttempt | null }> {
    const request = await this.loadForAgent(principal, input.transactionId);
    const attempt = await this.currentAttempt(request.id);
    if (request.state !== "AWAITING_SIGNATURE" || attempt?.state !== "prepared") {
      if (attempt !== null && attempt.signature !== null && (input.signature === undefined || input.signature === attempt.signature)) {
        return { request, attempt }; // idempotent re-submit of the same signature
      }
      throw new AppError("INVALID_STATE", `Payment is ${request.state}; nothing awaits a signature`);
    }
    // Verify against the signer the message was prepared for (its fee payer), frozen on the request.
    const check = await acceptSignature({ storedMessageBase64: attempt.messageBase64, signer: address(request.agentSigner), signature: input.signature, signedTransactionBase64: input.signedTransaction });
    if (!check.ok) {
      await this.audit(this.db, request, "payment.signature_rejected", requestId, { reason: check.reason }, "failure");
      throw new AppError(check.reason, check.detail);
    }
    const height = await this.chainCall(() => this.chain.getBlockHeight());
    if (height > attempt.lastValidBlockHeight) {
      await this.db.update(transactionAttempts).set({ state: "expired", resolvedAt: this.clock.now() }).where(and(eq(transactionAttempts.id, attempt.id), eq(transactionAttempts.state, "prepared")));
      await this.transition(request, "EXPIRED", { failureClass: "blockhash_expired" });
      throw new AppError("PREPARED_TRANSACTION_EXPIRED", "The prepared transaction expired; call prepare again with the same idempotency key");
    }

    // Persist the signed bytes BEFORE broadcasting (crash safety, D-028).
    const now = this.clock.now();
    const claimed = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(transactionAttempts)
        .set({ state: "signed", signature: check.signature, signedTransactionBase64: check.wireTransaction, signedAt: now, nextCheckAt: new Date(now.getTime() + 1500) })
        .where(and(eq(transactionAttempts.id, attempt.id), eq(transactionAttempts.state, "prepared")))
        .returning();
      if (rows.length === 0) return false;
      assertTransition(request.state, "SUBMITTED");
      await tx.update(transactionRequests).set({ state: "SUBMITTED" }).where(and(eq(transactionRequests.id, request.id), eq(transactionRequests.state, "AWAITING_SIGNATURE")));
      return true;
    });
    if (!claimed) return { request: await this.load(request.id), attempt: await this.currentAttempt(request.id) };
    await this.faults.afterSignaturePersisted?.();

    try {
      await this.chain.sendRaw(check.wireTransaction);
      await this.db
        .update(transactionAttempts)
        .set({ state: "submitted", submittedAt: this.clock.now(), broadcastCount: 1 })
        .where(and(eq(transactionAttempts.id, attempt.id), eq(transactionAttempts.state, "signed")));
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      // We cannot know whether the cluster received it: UNKNOWN, resolved only by reconciliation.
      await this.db.update(transactionAttempts).set({ state: "unknown", error: { broadcast: "rpc_unavailable" } }).where(eq(transactionAttempts.id, attempt.id));
      await this.db.update(transactionRequests).set({ state: "UNKNOWN", failureClass: "rpc_failure" }).where(and(eq(transactionRequests.id, request.id), eq(transactionRequests.state, "SUBMITTED")));
    }
    const fresh = await this.load(request.id);
    await this.audit(this.db, fresh, "payment.submitted", requestId, { signature: check.signature, state: fresh.state });
    return { request: fresh, attempt: await this.currentAttempt(request.id) };
  }

  // ------------------------------------------------------------------ reads

  public async getForPrincipal(principal: Principal, id: string): Promise<TransactionRequest> {
    const request = await this.load(id);
    if (principal.type === "agent") {
      if (request.agentId !== principal.agentId || request.organizationId !== principal.organizationId) throw notFound("Transaction");
    } else {
      await requireOrganizationPermission(this.db, principal.userId, request.organizationId, "transactions:read", { resource: "Transaction" });
    }
    return request;
  }

  public async list(principal: Principal, options: { organizationId?: string | undefined; vaultId?: string | undefined; state?: PaymentState | undefined; limit: number; cursor?: Cursor | undefined }) {
    let scope;
    if (principal.type === "agent") {
      scope = and(eq(transactionRequests.agentId, principal.agentId), eq(transactionRequests.organizationId, principal.organizationId));
    } else {
      if (options.organizationId === undefined) throw new AppError("VALIDATION_ERROR", "organizationId is required", [{ path: "querystring.organizationId", message: "required" }]);
      await requireOrganizationPermission(this.db, principal.userId, options.organizationId, "transactions:read");
      scope = eq(transactionRequests.organizationId, options.organizationId);
    }
    const { cursor, limit } = options;
    const rows = await this.db
      .select()
      .from(transactionRequests)
      .where(
        and(
          scope,
          options.vaultId === undefined ? undefined : eq(transactionRequests.vaultId, options.vaultId),
          options.state === undefined ? undefined : eq(transactionRequests.state, options.state),
          cursor === undefined ? undefined : or(lt(transactionRequests.createdAt, cursor.createdAt), and(eq(transactionRequests.createdAt, cursor.createdAt), lt(transactionRequests.id, cursor.id))),
        ),
      )
      .orderBy(desc(transactionRequests.createdAt), desc(transactionRequests.id))
      .limit(limit + 1);
    return paginate(rows, limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  }

  public async currentAttempt(requestId: string): Promise<TransactionAttempt | null> {
    const [attempt] = await this.db.select().from(transactionAttempts).where(eq(transactionAttempts.requestId, requestId)).orderBy(desc(transactionAttempts.attemptNumber)).limit(1);
    return attempt ?? null;
  }

  // ------------------------------------------------------------------ internals

  public async load(id: string): Promise<TransactionRequest> {
    const [request] = await this.db.select().from(transactionRequests).where(eq(transactionRequests.id, id));
    if (request === undefined) throw notFound("Transaction");
    return request;
  }

  private async loadForAgent(principal: AgentPrincipal, id: string): Promise<TransactionRequest> {
    const request = await this.load(id);
    if (request.agentId !== principal.agentId || request.organizationId !== principal.organizationId) throw notFound("Transaction");
    return request;
  }

  private async findByKey(agentId: string, key: string): Promise<TransactionRequest | undefined> {
    const [row] = await this.db.select().from(transactionRequests).where(and(eq(transactionRequests.agentId, agentId), eq(transactionRequests.idempotencyKey, key)));
    return row;
  }

  /** Conditional state change: only applies if the row is still in the expected state. */
  public async transition(request: TransactionRequest, to: PaymentState, fields: Partial<typeof transactionRequests.$inferInsert> = {}): Promise<TransactionRequest> {
    assertTransition(request.state, to);
    const [row] = await this.db
      .update(transactionRequests)
      .set({ ...fields, state: to })
      .where(and(eq(transactionRequests.id, request.id), eq(transactionRequests.state, request.state)))
      .returning();
    return row ?? (await this.load(request.id));
  }

  public async findReceiptSignature(receipt: Address): Promise<string | null> {
    const signatures = await this.chainCall(() => this.chain.getSignaturesForAddress(receipt, 20));
    // The oldest successful transaction touching the receipt is the one that created it.
    const successful = signatures.filter((entry) => entry.err === null);
    return successful.length === 0 ? null : (successful[successful.length - 1]?.signature ?? null);
  }

  private async chainCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RpcUnavailableError) throw new AppError("CHAIN_UNAVAILABLE", "The Solana RPC is unavailable; nothing was prepared or sent");
      throw error;
    }
  }

  private async audit(db: DbExecutor, request: TransactionRequest, action: string, requestId: string | undefined, metadata: Record<string, unknown>, outcome: "success" | "failure" = "success") {
    await recordAudit(db, {
      organizationId: request.organizationId,
      actor: { type: "agent", id: request.agentId },
      action,
      outcome,
      resourceType: "transaction_request",
      resourceId: request.id,
      ...(requestId === undefined ? {} : { requestId }),
      metadata: { ...metadata, amount: request.amount, vaultId: request.vaultId, state: request.state },
    });
  }
}

/** Field-by-field comparison of an on-chain receipt with the intended payment (F2-05). */
export function receiptMatches(
  receipt: { vault: string; policy: string; agent: string; mint: string; amount: bigint; recipientTokenAccount: string; paymentId: ArrayLike<number> },
  r: Pick<Resolved, "vault" | "policyAddress" | "agentSigner" | "mint" | "recipientTokenAccount" | "paymentIdHex">,
  amount: bigint,
): boolean {
  return (
    receipt.vault === r.vault.address &&
    receipt.policy === r.policyAddress &&
    receipt.agent === r.agentSigner &&
    receipt.mint === r.mint &&
    receipt.amount === amount &&
    receipt.recipientTokenAccount === r.recipientTokenAccount &&
    Buffer.from(Array.from(receipt.paymentId)).toString("hex") === r.paymentIdHex
  );
}

export function reasonView(code: string | null) {
  if (code === null) return null;
  const known =
    (PolicyReasons as Record<string, { guaranteed: boolean; message: string } | undefined>)[code] ??
    (SecurityReasons as Record<string, { guaranteed: boolean; message: string } | undefined>)[code];
  return { code, message: known?.message ?? "Rejected", guaranteed: known?.guaranteed ?? false };
}

